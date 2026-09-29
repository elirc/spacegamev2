import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { signAccessToken, signRefreshToken } from "../src/lib/tokens";
import { gameQueue } from "../src/lib/queues";
import { redisConnection } from "../src/lib/redis";
import { executeBotAction } from "../src/services/actions";
import { reconfigureBot, setBotStatus } from "../src/bots/lifecycle";
import { productionPerHour } from "@warband/shared";
import { processBotOutbox } from "../src/services/outbox";

let app: FastifyInstance;
let worldId: string;
let adminId: string;
let headers: { authorization: string };
async function account(role: string, kind = "HUMAN") {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@admin.test`, passwordHash: "not-a-login", role, accountKind: kind, lastWorldId: worldId } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0), role: "LEADER" } });
  return { user, player, headers: { authorization: `Bearer ${signAccessToken(user.id, role)}` } };
}
async function spawn() {
  const response = await app.inject({ method: "POST", url: "/admin/bots/spawn", headers,
    payload: { worldId, count: 1, seed: randomUUID(), namePrefix: "Test" } });
  expect(response.statusCode, response.body).toBe(201);
  return prisma.botController.findUniqueOrThrow({ where: { id: response.json().botIds[0] } });
}
beforeAll(async () => { app = await buildApp({ logger: false }); });
beforeEach(async () => {
  worldId = (await prisma.world.create({ data: { name: `admin-${randomUUID()}`, botSettings: { enabled: true } } })).id;
  const admin = await account("ADMIN"); adminId = admin.user.id; headers = admin.headers;
  await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
});
afterAll(async () => { await app.close(); await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("authorized bot administration", () => {
  it("settles boosted retirement, permits replacement history beyond 500, and resumes current inheritance", async () => {
    const bot = await spawn();
    await reconfigureBot(bot.id, { config: { mode: "custom", developmentSpeed: 2 } }, 1, adminId);
    const village = await prisma.village.findFirstOrThrow({ where: { playerId: bot.playerId }, include: { buildings: true } });
    await prisma.village.update({ where: { id: village.id }, data: { wood: 0, resourcesUpdatedAt: new Date(Date.now() - 3_600_000) } });
    const retired = await setBotStatus(bot.id, "RETIRED", adminId);
    expect(retired.effectiveConfig).toMatchObject({ mode: "human-equivalent", mechanics: { production: 1 } });
    const settled = await prisma.village.findUniqueOrThrow({ where: { id: village.id } });
    expect(settled.wood).toBeGreaterThanOrEqual(productionPerHour(village.buildings.find(b => b.type === "TIMBER")!.level, 1) * 2);
    expect(settled.wood).toBeLessThan(productionPerHour(village.buildings.find(b => b.type === "TIMBER")!.level, 1) * 2 + 1);
    // A long-lived world may have more retired identities than its live capacity.
    const rows = Array.from({ length: 500 }, () => ({ userId: randomUUID(), playerId: randomUUID() }));
    await prisma.user.createMany({ data: rows.map(row => ({ id: row.userId, email: `${row.userId}@retired.test`, passwordHash: "!", accountKind: "COMPUTER" })) });
    await prisma.player.createMany({ data: rows.map(row => ({ id: row.playerId, userId: row.userId, worldId, name: row.playerId, protectionUntil: new Date(0) })) });
    await prisma.botController.createMany({ data: rows.map(row => ({ playerId: row.playerId, worldId, seed: row.playerId, status: "RETIRED", effectiveConfig: retired.effectiveConfig as object })) });
    const active = await spawn();
    const settings = (await app.inject({ url: `/admin/worlds/${worldId}/bots`, headers })).json().settings;
    const changed = await app.inject({ method: "PATCH", url: `/admin/worlds/${worldId}/bots`, headers, payload: { settings: { ...settings, defaults: { mode: "custom", developmentSpeed: 10 } } } });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().affectedCount).toBe(1);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: active.id } })).effectiveConfig).toMatchObject({ mechanics: { production: 10 } });
    await reconfigureBot(bot.id, { config: {} }, retired.configVersion, adminId);
    const detail = await app.inject({ url: `/admin/bots/${bot.id}?worldId=${worldId}`, headers });
    expect(detail.json().effective.config.mechanics.production).toBe(1);
    expect((await setBotStatus(bot.id, "ACTIVE", adminId)).effectiveConfig).toMatchObject({ mechanics: { production: 10 } });
    expect((await app.inject({ method: "PATCH", url: `/admin/worlds/${worldId}/bots`, headers,
      payload: { settings: { ...settings, policy: { ...settings.policy, maxBots: 501 } } } })).statusCode).toBe(400);
  });
  it("requires a current explicit removal confirmation and permanently retains ordinary assets and history", async () => {
    const bot = await spawn();
    await reconfigureBot(bot.id, { config: { mode: "custom", developmentSpeed: 10 } }, 1, adminId);
    const villageCount = await prisma.village.count({ where: { playerId: bot.playerId } });
    const preview = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/removal/preview`, headers, payload: { worldId } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ irreversible: true, assetsRemain: true, villageCount });
    const payload = { worldId, expectedVersion: preview.json().expectedVersion, confirmationToken: preview.json().confirmationToken, confirm: true };
    expect((await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/removal`, headers, payload: { ...payload, confirm: false } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/removal`, headers, payload: { ...payload, expectedVersion: 1 } })).statusCode).toBe(409);
    const removed = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/removal`, headers, payload });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json().bot).toMatchObject({ status: "REMOVED", effectiveConfig: { mode: "human-equivalent", mechanics: { production: 1 } } });
    expect(await prisma.village.count({ where: { playerId: bot.playerId } })).toBe(villageCount);
    expect(await prisma.adminAuditLog.count({ where: { adminId, action: "bot.remove" } })).toBe(1);
    await expect(setBotStatus(bot.id, "ACTIVE", adminId)).rejects.toMatchObject({ code: "BOT_REMOVED" });
    await expect(reconfigureBot(bot.id, {}, removed.json().bot.configVersion, adminId)).rejects.toMatchObject({ code: "BOT_REMOVED" });
    expect((await app.inject({ url: `/admin/bots?worldId=${worldId}&status=REMOVED`, headers })).json().total).toBe(1);
    await prisma.village.updateMany({ where: { playerId: bot.playerId }, data: { playerId: null } });
    const defeat = await prisma.botOutbox.create({ data: { kind: "BOT_DEFEATED", payload: { playerId: bot.playerId } } });
    await processBotOutbox(1, [defeat.id]);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).status).toBe("REMOVED");
  });
  it("keeps retired assets inspectable and removable after their assigned custom profile is forbidden", async () => {
    const bot = await spawn();
    await reconfigureBot(bot.id, { config: { mode: "custom", developmentSpeed: 10 } }, 1, adminId);
    await setBotStatus(bot.id, "RETIRED", adminId);
    const settings = (await app.inject({ url: `/admin/worlds/${worldId}/bots`, headers })).json().settings;
    const changed = await app.inject({ method: "PATCH", url: `/admin/worlds/${worldId}/bots`, headers,
      payload: { settings: { ...settings, policy: { ...settings.policy, allowedModes: ["human-equivalent"] } } } });
    expect(changed.statusCode, changed.body).toBe(200);
    const detail = await app.inject({ url: `/admin/bots/${bot.id}?worldId=${worldId}`, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().effective.config.mechanics.production).toBe(1);
    expect((await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/removal/preview`, headers, payload: { worldId } })).statusCode).toBe(200);
    await expect(setBotStatus(bot.id, "ACTIVE", adminId)).rejects.toThrow();
  });
  it("uses the account ADMIN role and rejects anonymous, human leaders and computer logins", async () => {
    const human = await account("USER"), computer = await account("ADMIN", "COMPUTER");
    expect((await app.inject({ url: "/admin/session" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/admin/session", headers: human.headers })).statusCode).toBe(403);
    expect((await app.inject({ url: "/admin/session", headers: computer.headers })).statusCode).toBe(401);
    expect((await app.inject({ url: "/admin/session", headers })).json()).toEqual({ role: "ADMIN", userId: adminId });
    expect((await app.inject({ url: "/admin/bots/catalog", headers: human.headers })).statusCode).toBe(403);
    const forgedRole = { authorization: `Bearer ${signAccessToken(human.user.id, "ADMIN")}` };
    expect((await app.inject({ url: "/admin/session", headers: forgedRole })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: signRefreshToken(computer.user.id) } })).statusCode).toBe(401);
    await prisma.user.update({ where: { id: adminId }, data: { role: "USER" } });
    expect((await app.inject({ url: "/admin/session", headers })).statusCode).toBe(403);
  });
  it("previews without writes, starts paused, bounds input and excludes account credentials", async () => {
    const preview = await app.inject({ method: "POST", url: "/admin/bots/preview", headers, payload: { worldId, count: 2, seed: "preview" } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(await prisma.botController.count({ where: { worldId } })).toBe(0);
    expect(await prisma.adminAuditLog.count({ where: { adminId } })).toBe(0);
    const bot = await spawn();
    expect(bot.status).toBe("PAUSED");
    const detail = await app.inject({ url: `/admin/bots/${bot.id}?worldId=${worldId}`, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().effective.provenance).toBeDefined();
    expect(detail.body).not.toMatch(/passwordHash|@bots.invalid|leaseToken/);
    expect((await app.inject({ url: `/admin/bots?worldId=${worldId}&limit=501`, headers })).statusCode).toBe(400);
    expect((await app.inject({ url: "/admin/bots", headers })).statusCode).toBe(400);
  });
  it("rejects contradictory modes and unknown mechanics without an audit or config mutation", async () => {
    const bot = await spawn(), before = await prisma.adminAuditLog.count({ where: { adminId } });
    for (const config of [{ mode: "human-equivalent", mechanics: { production: 2 } }, { mechanics: { research: 2 } }]) {
      const response = await app.inject({ method: "PATCH", url: `/admin/bots/${bot.id}/config`, headers, payload: { worldId, expectedVersion: 1, assignment: { config } } });
      expect(response.statusCode, response.body).toBe(400);
    }
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).configVersion).toBe(1);
    expect(await prisma.adminAuditLog.count({ where: { adminId } })).toBe(before);
  });
  it("fences old decisions, preserves personality, audits atomically, conflicts and rolls back", async () => {
    const bot = await spawn(), leaseToken = randomUUID();
    const village = await prisma.village.findFirstOrThrow({ where: { playerId: bot.playerId } });
    const intent = { kind: "BUILD" as const, villageId: village.id, buildingType: "TIMBER" as const };
    await prisma.botController.update({ where: { id: bot.id }, data: { status: "ACTIVE", leaseToken, leaseUntil: new Date(Date.now() + 60000), decisionSequence: 1,
      state: { pendingDecision: { sequence: 1, configVersion: 1, intents: [intent], nextState: {} } } } });
    const payload = { worldId, expectedVersion: 1, assignment: { config: { mode: "custom", developmentSpeed: 2 } } };
    const preview = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/config/preview`, headers, payload });
    expect(preview.statusCode, preview.body).toBe(200);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).leaseToken).toBe(leaseToken);
    const changed = await app.inject({ method: "PATCH", url: `/admin/bots/${bot.id}/config`, headers, payload });
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json().bot.configVersion).toBe(2);
    expect(changed.json().effective.config).toEqual(preview.json().effective.config);
    expect(changed.json().bot.effectiveConfig.mechanics).toEqual(preview.json().effective.config.mechanics);
    expect(changed.json().bot.effectiveConfig.behavior).toEqual((bot.effectiveConfig as Record<string, unknown>).behavior);
    expect(changed.json().bot.state.pendingDecision).toBeUndefined();
    await expect(executeBotAction({ botId: bot.id, leaseToken, decisionSequence: 1, actionIndex: 0, configVersion: 1, intent })).rejects.toMatchObject({ code: "BOT_FENCE" });
    expect((await app.inject({ method: "PATCH", url: `/admin/bots/${bot.id}/config`, headers, payload })).statusCode).toBe(409);
    const audit = await prisma.adminAuditLog.findFirstOrThrow({ where: { adminId, action: "bot.reconfigure" } });
    const rollback = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/config/rollback`, headers, payload: { worldId, expectedVersion: 2, auditId: audit.id } });
    expect(rollback.statusCode, rollback.body).toBe(200);
    expect(rollback.json().bot).toMatchObject({ configVersion: 3, config: {}, effectiveConfig: { mode: "human-equivalent", mechanics: { production: 1 } } });
  });
  it("persists the global kill switch and rejects execution even with an otherwise valid lease", async () => {
    const bot = await spawn(), leaseToken = randomUUID();
    const village = await prisma.village.findFirstOrThrow({ where: { playerId: bot.playerId } });
    const intent = { kind: "BUILD" as const, villageId: village.id, buildingType: "TIMBER" as const };
    await prisma.botController.update({ where: { id: bot.id }, data: { status: "ACTIVE", leaseToken, leaseUntil: new Date(Date.now() + 60000), decisionSequence: 1,
      state: { pendingDecision: { sequence: 1, configVersion: 1, intents: [intent], nextState: {} } } } });
    expect((await app.inject({ method: "PATCH", url: "/admin/bots/global", headers, payload: { enabled: false } })).json()).toEqual({ enabled: false });
    await expect(executeBotAction({ botId: bot.id, leaseToken, decisionSequence: 1, actionIndex: 0, configVersion: 1, intent })).rejects.toMatchObject({ code: "BOT_DISABLED" });
    expect(await prisma.adminAuditLog.count({ where: { adminId, action: "bot.global" } })).toBe(1);
  });
  it("preflights world changes and rolls back invalid inheritance for every affected bot", async () => {
    const bot = await spawn();
    const original = (await app.inject({ url: `/admin/worlds/${worldId}/bots`, headers })).json();
    const settings = { ...original.settings, defaults: { mode: "custom", developmentSpeed: 2 } };
    const preview = await app.inject({ method: "POST", url: `/admin/worlds/${worldId}/bots/preview`, headers, payload: { settings, expectedRevision: original.revision } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().affectedCount).toBe(1);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).configVersion).toBe(1);
    expect((await app.inject({ url: `/admin/worlds/${worldId}/bots`, headers })).json()).toEqual(original);
    const invalid = await app.inject({ method: "PATCH", url: `/admin/worlds/${worldId}/bots`, headers, payload: { settings: { ...settings, policy: { ...settings.policy, allowedModes: ["human-equivalent"] } } } });
    expect(invalid.statusCode, invalid.body).toBe(400);
    expect((await app.inject({ url: `/admin/worlds/${worldId}/bots`, headers })).json()).toEqual(original);
    const applied = await app.inject({ method: "PATCH", url: `/admin/worlds/${worldId}/bots`, headers, payload: { settings, expectedRevision: original.revision } });
    expect(applied.statusCode, applied.body).toBe(200);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).configVersion).toBe(2);
  });
  it("creates immutable profile versions and rollback versions with explicit assignment", async () => {
    const bot = await spawn();
    const created = await app.inject({ method: "POST", url: "/admin/bot-profiles", headers, payload: { worldId, name: randomUUID(), kind: "RULES", config: { mode: "custom", developmentSpeed: 2 } } });
    expect(created.statusCode, created.body).toBe(201);
    const original = created.json().profile;
    const version = await app.inject({ method: "POST", url: `/admin/bot-profiles/${original.id}/versions`, headers,
      payload: { worldId, config: { mode: "custom", developmentSpeed: 10 }, apply: [{ id: bot.id, expectedVersion: 1 }] } });
    expect(version.statusCode, version.body).toBe(200);
    expect(version.json().profile.version).toBe(2);
    expect((await prisma.botProfile.findUniqueOrThrow({ where: { id: original.id } })).config).toEqual(original.config);
    const rollback = await app.inject({ method: "POST", url: `/admin/bot-profiles/${version.json().profile.id}/rollback`, headers,
      payload: { worldId, targetVersionId: original.id, apply: [{ id: bot.id, expectedVersion: 2 }] } });
    expect(rollback.statusCode, rollback.body).toBe(200);
    expect(rollback.json().profile.version).toBe(3);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).effectiveConfig).toMatchObject({ mechanics: { production: 2 } });
  });
  it("rejects wrong-world and human-controller edits and preserves retired assets", async () => {
    const bot = await spawn(), human = await account("USER");
    const corrupt = await prisma.botController.create({ data: { playerId: human.player.id, worldId, seed: "invalid" } });
    expect((await app.inject({ method: "POST", url: `/admin/bots/${corrupt.id}/status`, headers, payload: { worldId, status: "ACTIVE" } })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/status`, headers, payload: { worldId: randomUUID(), status: "RETIRED" } })).statusCode).toBe(404);
    const before = await prisma.village.count({ where: { playerId: bot.playerId } });
    const preview = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/retirement/preview`, headers, payload: { worldId } });
    expect(preview.json()).toMatchObject({ assetsRemain: true, decisionsStop: true });
    const retired = await app.inject({ method: "POST", url: `/admin/bots/${bot.id}/status`, headers, payload: { worldId, status: "RETIRED" } });
    expect(retired.statusCode, retired.body).toBe(200);
    expect(await prisma.village.count({ where: { playerId: bot.playerId } })).toBe(before);
    await expect(setBotStatus(corrupt.id, "ACTIVE", adminId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(reconfigureBot(corrupt.id, {}, 1, adminId)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
  it("serializes retired reactivation against population limits and discards pending decisions", async () => {
    const bots = [await spawn(), await spawn()];
    for (const bot of bots) {
      await prisma.botController.update({ where: { id: bot.id }, data: {
        leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 60000),
        state: { stage: "developing", pendingDecision: { sequence: 1, configVersion: 1, intents: [] } },
      } });
      const retired = await setBotStatus(bot.id, "RETIRED", adminId);
      expect(retired.leaseToken).toBeNull();
      expect(retired.state).toEqual({ stage: "developing" });
    }
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { enabled: true, policy: { maxBots: 1 } } } });
    const outcomes = await Promise.allSettled(bots.map(bot => setBotStatus(bot.id, "ACTIVE", adminId)));
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(outcome => outcome.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: "BOT_LIMIT" });
    expect(await prisma.botController.count({ where: { worldId, status: { not: "RETIRED" } } })).toBe(1);
    const stillRetired = await prisma.botController.findFirstOrThrow({ where: { worldId, status: "RETIRED" } });
    await expect(setBotStatus(stillRetired.id, "PAUSED", adminId)).rejects.toMatchObject({ code: "BOT_LIMIT" });
  });
  it("rolls back an entire bulk edit on a stale member and refreshes cohort inheritance atomically", async () => {
    const bots = [await spawn(), await spawn()].sort((a, b) => a.id.localeCompare(b.id));
    const stale = await app.inject({ method: "POST", url: "/admin/bots/bulk/config", headers,
      payload: { worldId, bots: bots.map((bot, index) => ({ id: bot.id, expectedVersion: index ? 99 : 1 })), assignment: { config: { mode: "custom", developmentSpeed: 2 } } } });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await prisma.adminAuditLog.count({ where: { adminId, action: "bot.reconfigure" } })).toBe(0);
    for (const bot of bots) expect((await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).configVersion).toBe(1);
    const created = await app.inject({ method: "POST", url: "/admin/bot-cohorts", headers,
      payload: { worldId, name: "Cohort", config: { mode: "custom", developmentSpeed: 2 } } });
    expect(created.statusCode, created.body).toBe(201);
    const cohort = created.json().cohort;
    const assigned = await app.inject({ method: "POST", url: "/admin/bots/bulk/config", headers,
      payload: { worldId, bots: bots.map(bot => ({ id: bot.id, expectedVersion: 1 })), assignment: { cohortId: cohort.id } } });
    expect(assigned.statusCode, assigned.body).toBe(200);
    const list = await app.inject({ url: `/admin/bot-cohorts?worldId=${worldId}`, headers });
    const revision = list.json().cohorts[0].revision;
    const edited = await app.inject({ method: "PATCH", url: `/admin/bot-cohorts/${cohort.id}`, headers,
      payload: { worldId, expectedRevision: revision, config: { mode: "custom", developmentSpeed: 10 } } });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().affectedCount).toBe(2);
    for (const bot of bots) expect(await prisma.botController.findUniqueOrThrow({ where: { id: bot.id } })).toMatchObject({ configVersion: 3, effectiveConfig: { mechanics: { production: 10 } } });
    const conflict = await app.inject({ method: "PATCH", url: `/admin/bot-cohorts/${cohort.id}`, headers,
      payload: { worldId, expectedRevision: revision, config: { mode: "custom", developmentSpeed: 2 } } });
    expect(conflict.statusCode, conflict.body).toBe(409);
  });
});
