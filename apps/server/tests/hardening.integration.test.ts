/**
 * Hardening-wave integration suite — refresh-token rotation/revocation,
 * market merchant reservation + offer caps, event scoping, chat moderation,
 * name impersonation, economy guards. Needs Postgres + Redis; self-skips when
 * infra is down (same pattern as integration.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { DIRECT_SEND_DAILY_CAP, MAX_OPEN_OFFERS_PER_VILLAGE } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { availableMerchants, createOffer } from "../src/services/market";
import { depositResources, spendResources } from "../src/services/economy";
import { createEvent, eventStandings, handleEventStart } from "../src/services/events";
import { buildApp } from "../src/app";
import { ensureWorld } from "../src/services/worldgen";

let infraUp = false;
beforeEach((ctx) => {
  if (!infraUp) ctx.skip();
});

let app: FastifyInstance;
let worldId: string;

const uniq = () => Math.random().toString(36).slice(2, 10);

async function makePlayer(name = `h${uniq()}`) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    payload: { email: `${name}@test.dev`, password: "password123", playerName: name, worldId },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  const player = await prisma.player.findUniqueOrThrow({
    where: { id: body.player.id },
    include: { villages: true },
  });
  return {
    name,
    playerId: player.id,
    userId: player.userId,
    village: player.villages[0],
    accessToken: body.accessToken as string,
    refreshToken: body.refreshToken as string,
    auth: { authorization: `Bearer ${body.accessToken}` },
  };
}

const setBuilding = (villageId: string, type: string, level: number) =>
  prisma.building.upsert({
    where: { villageId_type: { villageId, type } },
    create: { villageId, type, level },
    update: { level },
  });

const setResources = (villageId: string, wood: number, clay: number, iron: number) =>
  prisma.village.update({
    where: { id: villageId },
    data: { wood, clay, iron, resourcesUpdatedAt: new Date() },
  });

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await redisConnection.ping();
    infraUp = true;
  } catch {
    console.warn("hardening integration tests skipped: infra not reachable");
    return;
  }
  app = await buildApp({ logger: false });
  const world = await ensureWorld();
  worldId = world.id;
});

afterAll(async () => {
  if (app) await app.close();
  await gameQueue.close().catch(() => undefined);
  await redisConnection.quit().catch(() => undefined);
  await prisma.$disconnect();
});

describe("refresh-token rotation & revocation", () => {
  it("rotates: a refresh token can be redeemed exactly once", async () => {
    const p = await makePlayer();
    const first = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: p.refreshToken },
    });
    expect(first.statusCode).toBe(200);
    const fresh = first.json();
    expect(fresh.refreshToken).not.toBe(p.refreshToken);

    // replaying the consumed token fails
    const replay = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: p.refreshToken },
    });
    expect(replay.statusCode).toBe(401);

    // the rotated token works
    const second = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: fresh.refreshToken },
    });
    expect(second.statusCode).toBe(200);
  });

  it("logout revokes the session; everywhere revokes all sessions", async () => {
    const p = await makePlayer();
    // second session via login
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: `${p.name}@test.dev`, password: "password123" },
    });
    expect(login.statusCode).toBe(200);
    const session2 = login.json();

    // revoke session 1 only
    const out = await app.inject({
      method: "POST",
      url: "/auth/logout",
      payload: { refreshToken: p.refreshToken },
    });
    expect(out.statusCode).toBe(204);
    expect(
      (await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: p.refreshToken } })).statusCode,
    ).toBe(401);
    // session 2 still alive → rotate it, then revoke everywhere
    const rotated = await app.inject({
      method: "POST",
      url: "/auth/refresh",
      payload: { refreshToken: session2.refreshToken },
    });
    expect(rotated.statusCode).toBe(200);

    const outAll = await app.inject({
      method: "POST",
      url: "/auth/logout",
      payload: { refreshToken: rotated.json().refreshToken, everywhere: true },
    });
    expect(outAll.statusCode).toBe(204);
    expect(await prisma.refreshToken.count({ where: { userId: p.userId } })).toBe(0);
  });

  it("login against a deleted account is a 401, not a 500", async () => {
    const p = await makePlayer();
    const del = await app.inject({ method: "DELETE", url: "/account", headers: p.auth });
    expect(del.statusCode).toBe(200);
    // the sentinel passwordHash ("deleted") used to make argon2.verify throw
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { email: `${p.name}@test.dev`, password: "password123" },
    });
    expect(login.statusCode).toBe(401);
    // deletion also revoked every refresh token
    expect(await prisma.refreshToken.count({ where: { userId: p.userId } })).toBe(0);
  });

  it("deletion anonymizes the public player row", async () => {
    const p = await makePlayer();
    await app.inject({ method: "DELETE", url: "/account", headers: p.auth });
    const player = await prisma.player.findUniqueOrThrow({ where: { id: p.playerId } });
    expect(player.name).not.toBe(p.name);
    expect(player.name).toMatch(/^Deleted-/);
    expect(player.points).toBe(0);
  });
});

describe("market: merchant reservation + offer cap", () => {
  it("open offers reserve merchants — capacity cannot be oversubscribed", async () => {
    const p = await makePlayer();
    await setBuilding(p.village.id, "MARKET", 3); // 6 merchants
    await setBuilding(p.village.id, "WAREHOUSE", 25);
    await setResources(p.village.id, 50000, 50000, 50000);

    // 6000 wood needs all 6 merchants
    const offer = await gameTx((tx) =>
      createOffer(tx, {
        playerId: p.playerId,
        villageId: p.village.id,
        offer: { wood: 6000, clay: 0, iron: 0 },
        ask: { wood: 0, clay: 4000, iron: 0 },
      }),
    );
    expect(await gameTx((tx) => availableMerchants(p.village.id, 3, tx))).toBe(0);

    // a second offer (needs ≥1 merchant) must be rejected — this was the
    // "6 merchants, 30 in flight" exploit
    await expect(
      gameTx((tx) =>
        createOffer(tx, {
          playerId: p.playerId,
          villageId: p.village.id,
          offer: { wood: 1000, clay: 0, iron: 0 },
          ask: { wood: 0, clay: 800, iron: 0 },
        }),
      ),
    ).rejects.toMatchObject({ code: "NO_MERCHANTS" });

    // direct sends are blocked by the same reservation
    const target = await makePlayer();
    const send = await app.inject({
      method: "POST",
      url: `/villages/${p.village.id}/market/send`,
      headers: p.auth,
      payload: { targetVillageId: target.village.id, wood: 100, clay: 0, iron: 0 },
    });
    expect(send.statusCode).not.toBe(201);
    expect(send.json().code).toBe("NO_MERCHANTS");

    // cancelling frees the reservation
    const cancel = await app.inject({
      method: "DELETE",
      url: `/market/offers/${offer.id}`,
      headers: p.auth,
    });
    expect(cancel.statusCode).toBe(200);
    expect(await gameTx((tx) => availableMerchants(p.village.id, 3, tx))).toBe(6);
  }, 90_000);

  it("caps open offers per village", async () => {
    const p = await makePlayer();
    await setBuilding(p.village.id, "MARKET", 25); // 50 merchants — cap binds first
    await setBuilding(p.village.id, "WAREHOUSE", 25);
    await setResources(p.village.id, 100000, 100000, 100000);

    for (let i = 0; i < MAX_OPEN_OFFERS_PER_VILLAGE; i++) {
      await gameTx((tx) =>
        createOffer(tx, {
          playerId: p.playerId,
          villageId: p.village.id,
          offer: { wood: 1000, clay: 0, iron: 0 },
          ask: { wood: 0, clay: 800, iron: 0 },
        }),
      );
    }
    await expect(
      gameTx((tx) =>
        createOffer(tx, {
          playerId: p.playerId,
          villageId: p.village.id,
          offer: { wood: 1000, clay: 0, iron: 0 },
          ask: { wood: 0, clay: 800, iron: 0 },
        }),
      ),
    ).rejects.toMatchObject({ code: "TOO_MANY_OFFERS" });
  }, 90_000);
});

describe("market: anti-pushing direct-send cap", () => {
  it("caps direct sends to another player per rolling 24h; own villages exempt", async () => {
    const sender = await makePlayer();
    const recipient = await makePlayer();
    // 100k wood needs 100 merchants — level 60 market (DB-direct, bypasses
    // in-game caps) gives 120 so capacity never interferes with the cap test
    await setBuilding(sender.village.id, "MARKET", 60);
    await setBuilding(sender.village.id, "WAREHOUSE", 30);
    await setResources(sender.village.id, 500_000, 500_000, 500_000);

    // exhaust the cap in one send
    const full = await app.inject({
      method: "POST",
      url: `/villages/${sender.village.id}/market/send`,
      headers: sender.auth,
      payload: { targetVillageId: recipient.village.id, wood: DIRECT_SEND_DAILY_CAP, clay: 0, iron: 0 },
    });
    expect(full.statusCode).toBe(201);

    // one more resource to the same player → blocked
    const over = await app.inject({
      method: "POST",
      url: `/villages/${sender.village.id}/market/send`,
      headers: sender.auth,
      payload: { targetVillageId: recipient.village.id, wood: 1, clay: 0, iron: 0 },
    });
    expect(over.statusCode).not.toBe(201);
    expect(over.json().code).toBe("PUSHING_CAP");

    // a different recipient has a fresh bucket
    const other = await makePlayer();
    const fresh = await app.inject({
      method: "POST",
      url: `/villages/${sender.village.id}/market/send`,
      headers: sender.auth,
      payload: { targetVillageId: other.village.id, wood: 1000, clay: 0, iron: 0 },
    });
    expect(fresh.statusCode).toBe(201);
  }, 120_000);
});

describe("events: scoping + bounded standings", () => {
  it("standings are world-scoped — cross-world event IDs 404", async () => {
    const p = await makePlayer();
    const otherWorld = await prisma.world.create({
      data: { name: `hw-${uniq()}`, status: "OPEN" },
    });
    const foreign = await createEvent({
      worldId: otherWorld.id,
      type: "LOOT_RACE",
      startsInMinutes: 60,
      durationHours: 1,
      prizeWood: 0,
      prizeClay: 0,
      prizeIron: 0,
    });
    const res = await app.inject({
      method: "GET",
      url: `/events/${foreign.id}/standings`,
      headers: p.auth,
    });
    expect(res.statusCode).toBe(404);
  });

  it("POINTS_SPRINT standings: DB-side top-N matches point deltas", async () => {
    const p1 = await makePlayer();
    const p2 = await makePlayer();
    const event = await createEvent({
      worldId,
      type: "POINTS_SPRINT",
      startsInMinutes: 0,
      durationHours: 1,
      prizeWood: 0,
      prizeClay: 0,
      prizeIron: 0,
    });
    await handleEventStart(event.id); // snapshots baselines
    // deltas far above anything parallel suites could produce, so top-10
    // membership is deterministic even with other tests mutating points
    await prisma.player.update({ where: { id: p1.playerId }, data: { points: { increment: 5_000_000 } } });
    await prisma.player.update({ where: { id: p2.playerId }, data: { points: { increment: 3_000_000 } } });

    const standings = await eventStandings(event.id, 10);
    const s1 = standings.find((s) => s.playerId === p1.playerId);
    const s2 = standings.find((s) => s.playerId === p2.playerId);
    expect(s1?.score).toBe(5_000_000);
    expect(s2?.score).toBe(3_000_000);
    expect(standings.indexOf(s1!)).toBeLessThan(standings.indexOf(s2!));
    expect(standings.length).toBeLessThanOrEqual(10); // bounded
  }, 90_000);
});

describe("chat moderation", () => {
  it("alliance chat rejects profanity (parity with world chat)", async () => {
    const p = await makePlayer();
    const created = await app.inject({
      method: "POST",
      url: "/alliances",
      headers: p.auth,
      payload: { tag: `H${uniq().slice(0, 3)}`, name: `Hard ${uniq().slice(0, 6)}` },
    });
    expect(created.statusCode).toBe(201);
    const allianceId = created.json().alliance.id;

    const profane = await app.inject({
      method: "POST",
      url: `/alliances/${allianceId}/messages`,
      headers: p.auth,
      payload: { body: "you are all fuckwits" },
    });
    expect(profane.statusCode).toBe(400);
    expect(profane.json().code).toBe("PROFANITY");

    const clean = await app.inject({
      method: "POST",
      url: `/alliances/${allianceId}/messages`,
      headers: p.auth,
      payload: { body: "rally at dawn" },
    });
    expect(clean.statusCode).toBe(201);
  });

  it("whitespace-only world-chat messages are rejected", async () => {
    const p = await makePlayer();
    const res = await app.inject({
      method: "POST",
      url: "/world-chat",
      headers: p.auth,
      payload: { body: "   " },
    });
    expect(res.statusCode).toBe(400);
  });

  it("admins can delete world-chat messages (audited)", async () => {
    const speaker = await makePlayer();
    const admin = await makePlayer();
    await prisma.user.update({ where: { id: admin.userId }, data: { role: "ADMIN" } });

    const posted = await app.inject({
      method: "POST",
      url: "/world-chat",
      headers: speaker.auth,
      payload: { body: `delete me ${uniq()}` },
    });
    expect(posted.statusCode).toBe(201);
    const messageId = posted.json().message.id;

    const del = await app.inject({
      method: "DELETE",
      url: `/admin/world-messages/${messageId}`,
      headers: admin.auth,
    });
    expect(del.statusCode).toBe(200);

    const chat = await app.inject({ method: "GET", url: "/world-chat", headers: speaker.auth });
    const ids = chat.json().messages.map((m: { id: string }) => m.id);
    expect(ids).not.toContain(messageId);

    const audit = await prisma.adminAuditLog.findFirst({
      where: { action: "delete-world-message", adminId: admin.userId },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();

    // non-admins cannot
    const forbidden = await app.inject({
      method: "DELETE",
      url: `/admin/world-messages/${messageId}`,
      headers: speaker.auth,
    });
    expect(forbidden.statusCode).toBe(403);
  });
});

describe("name impersonation", () => {
  it("registration rejects case-variant duplicates", async () => {
    const name = `Case${uniq().slice(0, 6)}`;
    await makePlayer(name);
    const res = await app.inject({
      method: "POST",
      url: "/auth/register",
      payload: {
        email: `${uniq()}@test.dev`,
        password: "password123",
        playerName: name.toLowerCase(),
        worldId,
      },
    });
    expect(res.statusCode).not.toBe(201);
    expect(res.json().code).toBe("NAME_TAKEN");
  });
});

describe("economy guards", () => {
  it("spendResources rejects negative costs (mint guard)", async () => {
    const p = await makePlayer();
    await expect(
      gameTx((tx) => spendResources(p.village.id, { wood: -100, clay: 0, iron: 0 }, tx)),
    ).rejects.toMatchObject({ code: "BAD_AMOUNT" });
  });

  it("depositResources reports what the warehouse cap destroyed", async () => {
    const p = await makePlayer();
    await setBuilding(p.village.id, "WAREHOUSE", 1);
    const result = await gameTx(async (tx) => {
      await tx.village.update({
        where: { id: p.village.id },
        data: { wood: 0, clay: 0, iron: 0, resourcesUpdatedAt: new Date() },
      });
      return depositResources(p.village.id, { wood: 10_000_000, clay: 0, iron: 0 }, tx);
    });
    expect(result.lost.wood).toBeGreaterThan(0);
    expect(result.wood + result.lost.wood).toBeGreaterThanOrEqual(10_000_000);
  });
});

describe("rankings", () => {
  it("alliance rankings aggregate in the DB and paginate", async () => {
    const p = await makePlayer();
    const created = await app.inject({
      method: "POST",
      url: "/alliances",
      headers: p.auth,
      payload: { tag: `R${uniq().slice(0, 3)}`, name: `Rank ${uniq().slice(0, 6)}` },
    });
    expect(created.statusCode).toBe(201);
    const allianceId = created.json().alliance.id;

    const res = await app.inject({
      method: "GET",
      url: "/rankings?type=alliances&limit=100",
      headers: p.auth,
    });
    expect(res.statusCode).toBe(200);
    const rows = res.json().rankings as Array<{ id: string; members: number; points: number }>;
    const mine = rows.find((r) => r.id === allianceId);
    expect(mine).toBeDefined();
    expect(mine!.members).toBe(1);
    // sorted desc by points
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i - 1].points).toBeGreaterThanOrEqual(rows[i].points);
    }
  });
});
