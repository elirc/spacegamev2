import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app";
import { gameTx, prisma, type Tx } from "../src/lib/prisma";
import { producerRedis, rateLimitRedis, redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { signAccessToken, signRefreshToken } from "../src/lib/tokens";
import { eventStandings, handleEventEnd, handleEventStart, recordEventProgress } from "../src/services/events";
import { effectsTx, flushOutbox } from "../src/lib/outbox";
import { requestRecovery, resetPassword } from "../src/services/recovery";
import { readiness } from "../src/lib/operations";

let app: FastifyInstance;
let worldId: string;
let nextTile = 0;
const stamp = Date.now().toString(36);
async function fixture() {
  const n = ++nextTile;
  const user = await prisma.user.create({ data: { email: `upgrade-${stamp}-${n}@test.invalid`, passwordHash: "fixture", lastWorldId: worldId } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: `Up${stamp}${n}`, points: 26, protectionUntil: new Date(0) } });
  const village = await prisma.village.create({ data: { worldId, playerId: player.id, name: "Upgrade village", x: n, y: 1, wood: 50000, clay: 50000, iron: 50000,
    buildings: { create: [{ type: "HQ", level: 1 }, { type: "TIMBER", level: 1 }, { type: "WAREHOUSE", level: 25 }, { type: "FARM", level: 25 }] } } });
  const session = await prisma.session.create({ data: { userId: user.id, expiresAt: new Date(Date.now() + 3600_000) } });
  const refresh = await prisma.refreshToken.create({ data: { userId: user.id, sessionId: session.id, expiresAt: session.expiresAt } });
  return { user, player, village, session, refreshToken: signRefreshToken(user.id, refresh.id, session.id), headers: { authorization: `Bearer ${signAccessToken(user.id, "USER", session.id)}`, "x-world-id": worldId } };
}
beforeAll(async () => {
  // Deliberately fail if infrastructure is unavailable; CI may not silently skip.
  await prisma.$queryRaw`SELECT 1`;
  await redisConnection.ping();
  app = await buildApp({ logger: false });
  worldId = (await prisma.world.create({ data: { name: `Upgrade ${stamp}`, status: "CLOSED", size: 100 } })).id;
});
afterAll(async () => {
  if (app) await app.close();
  await gameQueue.close();
  producerRedis.disconnect(); rateLimitRedis.disconnect(); redisConnection.disconnect();
  await prisma.$disconnect();
});

describe("review regressions", () => {
  it("does not add in-flight battle progress after event finalization", async () => {
    const a = await fixture();
    const event = await prisma.event.create({ data: { worldId, type: "LOOT_RACE", title: "Finalization race", status: "ACTIVE", startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 60000) } });
    await prisma.eventScore.create({ data: { eventId: event.id, playerId: a.player.id, score: 10 } });
    let resume!: () => void;
    let found!: () => void;
    const paused = new Promise<void>((resolve) => { found = resolve; });
    const gate = new Promise<void>((resolve) => { resume = resolve; });
    const recording = gameTx(async (tx) => {
      const intercepted = new Proxy(tx, { get(target, key) {
        if (key !== "event") return Reflect.get(target, key);
        return new Proxy(target.event, { get(model, method) {
          if (method !== "findMany") return Reflect.get(model, method);
          return async (args: Parameters<typeof model.findMany>[0]) => { const rows = await model.findMany(args); found(); await gate; return rows; };
        } });
      } }) as Tx;
      await recordEventProgress(worldId, a.player.id, "LOOT", 50, intercepted);
    });
    await paused;
    try {
      await prisma.event.update({ where: { id: event.id }, data: { endsAt: new Date() } });
      await handleEventEnd(event.id);
    } finally { resume(); }
    await recording;
    expect((await eventStandings(event.id))[0].score).toBe(10);
  });

  it("database failures during authentication and refresh preserve credentials with 503", async () => {
    const a = await fixture();
    const findUser = prisma.user.findUnique;
    prisma.user.findUnique = vi.fn().mockRejectedValue(new Error("database unavailable"));
    try {
      expect((await app.inject({ url: "/me", headers: a.headers })).statusCode).toBe(503);
    } finally { prisma.user.findUnique = findUser; }
    const transaction = prisma.$transaction;
    prisma.$transaction = vi.fn().mockRejectedValueOnce(new Error("database unavailable"));
    try {
      expect((await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: a.refreshToken } })).statusCode).toBe(503);
    } finally { prisma.$transaction = transaction; }
    expect((await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: a.refreshToken } })).statusCode).toBe(200);
  });
  it("serializes competing alliance creations and leadership transfers", async () => {
    const [a, b, c] = await Promise.all([fixture(), fixture(), fixture()]);
    const creations = await Promise.all(["UPA", "UPB"].map((tag) => app.inject({ method: "POST", url: "/alliances", headers: a.headers, payload: { tag, name: `Upgrade ${tag}` } })));
    expect(creations.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    const allianceId = (await prisma.player.findUniqueOrThrow({ where: { id: a.player.id } })).allianceId!;
    expect(await prisma.alliance.count({ where: { worldId } })).toBe(1);
    await prisma.player.updateMany({ where: { id: { in: [b.player.id, c.player.id] } }, data: { allianceId } });
    const transfers = await Promise.all([b, c].map((p) => app.inject({ method: "PATCH", url: `/alliances/${allianceId}/members/${p.player.id}`, headers: a.headers, payload: { role: "LEADER" } })));
    expect(transfers.map((r) => r.statusCode).sort()).toEqual([200, 403]);
    expect(await prisma.player.count({ where: { allianceId, role: "LEADER" } })).toBe(1);
  });

  it("freezes sprint scores and names at the deadline even if processing is late", async () => {
    const a = await fixture();
    const boundary = new Date(Date.now() - 1000);
    const event = await prisma.event.create({ data: { worldId, type: "POINTS_SPRINT", title: "Frozen sprint", status: "ACTIVE", startsAt: new Date(Date.now() - 60000), endsAt: boundary } });
    await prisma.eventScore.create({ data: { eventId: event.id, playerId: a.player.id, baseline: 26 } });
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 126 } });
    await prisma.pointChange.updateMany({ where: { playerId: a.player.id }, data: { occurredAt: new Date(boundary.getTime() - 1000) } });
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 226 } });
    expect((await eventStandings(event.id))[0].score).toBe(100);
    await handleEventEnd(event.id);
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 326, name: `Renamed${stamp}` } });
    expect((await eventStandings(event.id))[0]).toEqual({ playerId: a.player.id, name: a.player.name, score: 100 });
    const read = await app.inject({ url: "/events", headers: a.headers });
    expect(read.json().events.find((e: { id: string }) => e.id === event.id).myScore).toBe(100);
  });

  it("reconstructs a delayed sprint start from recorded point changes", async () => {
    const a = await fixture();
    const event = await prisma.event.create({ data: { worldId, type: "POINTS_SPRINT", title: "Late start", startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 60000) } });
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 126 } });
    await handleEventStart(event.id);
    const score = (await eventStandings(event.id, 100)).find((s) => s.playerId === a.player.id);
    expect(score?.score).toBe(100);
    await prisma.event.update({ where: { id: event.id }, data: { endsAt: new Date() } });
    await handleEventEnd(event.id);
  });

  it("rotates credentials atomically and revokes push registrations on logout", async () => {
    const a = await fixture();
    const token = `ExponentPushToken[upgrade-${stamp}]`;
    expect((await app.inject({ method: "POST", url: "/me/push-token", headers: a.headers, payload: { expoPushToken: token } })).statusCode).toBe(200);
    const refreshes = await Promise.all([1, 2].map(() => app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: a.refreshToken } })));
    expect(refreshes.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    // Old token may close its own session even if rotation just completed.
    expect((await app.inject({ method: "POST", url: "/auth/logout", payload: { refreshToken: a.refreshToken } })).statusCode).toBe(204);
    expect(await prisma.pushDevice.findUnique({ where: { token } })).toBeNull();
    const pair = refreshes.find((r) => r.statusCode === 200)!.json();
    expect((await app.inject({ url: "/me", headers: { authorization: `Bearer ${pair.accessToken}` } })).statusCode).toBe(401);
  });

  it("a device registration moves to the current account and other devices remain", async () => {
    const [a, b] = await Promise.all([fixture(), fixture()]);
    const token = `ExponentPushToken[shared-${stamp}]`;
    for (const p of [a, b]) expect((await app.inject({ method: "POST", url: "/me/push-token", headers: p.headers, payload: { expoPushToken: token } })).statusCode).toBe(200);
    expect((await prisma.pushDevice.findUniqueOrThrow({ where: { token } })).sessionId).toBe(b.session.id);
    await app.inject({ method: "POST", url: "/auth/logout", payload: { refreshToken: a.refreshToken } });
    expect(await prisma.pushDevice.findUnique({ where: { token } })).not.toBeNull();
  });

  it("explicit world selection isolates two clients on the same account", async () => {
    const a = await fixture();
    const world = await prisma.world.create({ data: { name: `Other ${stamp}`, status: "CLOSED" } });
    const other = await prisma.player.create({ data: { userId: a.user.id, worldId: world.id, name: `Other${stamp}`, protectionUntil: new Date(0) } });
    await app.inject({ method: "POST", url: `/worlds/${world.id}/switch`, headers: a.headers });
    expect((await app.inject({ url: "/me", headers: a.headers })).json().id).toBe(a.player.id);
    expect((await app.inject({ url: "/me", headers: { ...a.headers, "x-world-id": world.id } })).json().id).toBe(other.id);
    expect((await app.inject({ url: "/me", headers: { ...a.headers, "x-world-id": "not-joined" } })).statusCode).toBe(403);
  });

  it("committed builds return during a Redis outage and durable effects recover", async () => {
    const a = await fixture();
    producerRedis.disconnect();
    try {
      const began = Date.now();
      const build = await app.inject({ method: "POST", url: `/villages/${a.village.id}/build`, headers: a.headers, payload: { type: "TIMBER" } });
      expect(build.statusCode).toBe(201);
      expect(Date.now() - began).toBeLessThan(6000);
      const item = await prisma.buildQueueItem.findFirstOrThrow({ where: { villageId: a.village.id } });
      await effectsTx(async (_tx, fx) => { fx.jobs.push({ name: "build.complete", entityId: item.id, delayMs: 60000 }); });
      expect(await prisma.gameOutbox.count()).toBeGreaterThan(0);
      expect(await readiness()).toMatchObject({ database: true, scheduler: false });
      await producerRedis.connect();
      await flushOutbox();
      expect(await gameQueue.getJob(`build.complete_${item.id}`)).not.toBeNull();
    } finally { if (producerRedis.status === "end") await producerRedis.connect(); }
  });

  it("password recovery is single use and revokes all sessions", async () => {
    const a = await fixture();
    let code = "";
    await requestRecovery(a.user.email, async (_email, value) => { code = value; });
    expect(code).toHaveLength(64);
    const stored = await prisma.passwordReset.findFirstOrThrow({ where: { userId: a.user.id } });
    expect(stored.tokenHash).not.toBe(code);
    expect(await resetPassword(code, "new-password-123")).toBe(true);
    expect(await resetPassword(code, "another-password-123")).toBe(false);
    expect(await prisma.session.count({ where: { userId: a.user.id } })).toBe(0);
    expect((await app.inject({ method: "POST", url: "/auth/login", payload: { email: a.user.email, password: "new-password-123" } })).statusCode).toBe(200);
  });
});
