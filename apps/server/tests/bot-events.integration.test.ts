import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_CONFIG, type EventType } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { createVillage } from "../src/services/worldgen";
import { createEvent, ensureUpcomingEvents, eventStandings, handleEventEnd, handleEventStart, recordEventProgress } from "../src/services/events";
import { createCommand } from "../src/services/commands";
import { queueBuild, recomputePoints } from "../src/services/construction";
import { handleBuildComplete, handleCommandArrive } from "../src/workers/handlers";
import { enqueueOutbox, processBotOutbox } from "../src/services/outbox";
import { onTutorialEvent } from "../src/services/tutorial";
import { jsonValue } from "../src/bots/config";

const epoch = new Date("2030-01-01T00:00:00Z");
let worldId: string;
let coordinate = 1;
async function player(accountKind = "HUMAN", events = false) {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@events.test`, passwordHash: "disabled", accountKind } });
  const p = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
  const village = await gameTx(tx => createVillage(tx, { worldId, playerId: p.id, name: "Event village", x: coordinate++, y: 1 }));
  await prisma.village.update({ where: { id: village.id }, data: { wood: 100, clay: 100, iron: 100, resourcesUpdatedAt: epoch } });
  await prisma.building.update({ where: { villageId_type: { villageId: village.id, type: "WAREHOUSE" } }, data: { level: 20 } });
  await gameTx(tx => recomputePoints(village.id, tx));
  const bot = await prisma.botController.create({ data: { playerId: p.id, worldId, seed: "events", status: "ACTIVE",
    effectiveConfig: jsonValue({ ...DEFAULT_BOT_CONFIG, engagement: { ...DEFAULT_BOT_CONFIG.engagement, events } }) } });
  return { player: await prisma.player.findUniqueOrThrow({ where: { id: p.id } }), village, bot };
}
async function event(type: EventType = "LOOT_RACE", startsInMinutes = 0) {
  return createEvent({ worldId, type, startsInMinutes, durationHours: 1, prizeWood: 1000, prizeClay: 0, prizeIron: 0 });
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
  worldId = (await prisma.world.create({ data: { name: `events-${randomUUID()}` } })).id;
  coordinate = 1;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => { await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("computer event participation and ordinary rewards", () => {
  it("excludes default computers from progress, standings and payouts without changing human shares", async () => {
    const human = await player();
    const computer = await player("COMPUTER");
    const e = await event();
    await handleEventStart(e.id);
    await gameTx(async tx => {
      await recordEventProgress(worldId, human.player.id, "LOOT", 20, tx);
      await recordEventProgress(worldId, computer.player.id, "LOOT", 500, tx);
    });
    expect(await prisma.eventScore.count({ where: { eventId: e.id, playerId: computer.player.id } })).toBe(0);
    // Even a historical score from an earlier permission must not steal a prize.
    await prisma.eventScore.create({ data: { eventId: e.id, playerId: computer.player.id, score: 999 } });
    expect((await eventStandings(e.id)).map(s => s.playerId)).toEqual([human.player.id]);
    vi.setSystemTime(e.endsAt);
    const outcomes = await Promise.all([handleEventEnd(e.id), handleEventEnd(e.id)]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    const home = await prisma.village.findUniqueOrThrow({ where: { id: human.village.id } });
    expect(home.wood).toBeCloseTo(100 + 30 + 500, 5);
    expect(await prisma.playerBadge.count({ where: { playerId: human.player.id } })).toBe(1);
    expect(await prisma.report.count({ where: { playerId: human.player.id, type: "SYSTEM" } })).toBe(1);
    expect(await prisma.botOutbox.count({ where: { kind: "REPORT_NOTIFICATION", payload: { path: ["playerId"], equals: human.player.id } } })).toBe(1);
    expect(await prisma.playerBadge.count({ where: { playerId: computer.player.id } })).toBe(0);
    expect(await prisma.report.count({ where: { playerId: computer.player.id } })).toBe(0);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])("requires both world=%s and individual=%s permissions", async (worldAllowed, individualAllowed) => {
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { policy: { allowEvents: worldAllowed } } } });
    const computer = await player("COMPUTER", individualAllowed);
    const loot = await event();
    const sprint = await event("POINTS_SPRINT");
    await handleEventStart(loot.id);
    await handleEventStart(sprint.id);
    await gameTx(tx => recordEventProgress(worldId, computer.player.id, "LOOT", 20, tx));
    const allowed = worldAllowed && individualAllowed;
    expect(await prisma.eventScore.count({ where: { playerId: computer.player.id } })).toBe(allowed ? 2 : 0);
    expect(await eventStandings(loot.id)).toHaveLength(allowed ? 1 : 0);
    expect(await eventStandings(sprint.id)).toHaveLength(allowed ? 1 : 0);
    vi.setSystemTime(loot.endsAt);
    await handleEventEnd(loot.id);
    expect(await prisma.playerBadge.count({ where: { playerId: computer.player.id } })).toBe(allowed ? 1 : 0);
  });

  it("keeps event creation durable and rejects early event delivery", async () => {
    const human = await player();
    const e = await event("POINTS_SPRINT", 10);
    expect(await prisma.botOutbox.count({ where: { kind: "SCHEDULE_JOB", payload: { path: ["entityId"], equals: e.id } } })).toBe(2);
    expect(await handleEventStart(e.id)).toBeNull();
    expect(await handleEventEnd(e.id)).toBeNull();
    expect(await prisma.eventScore.count({ where: { eventId: e.id } })).toBe(0);
    vi.setSystemTime(e.startsAt);
    await handleEventStart(e.id);
    expect(await handleEventEnd(e.id)).toBeNull();
    expect((await prisma.eventScore.findFirstOrThrow({ where: { eventId: e.id } })).baseline).toBe(human.player.points);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: e.id } })).status).toBe("ACTIVE");
  });

  it("resolves overdue battle progress before an end job delivered first", async () => {
    const human = await player();
    const barb = await gameTx(tx => createVillage(tx, { worldId, playerId: null, name: "Barbarian", x: coordinate++, y: 1 }));
    const e = await event("BARB_HUNT");
    const attack = await gameTx(tx => createCommand(tx, { kind: "ATTACK", originVillageId: human.village.id, targetVillageId: barb.id,
      ownerPlayerId: human.player.id, units: { AXE: 500 }, travelMs: 1000 }));
    vi.setSystemTime(new Date(e.endsAt.getTime() + 1000));
    await handleEventEnd(e.id);
    expect((await prisma.command.findUniqueOrThrow({ where: { id: attack.command.id } })).status).toBe("RESOLVED");
    expect((await eventStandings(e.id))[0]).toMatchObject({ playerId: human.player.id, score: 1 });
    expect(await prisma.playerBadge.count({ where: { playerId: human.player.id } })).toBe(1);
    await handleCommandArrive(attack.command.id);
    expect((await eventStandings(e.id))[0].score).toBe(1);
  });

  it("snapshots a delayed start before a build and freezes the end score", async () => {
    const human = await player();
    await prisma.village.update({ where: { id: human.village.id }, data: { wood: 1000, clay: 1000, iron: 1000 } });
    const e = await event("POINTS_SPRINT");
    const build = await gameTx(tx => queueBuild(human.village.id, "TIMBER", { playerId: human.player.id, premiumUntil: null }, tx));
    vi.setSystemTime(new Date(e.endsAt.getTime() + 1000));
    // This worker must notice the earlier scheduled event on the same world.
    await handleBuildComplete(build.item.id);
    await handleEventEnd(e.id);
    const score = await prisma.eventScore.findFirstOrThrow({ where: { eventId: e.id, playerId: human.player.id } });
    expect(score.baseline).toBe(human.player.points);
    expect(score.score).toBeGreaterThan(0);
    const frozen = await eventStandings(e.id);
    await prisma.player.update({ where: { id: human.player.id }, data: { points: { increment: 5000 } } });
    expect(await eventStandings(e.id)).toEqual(frozen);
  });

  it("advances tutorial rewards once for either account identity without computer extras", async () => {
    for (const kind of ["HUMAN", "COMPUTER"]) {
      const f = await player(kind);
      const award = () => gameTx(tx => onTutorialEvent(f.player.id, f.village.id, { kind: "build", buildingType: "TIMBER" }, tx));
      expect((await Promise.all([award(), award()])).filter(Boolean)).toHaveLength(1);
      expect((await prisma.village.findUniqueOrThrow({ where: { id: f.village.id } })).clay).toBe(300);
      await gameTx(tx => onTutorialEvent(f.player.id, f.village.id, { kind: "build", buildingType: "WAREHOUSE" }, tx));
      const train = () => gameTx(tx => onTutorialEvent(f.player.id, f.village.id, { kind: "train", unitType: "SPEAR", count: 5 }, tx));
      expect((await Promise.all([train(), train()])).filter(Boolean)).toHaveLength(1);
      expect((await prisma.villageUnit.aggregate({ where: { villageId: f.village.id, unitType: "SPEAR" }, _sum: { count: true } }))._sum.count).toBe(5);
    }
  });

  it("ignores a stale defeat effect after the computer has regained a village", async () => {
    const f = await player("COMPUTER");
    const row = await gameTx(tx => enqueueOutbox(tx, "BOT_DEFEATED", { playerId: f.player.id }));
    // Database default timestamps are wall time, while game time is fixed.
    await prisma.botOutbox.update({ where: { id: row.id }, data: { availableAt: epoch } });
    await processBotOutbox(1, [row.id]);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).status).toBe("ACTIVE");
    await prisma.village.update({ where: { id: f.village.id }, data: { playerId: null } });
    const lost = await gameTx(tx => enqueueOutbox(tx, "BOT_DEFEATED", { playerId: f.player.id }));
    await prisma.botOutbox.update({ where: { id: lost.id }, data: { availableAt: epoch } });
    await processBotOutbox(1, [lost.id]);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).status).toBe("DEFEATED");
  });

  it.each([["COMPUTER", "stop", false], ["COMPUTER", "respawn", true], ["HUMAN", "stop", true]])(
    "uses account identity and defeat policy for last-village loss: %s/%s", async (kind, policy, respawns) => {
      await prisma.world.update({ where: { id: worldId }, data: { botSettings: { defeatPolicy: policy } } });
      const defender = await player(kind as string);
      const attacker = await player();
      await prisma.village.update({ where: { id: defender.village.id }, data: { loyalty: 1, loyaltyUpdatedAt: epoch } });
      const attack = await gameTx(tx => createCommand(tx, { kind: "ATTACK", originVillageId: attacker.village.id,
        targetVillageId: defender.village.id, ownerPlayerId: attacker.player.id, units: { AXE: 500, NOBLE: 1 }, travelMs: 1000 }));
      vi.setSystemTime(attack.command.arrivesAt);
      await handleCommandArrive(attack.command.id);
      expect((await prisma.village.findUniqueOrThrow({ where: { id: defender.village.id } })).playerId).toBe(attacker.player.id);
      const homes = await prisma.village.findMany({ where: { playerId: defender.player.id } });
      expect(homes).toHaveLength(respawns ? 1 : 0);
      const defeated = await prisma.botOutbox.findMany({ where: { kind: "BOT_DEFEATED", payload: { path: ["playerId"], equals: defender.player.id } } });
      expect(defeated).toHaveLength(respawns ? 0 : 1);
      if (respawns) {
        const restored = await prisma.player.findUniqueOrThrow({ where: { id: defender.player.id } });
        expect(restored.rimmedCount).toBe(1);
        expect(restored.protectionUntil.getTime() - attack.command.arrivesAt.getTime()).toBe(24 * 3_600_000);
      } else {
        await processBotOutbox(1, defeated.map(row => row.id));
        expect((await prisma.botController.findUniqueOrThrow({ where: { id: defender.bot.id } })).status).toBe("DEFEATED");
      }
    });

  it("maintains one cadence event with its two durable jobs", async () => {
    await Promise.all([ensureUpcomingEvents(), ensureUpcomingEvents()]);
    const events = await prisma.event.findMany({ where: { worldId } });
    expect(events).toHaveLength(1);
    await ensureUpcomingEvents();
    expect(await prisma.event.count({ where: { worldId } })).toBe(1);
    expect(await prisma.botOutbox.count({ where: { kind: "SCHEDULE_JOB", payload: { path: ["entityId"], equals: events[0].id } } })).toBe(2);
  });
});
