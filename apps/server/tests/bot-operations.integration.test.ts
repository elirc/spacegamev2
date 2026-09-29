import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { gameTx, prisma } from "../src/lib/prisma";
import { gameQueue } from "../src/lib/queues";
import { closeBotQueue, getBotQueue } from "../src/lib/bot-queue";
import { redisConnection } from "../src/lib/redis";
import { signAccessToken } from "../src/lib/tokens";

let app: FastifyInstance, worldId: string, adminId: string, headers: { authorization: string };
const DAY = 86_400_000;
const old = () => new Date(Date.now() - 40 * DAY);
async function controller(world = worldId, sequence = 10) {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@ops.test`, passwordHash: "secret", accountKind: "COMPUTER" } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId: world, name: randomUUID(), protectionUntil: new Date(0) } });
  return prisma.botController.create({ data: { worldId: world, playerId: player.id, seed: "ops", decisionSequence: sequence,
    status: "ACTIVE", nextDecisionAt: new Date(Date.now() - 60_000), leaseToken: "secret-lease", lastError: "secret-error", failureCount: 3 } });
}
async function receipt(botId: string, sequence: number, createdAt = old(), status = "DONE") {
  return prisma.botAction.create({ data: { botId, decisionSequence: sequence, actionIndex: 0, kind: "BUILD", status,
    payload: { secret: "secret-payload" }, configVersion: 1, createdAt, reason: "secret-reason" } });
}
const cleanup = (mode: string, extra = {}) => app.inject({ method: "POST", url: `/admin/bot-ops/cleanup/${mode}`, headers,
  payload: { worldId, limit: 100, ...extra } });
beforeAll(async () => { app = await buildApp({ logger: false }); });
beforeEach(async () => {
  worldId = (await prisma.world.create({ data: { name: `ops-${randomUUID()}` } })).id;
  const admin = await prisma.user.create({ data: { email: `${randomUUID()}@ops.test`, passwordHash: "secret", role: "ADMIN", lastWorldId: worldId } });
  await prisma.player.create({ data: { userId: admin.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
  adminId = admin.id; headers = { authorization: `Bearer ${signAccessToken(adminId, "ADMIN")}` };
});
afterAll(async () => { await app.close(); await closeBotQueue(); await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("bot operational diagnostics and retention", () => {
  it("requires actual administrator authorization for metrics and cleanup", async () => {
    const user = await prisma.user.create({ data: { email: `${randomUUID()}@ops.test`, passwordHash: "secret", lastWorldId: worldId } });
    await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
    const forged = { authorization: `Bearer ${signAccessToken(user.id, "ADMIN")}` };
    for (const url of ["/admin/bot-ops", "/admin/bot-ops/cleanup/preview", "/admin/bot-ops/cleanup/apply"]) {
      const request = url.endsWith("ops") ? { url: `${url}?worldId=${worldId}` } : { url, method: "POST" as const, payload: { worldId } };
      expect((await app.inject(request)).statusCode).toBe(401);
      expect((await app.inject({ ...request, headers: forged })).statusCode).toBe(403);
    }
    expect((await cleanup("apply", { limit: 501 })).statusCode).toBe(400);
    expect((await cleanup("apply", { actionDays: 0 })).statusCode).toBe(400);
    expect((await app.inject({ url: `/admin/bot-ops?worldId=${randomUUID()}`, headers })).statusCode).toBe(404);
  });

  it("returns scoped aggregates and bounded rejections without sensitive data; queue failure is isolated", async () => {
    const bot = await controller();
    await receipt(bot.id, 1, new Date(), "REJECTED");
    const other = (await prisma.world.create({ data: { name: "other" } })).id;
    await controller(other);
    const spy = vi.spyOn(getBotQueue(), "getJobCounts").mockRejectedValueOnce(new Error("secret-redis-url"));
    try {
      const response = await app.inject({ url: `/admin/bot-ops?worldId=${worldId}`, headers });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ worldId,
        controllers: { byStatus: { ACTIVE: 1 }, due: 1, failingControllers: 1, consecutiveFailedDecisions: 3 },
        rejections: { count: 1 }, infrastructure: { scope: "global", queues: { bot: { available: false }, game: { available: true } } } });
      expect(response.json().controllers.dueLagMs).toBeGreaterThanOrEqual(60_000);
      expect(response.body).not.toMatch(/secret|leaseToken|payload|lastError|reason/);
    } finally { spy.mockRestore(); }
  });

  it("preserves crash-resume receipts, future/current sequences, recent rows, other worlds and malformed saved plans", async () => {
    const bot = await controller();
    await prisma.botController.update({ where: { id: bot.id }, data: { state: { pendingDecision: { sequence: 4 } } } });
    const removable = await receipt(bot.id, 1);
    const retained = [await receipt(bot.id, 4), await receipt(bot.id, 10), await receipt(bot.id, 11), await receipt(bot.id, 2, new Date())];
    const malformed = await controller();
    await prisma.botController.update({ where: { id: malformed.id }, data: { state: { pendingDecision: { sequence: "broken" } } } });
    retained.push(await receipt(malformed.id, 1));
    const other = await controller((await prisma.world.create({ data: { name: "other" } })).id);
    retained.push(await receipt(other.id, 1));
    const before = await prisma.botAction.count();
    const preview = await cleanup("preview");
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ mode: "preview", actionReceipts: 1, completedOutbox: 0 });
    expect(await prisma.botAction.count()).toBe(before);
    expect(await prisma.adminAuditLog.count({ where: { adminId } })).toBe(0);
    const applied = await cleanup("apply");
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().actionReceipts).toBe(1);
    expect(await prisma.botAction.findUnique({ where: { id: removable.id } })).toBeNull();
    expect(await prisma.botAction.count({ where: { id: { in: retained.map(row => row.id) } } })).toBe(retained.length);
    expect(await prisma.adminAuditLog.count({ where: { adminId, action: "bot.retention" } })).toBe(1);
    expect(await prisma.player.findUnique({ where: { id: bot.playerId } })).not.toBeNull();
  });

  it("bounds each table independently and only removes old acknowledged outbox after global opt-in", async () => {
    const bot = await controller();
    for (let i = 0; i < 3; i++) await receipt(bot.id, i);
    const done = await prisma.botOutbox.create({ data: { kind: "TEST", status: "DONE", payload: {}, completedAt: old() } });
    const pending = await prisma.botOutbox.create({ data: { kind: "TEST", status: "PENDING", payload: {}, availableAt: old() } });
    const recent = await prisma.botOutbox.create({ data: { kind: "TEST", status: "DONE", payload: {}, completedAt: new Date() } });
    expect((await cleanup("apply", { limit: 1 })).json()).toMatchObject({ actionReceipts: 1, completedOutbox: 0, batchFull: true });
    expect(await prisma.botOutbox.findUnique({ where: { id: done.id } })).not.toBeNull();
    expect((await cleanup("apply", { limit: 1, includeGlobalOutbox: true })).json()).toMatchObject({ actionReceipts: 1, completedOutbox: 1, outboxScope: "global" });
    expect(await prisma.botAction.count({ where: { botId: bot.id } })).toBe(1);
    expect(await prisma.botOutbox.findUnique({ where: { id: done.id } })).toBeNull();
    expect(await prisma.botOutbox.count({ where: { id: { in: [pending.id, recent.id] } } })).toBe(2);
  });

  it("skips controllers locked by an active worker instead of deleting its receipts", async () => {
    const bot = await controller();
    const action = await receipt(bot.id, 1);
    await gameTx(async tx => {
      await tx.$queryRaw`SELECT id FROM "BotController" WHERE id = ${bot.id} FOR UPDATE`;
      const response = await cleanup("apply");
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().actionReceipts).toBe(0);
      expect(await tx.botAction.findUnique({ where: { id: action.id } })).not.toBeNull();
    });
    expect((await cleanup("apply")).json().actionReceipts).toBe(1);
  });
});
