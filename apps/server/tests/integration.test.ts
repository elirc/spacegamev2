/**
 * Integration suite — needs Postgres + Redis (docker compose up).
 * Skips itself cleanly when infra is down so `pnpm test` stays green anywhere.
 *
 * Covers the milestone gates:
 *  - M2: parallel-spend race cannot dupe resources; build queue lifecycle
 *  - M3: two accounts fight, both get correct, consistent reports
 *  - M4: startup reconciliation resolves overdue timers
 *  - M5: conquest edge cases that need real state (noble-as-support, capture
 *        keeps build queue / zeroes train queue, account deletion → barbarian)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { COIN_COST, UNITS, totalPop } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { settleResources, spendResources, usedPopulation } from "../src/services/economy";
import { cancelBuild, queueBuild } from "../src/services/construction";
import { sendCommand } from "../src/services/commands";
import { queueTrain } from "../src/services/training";
import {
  handleBuildComplete,
  handleCommandArrive,
  handleCommandReturn,
} from "../src/workers/handlers";
import { reconcile } from "../src/reconcile";
import { buildApp } from "../src/app";
import { ensureWorld } from "../src/services/worldgen";

let infraUp = false;

const suite = describe;

// probe infra once; every test self-skips when Postgres/Redis are down
beforeEach((ctx) => {
  if (!infraUp) ctx.skip();
});

let app: FastifyInstance;
let worldId: string;

const uniq = () => Math.random().toString(36).slice(2, 10);

async function makePlayer(name = `p${uniq()}`) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    // pin to the suite's world — other suites/runs may have created newer ones
    payload: { email: `${name}@test.dev`, password: "password123", playerName: name, worldId },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  const player = await prisma.player.findUniqueOrThrow({
    where: { id: body.player.id },
    include: { villages: true },
  });
  return {
    token: body.accessToken as string,
    playerId: player.id,
    village: player.villages[0],
    auth: { authorization: `Bearer ${body.accessToken}` },
  };
}

const setResources = (villageId: string, wood: number, clay: number, iron: number) =>
  prisma.village.update({
    where: { id: villageId },
    data: { wood, clay, iron, resourcesUpdatedAt: new Date() },
  });

const setBuilding = async (villageId: string, type: string, level: number) => {
  await prisma.building.upsert({
    where: { villageId_type: { villageId, type } },
    create: { villageId, type, level },
    update: { level },
  });
};

const giveUnits = async (villageId: string, unitType: string, count: number) => {
  const existing = await prisma.villageUnit.findFirst({
    where: { villageId, unitType, supportFromVillageId: null },
  });
  if (existing) await prisma.villageUnit.update({ where: { id: existing.id }, data: { count } });
  else await prisma.villageUnit.create({ data: { villageId, unitType, count } });
};

/** Force a command due and resolve it through the real worker handler. */
async function forceArrive(commandId: string) {
  await prisma.command.update({
    where: { id: commandId },
    data: { arrivesAt: new Date(Date.now() - 1000) },
  });
  await handleCommandArrive(commandId);
}

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await redisConnection.ping();
    infraUp = true;
  } catch {
    console.warn("⚠ integration tests skipped: Postgres/Redis not reachable");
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

suite("auth + spawn (M1/M2 gate)", () => {
  it("register spawns a village with 26 points and starting buildings", async () => {
    const p = await makePlayer();
    expect(p.village).toBeTruthy();
    expect(p.village.points).toBe(26);
    const buildings = await prisma.building.findMany({ where: { villageId: p.village.id } });
    expect(buildings.filter((b) => b.level === 1)).toHaveLength(6);
    const me = await app.inject({ method: "GET", url: "/me", headers: p.auth });
    expect(me.statusCode).toBe(200);
    expect(me.json().isProtected).toBe(true);
  });

  it("spawn seeds barbarian villages nearby (~30% density target)", async () => {
    const p = await makePlayer();
    const barbs = await prisma.village.count({
      where: {
        worldId,
        playerId: null,
        x: { gte: p.village.x - 4, lte: p.village.x + 4 },
        y: { gte: p.village.y - 4, lte: p.village.y + 4 },
      },
    });
    expect(barbs).toBeGreaterThan(5);
  });
});

suite("economy (M2 gate)", () => {
  it("PARALLEL-SPEND RACE: concurrent spends cannot dupe resources", async () => {
    const p = await makePlayer();
    await setResources(p.village.id, 1000, 1000, 1000);
    const cost = { wood: 300, clay: 0, iron: 0 };

    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, () => gameTx((tx) => spendResources(p.village.id, cost, tx))),
    );
    const succeeded = attempts.filter((a) => a.status === "fulfilled").length;

    const village = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    // production trickle aside, wood must equal 1000 − 300×succeeded (± tiny accrual)
    expect(succeeded).toBeLessThanOrEqual(3); // 4×300 > 1000 — over-spend impossible
    expect(village.wood).toBeGreaterThanOrEqual(0);
    expect(village.wood).toBeLessThan(1000 - 300 * succeeded + 5);
  });

  it("you cannot queue buildings in someone else's village", async () => {
    const attacker = await makePlayer();
    const victim = await makePlayer();
    await setResources(victim.village.id, 5000, 5000, 5000);
    const res = await app.inject({
      method: "POST",
      url: `/villages/${victim.village.id}/build`,
      headers: attacker.auth,
      payload: { type: "TIMBER" },
    });
    expect(res.statusCode).toBe(403);
    expect(
      await prisma.buildQueueItem.count({ where: { villageId: victim.village.id } }),
    ).toBe(0);
    // and the victim's resources were not spent
    const v = await prisma.village.findUniqueOrThrow({ where: { id: victim.village.id } });
    expect(v.wood).toBeGreaterThanOrEqual(5000);
  });

  it("build queue: 2 slots for free players, costs deducted, worker levels up", async () => {
    const p = await makePlayer();
    await setResources(p.village.id, 5000, 5000, 5000);

    const q1 = await gameTx((tx) => queueBuild(p.village.id, "TIMBER", { playerId: p.playerId, premiumUntil: null }, tx));
    const q2 = await gameTx((tx) => queueBuild(p.village.id, "CLAY", { playerId: p.playerId, premiumUntil: null }, tx));
    expect(q2.item.startsAt.getTime()).toBe(q1.item.completesAt.getTime()); // sequential
    await expect(
      gameTx((tx) => queueBuild(p.village.id, "IRON", { playerId: p.playerId, premiumUntil: null }, tx)),
    ).rejects.toMatchObject({ code: "QUEUE_FULL" });

    // force completion through the real worker handler
    await prisma.buildQueueItem.update({
      where: { id: q1.item.id },
      data: { completesAt: new Date(Date.now() - 1000) },
    });
    await handleBuildComplete(q1.item.id);
    const timber = await prisma.building.findFirst({
      where: { villageId: p.village.id, type: "TIMBER" },
    });
    expect(timber?.level).toBe(2);
    // idempotency: running the worker again must be a no-op
    await handleBuildComplete(q1.item.id);
    const timberAgain = await prisma.building.findFirst({
      where: { villageId: p.village.id, type: "TIMBER" },
    });
    expect(timberAgain?.level).toBe(2);
    // points recomputed
    const village = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    expect(village.points).toBeGreaterThan(26);
  });

  it("cancelling a queued item: 90% refund, in-progress item keeps its clock, later same-type upgrades shift down with delta refund", async () => {
    const p = await makePlayer();
    await setBuilding(p.village.id, "WAREHOUSE", 10); // room for refunds
    await setResources(p.village.id, 5000, 5000, 5000);

    // queue TIMBER→2 then TIMBER→3
    const q1 = await gameTx((tx) => queueBuild(p.village.id, "TIMBER", { playerId: p.playerId, premiumUntil: null }, tx));
    const q2 = await gameTx((tx) => queueBuild(p.village.id, "TIMBER", { playerId: p.playerId, premiumUntil: null }, tx));
    expect(q1.item.targetLevel).toBe(2);
    expect(q2.item.targetLevel).toBe(3);
    const q1CompletesAt = q1.item.completesAt.getTime();
    const afterQueueing = (await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } })).wood;

    // cancel the SECOND item: the in-progress first item must keep its clock
    await gameTx((tx) => cancelBuild(q2.item.id, p.playerId, tx));
    const first = await prisma.buildQueueItem.findUniqueOrThrow({ where: { id: q1.item.id } });
    expect(first.completesAt.getTime()).toBe(q1CompletesAt);
    expect(first.targetLevel).toBe(2);
    // 90% of the level-3 cost came back
    const afterCancel = (await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } })).wood;
    expect(afterCancel).toBeGreaterThan(afterQueueing);

    // re-queue →3, then cancel the FIRST (→2): survivor must shift down to →2
    const q3 = await gameTx((tx) => queueBuild(p.village.id, "TIMBER", { playerId: p.playerId, premiumUntil: null }, tx));
    expect(q3.item.targetLevel).toBe(3);
    await gameTx((tx) => cancelBuild(q1.item.id, p.playerId, tx));
    const survivor = await prisma.buildQueueItem.findUniqueOrThrow({ where: { id: q3.item.id } });
    expect(survivor.targetLevel).toBe(2); // no level-skip from 1 → 3
  });

  it("loyalty regen survives frequent settles (anchor advances only by credited points)", async () => {
    const p = await makePlayer();
    // drop loyalty to 50 with the anchor 90 minutes in the past
    await prisma.village.update({
      where: { id: p.village.id },
      data: { loyalty: 50, loyaltyUpdatedAt: new Date(Date.now() - 90 * 60_000) },
    });
    const v1 = await gameTx((tx) => settleResources(p.village.id, tx));
    expect(v1.loyalty).toBe(51); // 1.5h × 1/hr → +1, keep the 0.5h remainder
    const anchor1 = (await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } }))
      .loyaltyUpdatedAt.getTime();
    // rapid re-settles must not eat the fractional 30 minutes of progress
    await gameTx((tx) => settleResources(p.village.id, tx));
    await gameTx((tx) => settleResources(p.village.id, tx));
    const after = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    expect(after.loyalty).toBe(51);
    expect(after.loyaltyUpdatedAt.getTime()).toBe(anchor1); // anchor untouched until the next whole point
    // ~90 min ago + 60 min consumed → anchor sits ~30 min in the past
    expect(Date.now() - anchor1).toBeGreaterThan(25 * 60_000);
    expect(Date.now() - anchor1).toBeLessThan(35 * 60_000);
  });

  it("insufficient resources rejects the queue request", async () => {
    const p = await makePlayer();
    await setResources(p.village.id, 0, 0, 0);
    await expect(
      gameTx((tx) => queueBuild(p.village.id, "HQ", { playerId: p.playerId, premiumUntil: null }, tx)),
    ).rejects.toMatchObject({ code: "INSUFFICIENT_RESOURCES" });
  });
});

suite("military (M3 gate)", () => {
  it("two accounts fight; both get consistent reports; survivors return with loot", async () => {
    const attacker = await makePlayer();
    const defender = await makePlayer();
    // end protection for both (attacks between players)
    await prisma.player.updateMany({
      where: { id: { in: [attacker.playerId, defender.playerId] } },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    await giveUnits(attacker.village.id, "AXE", 500);
    await giveUnits(defender.village.id, "SPEAR", 50);
    await setResources(defender.village.id, 2000, 2000, 2000);

    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: attacker.playerId,
        originVillageId: attacker.village.id,
        targetVillageId: defender.village.id,
        kind: "ATTACK",
        units: { AXE: 500 },
      }),
    );
    // garrison decremented immediately
    const garrison = await prisma.villageUnit.findFirst({
      where: { villageId: attacker.village.id, unitType: "AXE", supportFromVillageId: null },
    });
    expect(garrison).toBeNull();

    await forceArrive(sent.command.id);

    const cmd = await prisma.command.findUniqueOrThrow({ where: { id: sent.command.id } });
    expect(cmd.status).toBe("RESOLVED");

    const atkReport = await prisma.report.findFirst({
      where: { playerId: attacker.playerId, type: "BATTLE" },
      orderBy: { createdAt: "desc" },
    });
    const defReport = await prisma.report.findFirst({
      where: { playerId: defender.playerId, type: "BATTLE" },
      orderBy: { createdAt: "desc" },
    });
    expect(atkReport).toBeTruthy();
    expect(defReport).toBeTruthy();

    const atkPayload = atkReport!.payload as never as {
      attackerWon: boolean;
      luck: number;
      attacker: { sent: Record<string, number>; losses: Record<string, number>; survivors: Record<string, number> };
      defender: { sent: Record<string, number>; losses: Record<string, number> };
      loot: { wood: number; clay: number; iron: number };
    };
    // 500 axes vs 50 spears wins under any luck roll
    expect(atkPayload.attackerWon).toBe(true);
    expect(atkPayload.luck).toBeGreaterThanOrEqual(-0.15);
    expect(atkPayload.luck).toBeLessThanOrEqual(0.15);
    // report math internally consistent: losses + survivors = sent
    expect(
      (atkPayload.attacker.losses.AXE ?? 0) + (atkPayload.attacker.survivors.AXE ?? 0),
    ).toBe(500);
    expect(atkPayload.defender.losses.SPEAR).toBe(50); // defender wiped
    expect(atkPayload.loot.wood).toBeGreaterThan(0);

    // defender's report must NOT leak attacker survivors (Doc 01 §2.5)
    const defPayload = defReport!.payload as never as {
      attacker: Record<string, unknown>;
    };
    expect(defPayload.attacker).not.toHaveProperty("survivors");
    expect(defPayload.attacker).not.toHaveProperty("losses");

    // survivors return home with loot
    const ret = await prisma.command.findFirst({
      where: { targetVillageId: attacker.village.id, kind: "RETURN", status: "MARCHING" },
    });
    expect(ret).toBeTruthy();
    expect(ret!.lootWood + ret!.lootClay + ret!.lootIron).toBeGreaterThan(0);
    await prisma.command.update({
      where: { id: ret!.id },
      data: { arrivesAt: new Date(Date.now() - 1000) },
    });
    await handleCommandReturn(ret!.id);
    const home = await prisma.villageUnit.findFirst({
      where: { villageId: attacker.village.id, unitType: "AXE", supportFromVillageId: null },
    });
    expect(home?.count).toBeGreaterThan(0);
  });

  it("scout mission produces intel and returns", async () => {
    const p = await makePlayer();
    const barb = await prisma.village.findFirstOrThrow({
      where: { worldId, playerId: null },
    });
    await giveUnits(p.village.id, "SCOUT", 3);
    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: p.playerId,
        originVillageId: p.village.id,
        targetVillageId: barb.id,
        kind: "SCOUT",
        units: { SCOUT: 3 },
      }),
    );
    await forceArrive(sent.command.id);
    const report = await prisma.report.findFirst({
      where: { playerId: p.playerId, type: "SCOUT" },
    });
    expect(report).toBeTruthy();
    const payload = report!.payload as never as { resources: object; buildings: object; loyalty: number };
    expect(payload.resources).toBeTruthy();
    expect(payload.loyalty).toBe(100);
  });

  it("beginner protection blocks player-vs-player attacks both ways", async () => {
    const a = await makePlayer();
    const b = await makePlayer();
    await giveUnits(a.village.id, "AXE", 10);
    await expect(
      gameTx((tx) =>
        sendCommand(tx, {
          playerId: a.playerId,
          originVillageId: a.village.id,
          targetVillageId: b.village.id,
          kind: "ATTACK",
          units: { AXE: 10 },
        }),
      ),
    ).rejects.toMatchObject({ code: "TARGET_PROTECTED" });
  });

  it("attacking your own village is rejected (lossless self-farming exploit)", async () => {
    const p = await makePlayer();
    // second village for the same player on a free tile
    let second;
    for (let attempt = 0; ; attempt++) {
      try {
        second = await prisma.village.create({
          data: {
            worldId,
            playerId: p.playerId,
            name: "Second",
            x: Math.floor(Math.random() * 400) + 50,
            y: Math.floor(Math.random() * 400) + 50,
          },
        });
        break;
      } catch (err) {
        if ((err as { code?: string }).code === "P2002" && attempt < 10) continue;
        throw err;
      }
    }
    await giveUnits(p.village.id, "AXE", 10);
    await expect(
      gameTx((tx) =>
        sendCommand(tx, {
          playerId: p.playerId,
          originVillageId: p.village.id,
          targetVillageId: second.id,
          kind: "ATTACK",
          units: { AXE: 10 },
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_TARGET" });
    // internal logistics stays legal: SUPPORT between own villages
    await expect(
      gameTx((tx) =>
        sendCommand(tx, {
          playerId: p.playerId,
          originVillageId: p.village.id,
          targetVillageId: second.id,
          kind: "SUPPORT",
          units: { AXE: 10 },
        }),
      ),
    ).resolves.toBeTruthy();
  });

  it("TROOP-DUPE RACE: concurrent sends cannot march the same garrison twice", async () => {
    const p = await makePlayer();
    const barb = await prisma.village.findFirstOrThrow({ where: { worldId, playerId: null } });
    await giveUnits(p.village.id, "AXE", 100);

    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        gameTx((tx) =>
          sendCommand(tx, {
            playerId: p.playerId,
            originVillageId: p.village.id,
            targetVillageId: barb.id,
            kind: "ATTACK",
            units: { AXE: 100 },
          }),
        ),
      ),
    );
    const succeeded = attempts.filter((a) => a.status === "fulfilled").length;
    expect(succeeded).toBe(1); // the other four must see an empty garrison

    const marching = await prisma.commandUnit.aggregate({
      where: {
        unitType: "AXE",
        command: { originVillageId: p.village.id, status: "MARCHING" },
      },
      _sum: { count: true },
    });
    expect(marching._sum.count ?? 0).toBe(100); // exactly what existed — no dupes
  });

  it("mid-flight self-capture: an attack landing on a village you now own bounces home without a battle", async () => {
    const attacker = await makePlayer();
    const defender = await makePlayer();
    const supporter = await makePlayer();
    await prisma.player.updateMany({
      where: { id: { in: [attacker.playerId, defender.playerId] } },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    await giveUnits(attacker.village.id, "AXE", 300);
    await giveUnits(defender.village.id, "SPEAR", 40);
    // foreign support rushed into the target — a real battle would kill it
    await prisma.villageUnit.create({
      data: {
        villageId: defender.village.id,
        unitType: "SWORD",
        count: 25,
        supportFromVillageId: supporter.village.id,
      },
    });

    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: attacker.playerId,
        originVillageId: attacker.village.id,
        targetVillageId: defender.village.id,
        kind: "ATTACK",
        units: { AXE: 300 },
      }),
    );
    // simulate a wave-1 capture landing first: the village flips mid-flight
    await prisma.village.update({
      where: { id: defender.village.id },
      data: { playerId: attacker.playerId },
    });
    await forceArrive(sent.command.id);

    const cmd = await prisma.command.findUniqueOrThrow({ where: { id: sent.command.id } });
    expect(cmd.status).toBe("RESOLVED");

    // the full army turns around: no losses, no loot
    const ret = await prisma.command.findFirst({
      where: { targetVillageId: attacker.village.id, kind: "RETURN", status: "MARCHING" },
      include: { units: true },
    });
    expect(ret).toBeTruthy();
    expect(ret!.originVillageId).toBe(defender.village.id);
    expect(ret!.units).toHaveLength(1);
    expect(ret!.units[0]).toMatchObject({ unitType: "AXE", count: 300 });
    expect(ret!.lootWood + ret!.lootClay + ret!.lootIron).toBe(0);

    // the attacker is told why the army came back
    const report = await prisma.report.findFirst({
      where: { playerId: attacker.playerId, type: "SYSTEM" },
      orderBy: { createdAt: "desc" },
    });
    expect(report).toBeTruthy();
    expect((report!.payload as { kind?: string }).kind).toBe("attack-bounced");
    // no battle happened — neither side got a BATTLE report
    expect(
      await prisma.report.count({ where: { playerId: attacker.playerId, type: "BATTLE" } }),
    ).toBe(0);
    expect(
      await prisma.report.count({ where: { playerId: defender.playerId, type: "BATTLE" } }),
    ).toBe(0);

    // garrison and stationed foreign support are untouched
    const spears = await prisma.villageUnit.findFirst({
      where: { villageId: defender.village.id, unitType: "SPEAR", supportFromVillageId: null },
    });
    expect(spears?.count).toBe(40);
    const support = await prisma.villageUnit.findFirst({
      where: { villageId: defender.village.id, supportFromVillageId: supporter.village.id },
    });
    expect(support?.count).toBe(25);
  }, 90_000);

  it("training respects barracks requirement and farm cap", async () => {
    const p = await makePlayer();
    await setResources(p.village.id, 9000, 9000, 9000);
    await expect(
      gameTx((tx) => queueTrain(p.village.id, "SPEAR", 5, tx)),
    ).rejects.toMatchObject({ code: "REQUIREMENTS_UNMET" }); // no barracks yet
    await setBuilding(p.village.id, "BARRACKS", 1);
    const q = await gameTx((tx) => queueTrain(p.village.id, "SPEAR", 5, tx));
    expect(q.item.count).toBe(5);
    // farm cap: level-1 farm = 240 pop; queueing 300 more spears must fail
    await setResources(p.village.id, 99999, 99999, 99999);
    await expect(
      gameTx((tx) => queueTrain(p.village.id, "SPEAR", 300, tx)),
    ).rejects.toMatchObject({ code: "FARM_FULL" });
  });
});

suite("world (M4 gate)", () => {
  it("startup reconciliation resolves overdue timers (Doc 01 §10.6)", async () => {
    const p = await makePlayer();
    await setResources(p.village.id, 5000, 5000, 5000);
    const q = await gameTx((tx) => queueBuild(p.village.id, "TIMBER", { playerId: p.playerId, premiumUntil: null }, tx));
    // simulate a crash: job never scheduled, completesAt in the past
    await prisma.buildQueueItem.update({
      where: { id: q.item.id },
      data: { completesAt: new Date(Date.now() - 5000), startsAt: new Date(Date.now() - 9000) },
    });
    await reconcile();
    const timber = await prisma.building.findFirst({
      where: { villageId: p.village.id, type: "TIMBER" },
    });
    expect(timber?.level).toBe(2);
  });
});

suite("conquest (M5 gate — Doc 03 §5 rows needing real state)", () => {
  /** A player with academy, coin, and a noble ready to march. */
  async function makeNobleLord() {
    const p = await makePlayer();
    await setBuilding(p.village.id, "HQ", 20);
    await setBuilding(p.village.id, "BARRACKS", 15);
    await setBuilding(p.village.id, "ACADEMY", 1);
    await setBuilding(p.village.id, "FARM", 25);
    await setBuilding(p.village.id, "WAREHOUSE", 25);
    await setResources(p.village.id, 400000, 400000, 400000);
    await prisma.player.update({
      where: { id: p.playerId },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    return p;
  }

  it("coin mint spends resources and raises the noble cap", async () => {
    const p = await makeNobleLord();
    const res = await app.inject({
      method: "POST",
      url: `/villages/${p.village.id}/mint-coin`,
      headers: p.auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().coinsMinted).toBe(1);
    const village = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    expect(village.wood).toBeLessThanOrEqual(400000 - COIN_COST.wood + 100);
  });

  it("row 3: nobles cannot be sent as SUPPORT", async () => {
    const p = await makeNobleLord();
    await prisma.player.update({ where: { id: p.playerId }, data: { coinsMinted: 1 } });
    await giveUnits(p.village.id, "NOBLE", 1);
    const other = await makePlayer();
    await expect(
      gameTx((tx) =>
        sendCommand(tx, {
          playerId: p.playerId,
          originVillageId: p.village.id,
          targetVillageId: other.village.id,
          kind: "SUPPORT",
          units: { NOBLE: 1 },
        }),
      ),
    ).rejects.toMatchObject({ code: "NOBLE_NOT_ALLOWED" });
  });

  it("noble training is capped by coins minted", async () => {
    const p = await makeNobleLord();
    await expect(
      gameTx((tx) => queueTrain(p.village.id, "NOBLE", 1, tx)),
    ).rejects.toMatchObject({ code: "NOBLE_CAP" }); // 0 coins
    await prisma.player.update({ where: { id: p.playerId }, data: { coinsMinted: 1 } });
    const q = await gameTx((tx) => queueTrain(p.village.id, "NOBLE", 1, tx));
    expect(q.item.unitType).toBe("NOBLE");
    expect(UNITS.NOBLE.pop).toBe(100);
  });

  it("rows 4+6: capturing a barbarian village — loyalty hits, capture at ≤0, build queue survives, train queue zeroed", async () => {
    const p = await makeNobleLord();
    await prisma.player.update({ where: { id: p.playerId }, data: { coinsMinted: 5 } });
    await giveUnits(p.village.id, "NOBLE", 4);
    await giveUnits(p.village.id, "AXE", 2000);

    const barb = await prisma.village.findFirstOrThrow({ where: { worldId, playerId: null } });
    await prisma.villageUnit.deleteMany({ where: { villageId: barb.id } }); // defenderless
    await prisma.village.update({
      where: { id: barb.id },
      data: { loyalty: 30, loyaltyUpdatedAt: new Date() },
    });
    // a running build queue item on the barb (pretend a previous owner queued it)
    await prisma.buildQueueItem.create({
      data: {
        villageId: barb.id, buildingType: "WALL", targetLevel: 1,
        startsAt: new Date(), completesAt: new Date(Date.now() + 3600_000), jobId: "test-keep",
      },
    });
    await prisma.trainQueueItem.create({
      data: {
        villageId: barb.id, unitType: "SPEAR", count: 10,
        completesAt: new Date(Date.now() + 3600_000), jobId: "test-zero",
      },
    });

    // hit 1: loyalty 30 → 30−(20..35); may or may not capture. Force determinism:
    await prisma.village.update({ where: { id: barb.id }, data: { loyalty: 10 } });
    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: p.playerId,
        originVillageId: p.village.id,
        targetVillageId: barb.id,
        kind: "ATTACK",
        units: { AXE: 1000, NOBLE: 1 },
      }),
    );
    await forceArrive(sent.command.id);

    const captured = await prisma.village.findUniqueOrThrow({ where: { id: barb.id } });
    expect(captured.playerId).toBe(p.playerId); // 10 − ≥20 ≤ 0 → flipped
    expect(captured.loyalty).toBe(25); // post-capture loyalty (Doc 03 §3)
    // row 4: build queue keeps running; train queue zeroed
    expect(await prisma.buildQueueItem.count({ where: { villageId: barb.id } })).toBe(1);
    expect(await prisma.trainQueueItem.count({ where: { villageId: barb.id } })).toBe(0);
    // the capturing noble was consumed: survivors returning include 0 nobles
    const ret = await prisma.command.findFirst({
      where: { targetVillageId: p.village.id, kind: "RETURN", status: "MARCHING" },
      include: { units: true },
      orderBy: { departedAt: "desc" },
    });
    expect(ret).toBeTruthy();
    expect(ret!.units.find((u) => u.unitType === "NOBLE")).toBeUndefined();
    expect(ret!.units.find((u) => u.unitType === "AXE")?.count).toBeGreaterThan(0);
  });

  it("capture detaches the old owner's outbound support (no unit theft) and re-sums their points", async () => {
    const conqueror = await makeNobleLord();
    await prisma.player.update({ where: { id: conqueror.playerId }, data: { coinsMinted: 5 } });
    await giveUnits(conqueror.village.id, "NOBLE", 1);
    await giveUnits(conqueror.village.id, "AXE", 2000);

    const victim = await makePlayer();
    const ally = await makePlayer();
    await prisma.player.update({
      where: { id: victim.playerId },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    // second village so the capture doesn't trigger rimming; distinct points
    // so the loser-recompute is observable
    let second;
    for (let attempt = 0; ; attempt++) {
      try {
        second = await prisma.village.create({
          data: {
            worldId,
            playerId: victim.playerId,
            name: "Second",
            points: 40,
            x: Math.floor(Math.random() * 400) + 50,
            y: Math.floor(Math.random() * 400) + 50,
          },
        });
        break;
      } catch (err) {
        if ((err as { code?: string }).code === "P2002" && attempt < 10) continue;
        throw err;
      }
    }
    // victim support stationed in the ally's village + one still in flight
    await prisma.villageUnit.create({
      data: {
        villageId: ally.village.id,
        unitType: "SPEAR",
        count: 50,
        supportFromVillageId: victim.village.id,
      },
    });
    await giveUnits(victim.village.id, "SPEAR", 30);
    const inFlight = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: victim.playerId,
        originVillageId: victim.village.id,
        targetVillageId: ally.village.id,
        kind: "SUPPORT",
        units: { SPEAR: 30 },
      }),
    );

    await prisma.village.update({
      where: { id: victim.village.id },
      data: { loyalty: 10, loyaltyUpdatedAt: new Date() },
    });
    await prisma.villageUnit.deleteMany({
      where: { villageId: victim.village.id, supportFromVillageId: null },
    });
    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: conqueror.playerId,
        originVillageId: conqueror.village.id,
        targetVillageId: victim.village.id,
        kind: "ATTACK",
        units: { AXE: 1000, NOBLE: 1 },
      }),
    );
    await forceArrive(sent.command.id);

    const flipped = await prisma.village.findUniqueOrThrow({ where: { id: victim.village.id } });
    expect(flipped.playerId).toBe(conqueror.playerId);
    // stationed support died with the regime change — the conqueror must not
    // inherit recallable stacks in other players' villages
    expect(
      await prisma.villageUnit.count({ where: { supportFromVillageId: victim.village.id } }),
    ).toBe(0);
    // the in-flight support was cancelled, not delivered under new ownership
    const cancelled = await prisma.command.findUniqueOrThrow({
      where: { id: inFlight.command.id },
    });
    expect(cancelled.status).toBe("CANCELLED");
    // the loser's total no longer contains the lost village
    const loser = await prisma.player.findUniqueOrThrow({ where: { id: victim.playerId } });
    expect(loser.points).toBe(second.points);
  }, 90_000);

  it("row 7: account deletion turns villages barbarian", async () => {
    const p = await makePlayer();
    const res = await app.inject({ method: "DELETE", url: "/account", headers: p.auth });
    expect(res.statusCode).toBe(200);
    const villages = await prisma.village.findMany({ where: { id: p.village.id } });
    expect(villages[0].playerId).toBeNull();
  });

  it("rimming: losing your last village respawns you at the world edge with protection", async () => {
    const conqueror = await makeNobleLord();
    await prisma.player.update({ where: { id: conqueror.playerId }, data: { coinsMinted: 5 } });
    await giveUnits(conqueror.village.id, "NOBLE", 1);
    await giveUnits(conqueror.village.id, "AXE", 3000);

    const victim = await makePlayer();
    await prisma.player.update({
      where: { id: victim.playerId },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    await prisma.village.update({
      where: { id: victim.village.id },
      data: { loyalty: 5, loyaltyUpdatedAt: new Date() },
    });

    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: conqueror.playerId,
        originVillageId: conqueror.village.id,
        targetVillageId: victim.village.id,
        kind: "ATTACK",
        units: { AXE: 3000, NOBLE: 1 },
      }),
    );
    await forceArrive(sent.command.id);

    const flipped = await prisma.village.findUniqueOrThrow({ where: { id: victim.village.id } });
    expect(flipped.playerId).toBe(conqueror.playerId);

    const rimmed = await prisma.player.findUniqueOrThrow({
      where: { id: victim.playerId },
      include: { villages: true },
    });
    expect(rimmed.rimmedCount).toBe(1);
    expect(rimmed.villages).toHaveLength(1); // fresh starter village
    expect(rimmed.villages[0].id).not.toBe(victim.village.id);
    expect(rimmed.protectionUntil.getTime()).toBeGreaterThan(Date.now());
    // respawn is on the rim, far from center
    const world = await prisma.world.findUniqueOrThrow({ where: { id: worldId } });
    const c = world.size / 2;
    const d = Math.hypot(rimmed.villages[0].x - c, rimmed.villages[0].y - c);
    expect(d).toBeGreaterThan(world.size / 2 - 30);
  });
});

suite("alliances (Doc 02)", () => {
  it("create → invite → accept → chat → war room → leave", async () => {
    const leader = await makePlayer();
    const member = await makePlayer();

    const created = await app.inject({
      method: "POST", url: "/alliances", headers: leader.auth,
      payload: { tag: `T${uniq().slice(0, 3)}`.toUpperCase().slice(0, 5), name: `Tribe ${uniq()}` },
    });
    expect(created.statusCode).toBe(201);
    const allianceId = created.json().alliance.id as string;

    const memberName = (await prisma.player.findUniqueOrThrow({ where: { id: member.playerId } })).name;
    const invited = await app.inject({
      method: "POST", url: `/alliances/${allianceId}/invites`, headers: leader.auth,
      payload: { playerName: memberName },
    });
    expect(invited.statusCode).toBe(201);

    const invites = await app.inject({ method: "GET", url: "/invites", headers: member.auth });
    const inviteId = invites.json().invites[0].id as string;
    const accepted = await app.inject({
      method: "POST", url: `/invites/${inviteId}/accept`, headers: member.auth,
    });
    expect(accepted.statusCode).toBe(200);

    const msg = await app.inject({
      method: "POST", url: `/alliances/${allianceId}/messages`, headers: member.auth,
      payload: { body: "dodge incoming, stack my village!" },
    });
    expect(msg.statusCode).toBe(201);

    const warRoom = await app.inject({
      method: "GET", url: `/alliances/${allianceId}/war-room`, headers: member.auth,
    });
    expect(warRoom.statusCode).toBe(200);

    // member leaves → 24h rejoin cooldown
    const left = await app.inject({
      method: "POST", url: `/alliances/${allianceId}/leave`, headers: member.auth,
    });
    expect(left.statusCode).toBe(200);
    const cooled = await prisma.player.findUniqueOrThrow({ where: { id: member.playerId } });
    expect(cooled.allianceJoinCooldownUntil!.getTime()).toBeGreaterThan(Date.now());
    const rejoin = await app.inject({
      method: "POST", url: `/alliances/${allianceId}/applications`, headers: member.auth,
    });
    expect(rejoin.statusCode).toBe(409); // cooldown blocks spy-hopping
  });

  it("support arrives, stacks with owner attribution, and can be recalled", async () => {
    const a = await makePlayer();
    const b = await makePlayer();
    await giveUnits(a.village.id, "SPEAR", 100);
    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: a.playerId,
        originVillageId: a.village.id,
        targetVillageId: b.village.id,
        kind: "SUPPORT",
        units: { SPEAR: 100 },
      }),
    );
    await forceArrive(sent.command.id);
    const stack = await prisma.villageUnit.findFirst({
      where: { villageId: b.village.id, unitType: "SPEAR", supportFromVillageId: a.village.id },
    });
    expect(stack?.count).toBe(100);

    const recall = await app.inject({
      method: "POST", url: "/commands/recall-support", headers: a.auth,
      payload: { villageId: b.village.id, originVillageId: a.village.id },
    });
    expect(recall.statusCode).toBe(200);
    const gone = await prisma.villageUnit.findFirst({
      where: { villageId: b.village.id, supportFromVillageId: a.village.id },
    });
    expect(gone).toBeNull();
  });
});

suite("village views (population accounting parity)", () => {
  it("list and single views agree on popUsed/capacity/popCap and match usedPopulation; foreign support is not billed to the host", async () => {
    const p = await makePlayer();
    const ally = await makePlayer();
    const home = p.village.id;
    await setResources(home, 9000, 9000, 9000);
    await setBuilding(home, "BARRACKS", 1);

    // deterministic garrison: wipe anything attached to the home village first
    await prisma.villageUnit.deleteMany({
      where: { OR: [{ villageId: home }, { supportFromVillageId: home }] },
    });
    await giveUnits(home, "AXE", 50);
    // own support stationed in the ally's village — billed to home
    await prisma.villageUnit.create({
      data: { villageId: ally.village.id, unitType: "SPEAR", count: 40, supportFromVillageId: home },
    });
    // the ally's support stationed HERE — must NOT be billed to the host
    await prisma.villageUnit.create({
      data: { villageId: home, unitType: "SPEAR", count: 30, supportFromVillageId: ally.village.id },
    });
    // a marching command (20 of the 50 axes) + a queued train item
    const barb = await prisma.village.findFirstOrThrow({ where: { worldId, playerId: null } });
    await gameTx((tx) =>
      sendCommand(tx, {
        playerId: p.playerId,
        originVillageId: home,
        targetVillageId: barb.id,
        kind: "ATTACK",
        units: { AXE: 20 },
      }),
    );
    await gameTx((tx) => queueTrain(home, "SPEAR", 5, tx));

    const list = await app.inject({ method: "GET", url: "/villages", headers: p.auth });
    expect(list.statusCode).toBe(200);
    const fromList = (list.json().villages as Array<{
      id: string; popUsed: number; capacity: number; popCap: number;
    }>).find((v) => v.id === home);
    expect(fromList).toBeTruthy();

    const single = await app.inject({ method: "GET", url: `/villages/${home}`, headers: p.auth });
    expect(single.statusCode).toBe(200);
    const fromSingle = single.json() as { popUsed: number; capacity: number; popCap: number };

    // both endpoints must tell the same story
    expect(fromList!.popUsed).toBe(fromSingle.popUsed);
    expect(fromList!.capacity).toBe(fromSingle.capacity);
    expect(fromList!.popCap).toBe(fromSingle.popCap);

    // ...and the view math must match the service the farm cap enforces with
    const used = await usedPopulation(home, prisma);
    expect(fromSingle.popUsed).toBe(used);
    // 30 AXE home + 20 AXE marching + 40 SPEAR supporting elsewhere + 5 SPEAR
    // in training; the ally's 30 hosted SPEAR are excluded
    expect(used).toBe(totalPop({ AXE: 50, SPEAR: 45 }));

    // someone else's village view is forbidden
    const forbidden = await app.inject({
      method: "GET",
      url: `/villages/${ally.village.id}`,
      headers: p.auth,
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json().code).toBe("FORBIDDEN");
  }, 90_000);
});
