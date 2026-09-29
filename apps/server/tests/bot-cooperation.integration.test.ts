import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BOT_CONFIG } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { createPlayerAlliance, applyToAlliance, acceptAllianceInvitation } from "../src/services/alliances";
import { executeBotAction } from "../src/services/actions";
import { jsonValue } from "../src/bots/config";
import { buildApp } from "../src/app";
import { createVillage } from "../src/services/worldgen";

let worldId: string;
async function player(kind = "COMPUTER", otherWorldId = worldId) {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@cooperation.test`, passwordHash: "disabled", accountKind: kind } });
  return prisma.player.create({ data: { worldId: otherWorldId, userId: user.id, name: `P${randomUUID().slice(0, 8)}`, protectionUntil: new Date(0) } });
}
beforeEach(async () => {
  worldId = (await prisma.world.create({ data: { name: `cooperation-${randomUUID()}`, botSettings: { enabled: true } } })).id;
});
afterAll(async () => { await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("ordinary alliance rules for computer players", () => {
  it("founds, receives a human application, accepts it with officer authority and emits the bot join outbox", async () => {
    const leader = await player(), human = await player("HUMAN");
    const alliance = await gameTx(tx => createPlayerAlliance(tx, leader.id, { tag: "LOCAL", name: "Local alliance" }));
    const application = await gameTx(tx => applyToAlliance(tx, human.id, alliance.id));
    const intent = { kind: "ALLIANCE_ACCEPT" as const, inviteId: application.id };
    const leaseToken = randomUUID();
    const bot = await prisma.botController.create({ data: { worldId, playerId: leader.id, status: "ACTIVE", seed: "cooperation",
      effectiveConfig: jsonValue(DEFAULT_BOT_CONFIG), leaseToken, leaseUntil: new Date(Date.now() + 60000), decisionSequence: 1,
      state: jsonValue({ pendingDecision: { sequence: 1, configVersion: 1, intents: [intent], nextState: {} } }) } });
    await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
    expect(await executeBotAction({ botId: bot.id, leaseToken, decisionSequence: 1, configVersion: 1, actionIndex: 0, intent }))
      .toMatchObject({ ok: true, playerId: human.id, allianceId: alliance.id });
    expect((await prisma.player.findUniqueOrThrow({ where: { id: human.id } })).allianceId).toBe(alliance.id);
    expect(await prisma.botOutbox.count({ where: { kind: "ALLIANCE_JOINED", payload: { path: ["playerId"], equals: human.id } } })).toBe(1);
    expect(await prisma.allianceInvite.count({ where: { playerId: human.id } })).toBe(0);
  });

  it("enforces role, world, join cooldown, expiry and the ordinary forty member cap", async () => {
    const leader = await player(), applicant = await player(), bystander = await player();
    const alliance = await gameTx(tx => createPlayerAlliance(tx, leader.id, { tag: "RULES", name: "Rule checks" }));
    const application = await gameTx(tx => applyToAlliance(tx, applicant.id, alliance.id));
    await expect(gameTx(tx => acceptAllianceInvitation(tx, bystander.id, application.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    await prisma.player.update({ where: { id: applicant.id }, data: { allianceJoinCooldownUntil: new Date(Date.now() + 3600000) } });
    await expect(gameTx(tx => acceptAllianceInvitation(tx, leader.id, application.id))).rejects.toMatchObject({ code: "COOLDOWN" });
    await prisma.player.update({ where: { id: applicant.id }, data: { allianceJoinCooldownUntil: null } });
    for (let i = 0; i < 39; i++) {
      const member = await player();
      await prisma.player.update({ where: { id: member.id }, data: { allianceId: alliance.id } });
    }
    await expect(gameTx(tx => acceptAllianceInvitation(tx, leader.id, application.id))).rejects.toMatchObject({ code: "ALLIANCE_FULL" });
    await prisma.allianceInvite.update({ where: { id: application.id }, data: { expiresAt: new Date(0) } });
    await expect(gameTx(tx => acceptAllianceInvitation(tx, leader.id, application.id))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const otherWorld = await prisma.world.create({ data: { name: "Other world" } });
    const foreign = await player("COMPUTER", otherWorld.id);
    await expect(gameTx(tx => applyToAlliance(tx, foreign.id, alliance.id))).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("accepts only the recipient's invitation and preserves the weekly founding cooldown", async () => {
    const leader = await player(), invited = await player(), bystander = await player();
    const alliance = await gameTx(tx => createPlayerAlliance(tx, leader.id, { tag: "INVIT", name: "Invited members" }));
    const invitation = await prisma.allianceInvite.create({ data: { playerId: invited.id, allianceId: alliance.id, kind: "INVITE", expiresAt: new Date(Date.now() + 3600000) } });
    await expect(gameTx(tx => acceptAllianceInvitation(tx, bystander.id, invitation.id))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await gameTx(tx => acceptAllianceInvitation(tx, invited.id, invitation.id))).toMatchObject({ playerId: invited.id });
    await prisma.player.update({ where: { id: leader.id }, data: { allianceId: null, role: "MEMBER" } });
    await expect(gameTx(tx => createPlayerAlliance(tx, leader.id, { tag: "OTHER", name: "Another alliance" }))).rejects.toMatchObject({ code: "COOLDOWN" });
  });

  it("rechecks disabled alliance policy at the mutation boundary", async () => {
    const me = await player();
    const config = structuredClone(DEFAULT_BOT_CONFIG); config.engagement.alliances = false;
    const intent = { kind: "ALLIANCE_CREATE" as const, tag: "BLOCK", name: "Disabled creation" };
    const leaseToken = randomUUID();
    const bot = await prisma.botController.create({ data: { worldId, playerId: me.id, status: "ACTIVE", seed: "cooperation",
      effectiveConfig: jsonValue(config), leaseToken, leaseUntil: new Date(Date.now() + 60000), decisionSequence: 1,
      state: jsonValue({ pendingDecision: { sequence: 1, configVersion: 1, intents: [intent], nextState: {} } }) } });
    await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
    expect(await executeBotAction({ botId: bot.id, leaseToken, decisionSequence: 1, configVersion: 1, actionIndex: 0, intent })).toMatchObject({ code: "BOT_ENGAGEMENT" });
    expect(await prisma.alliance.count({ where: { worldId } })).toBe(0);
  });

  it("labels computers on public profiles, rankings and maps without exposing identity or plans", async () => {
    const app = await buildApp();
    try {
      const registration = await app.inject({ method: "POST", url: "/auth/register", payload: {
        email: `${randomUUID()}@labels.test`, password: "password123", playerName: `H${randomUUID().slice(0, 8)}`, worldId,
      } });
      expect(registration.statusCode).toBe(201);
      const auth = { authorization: `Bearer ${registration.json().accessToken}` };
      const bot = await player();
      const village = await gameTx(tx => createVillage(tx, { worldId, playerId: bot.id, x: 1, y: 1, name: "Computer town" }));
      const profile = await app.inject({ method: "GET", url: `/players/${bot.id}`, headers: auth });
      expect(profile.json()).toMatchObject({ id: bot.id, isBot: true });
      for (const field of ["user", "email", "botController", "state", "config", "effectiveConfig"]) expect(profile.json()).not.toHaveProperty(field);
      const map = await app.inject({ method: "GET", url: "/map?x=1&y=1&radius=2", headers: auth });
      expect(map.json().villages.find((v: { id: string }) => v.id === village.id)).toMatchObject({ isBot: true });
      const rankings = await app.inject({ method: "GET", url: "/rankings?type=players", headers: auth });
      expect(rankings.json().rankings.find((p: { id: string }) => p.id === bot.id)).toMatchObject({ isBot: true });
    } finally { await app.close(); }
  });
});
