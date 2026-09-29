import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_CONFIG, buildCostFor, buildTimeSecFor, productionPerHour, resolveBattle, trainTimeSec, travelTimeMs, UNITS, type BotConfig } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { createVillage } from "../src/services/worldgen";
import { peekVillage, settleResources } from "../src/services/economy";
import { queueBuild, cancelBuild } from "../src/services/construction";
import { queueTrain, addUnits } from "../src/services/training";
import { sendCommand, createCommand, recallSupport, expelAllSupport } from "../src/services/commands";
import { handleBuildComplete, handleCommandArrive, handleCommandReturn, handleTrainComplete } from "../src/workers/handlers";
import { storedRules } from "../src/services/rules";
import { jsonValue } from "../src/bots/config";

const epoch = new Date("2030-01-01T00:00:00Z");
let worldId: string;
let coordinate: number;
function config(rate: number, extra: Partial<BotConfig["mechanics"]> = {}): BotConfig {
  return { ...DEFAULT_BOT_CONFIG, mode: "custom", mechanics: {
    ...DEFAULT_BOT_CONFIG.mechanics, production: rate, construction: rate, recruitment: rate, ...extra,
  } };
}
async function fixture(rate = 1, kind = "COMPUTER", extra: Partial<BotConfig["mechanics"]> = {}) {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@rules.test`, passwordHash: "disabled", accountKind: kind } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0), coinsMinted: 5 } });
  const village = await gameTx(tx => createVillage(tx, { playerId: player.id, worldId, x: coordinate++, y: 1, name: "Rules" }));
  for (const type of ["TIMBER", "CLAY", "IRON", "HQ", "BARRACKS", "FARM", "WAREHOUSE", "ACADEMY"])
    await prisma.building.upsert({ where: { villageId_type: { villageId: village.id, type } },
      create: { villageId: village.id, type, level: type === "WAREHOUSE" ? 30 : type === "FARM" ? 20 : 5 },
      update: { level: type === "WAREHOUSE" ? 30 : type === "FARM" ? 20 : 5 } });
  await prisma.village.update({ where: { id: village.id }, data: { wood: 100000, clay: 100000, iron: 100000, resourcesUpdatedAt: epoch, loyaltyUpdatedAt: epoch } });
  const bot = await prisma.botController.create({ data: { playerId: player.id, worldId, status: "ACTIVE", seed: "rules",
    effectiveConfig: jsonValue(config(rate, extra)) } });
  return { user, player, village, bot };
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
  worldId = (await prisma.world.create({ data: { name: `rules-${randomUUID()}`, speed: 2 } })).id;
  coordinate = 1;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => { await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("committed mechanical rules on isolated infrastructure", () => {
  it.each([1, 2, 10])("composes development rate %sx with world speed and leaves baseline travel and combat unchanged", async rate => {
    const f = await fixture(rate);
    const target = await fixture(1, "HUMAN");
    const built = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    expect(built.item.completesAt.getTime() - built.item.startsAt.getTime()).toBe(buildTimeSecFor("TIMBER", 6, 5, 2 * rate) * 1000);
    const trained = await gameTx(tx => queueTrain(f.village.id, "SPEAR", 2, tx, f.player.id));
    expect(trained.item.completesAt.getTime() - trained.item.startsAt.getTime()).toBe(trainTimeSec(UNITS.SPEAR.baseTrainSec, 2, 5, 2 * rate) * 1000);
    await gameTx(tx => addUnits(f.village.id, "SPEAR", 20, null, tx));
    const command = await gameTx(tx => sendCommand(tx, { playerId: f.player.id, originVillageId: f.village.id,
      targetVillageId: target.village.id, kind: "SUPPORT", units: { SPEAR: 10 } }));
    expect(command.command.arrivesAt.getTime() - command.command.departedAt.getTime()).toBe(travelTimeMs(f.village, target.village, 18, 2));
    expect(storedRules(command.command.ruleSnapshot)).toMatchObject({ armyMovement: 1, combatAttack: 1, combatDefense: 1 });
    await prisma.village.update({ where: { id: f.village.id }, data: { wood: 0, clay: 0, iron: 0 } });
    vi.setSystemTime(new Date(epoch.getTime() + 3_600_000));
    const view = await peekVillage(f.village.id, prisma);
    const oldLevelHours = Math.min(1, (built.item.completesAt.getTime() - epoch.getTime()) / 3_600_000);
    expect(view.wood).toBeCloseTo((productionPerHour(5, 2) * oldLevelHours + productionPerHour(6, 2) * (1 - oldLevelHours)) * rate, 8);
  });

  it("ignores an attached boost profile for human identities", async () => {
    const f = await fixture(10, "HUMAN", { buildCost: 0.25, farmCapacity: 4, buildQueueSlots: 8 });
    const result = await peekVillage(f.village.id, prisma);
    expect(result.rules).toEqual(DEFAULT_BOT_CONFIG.mechanics);
    const build = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    expect(build.cost).toEqual(buildCostFor("TIMBER", 6));
    expect(build.item.completesAt.getTime() - build.item.startsAt.getTime()).toBe(buildTimeSecFor("TIMBER", 6, 5, 2) * 1000);
  });

  it("settles an old production rate at the change boundary and retains committed build timing and paid costs", async () => {
    const f = await fixture(2, "COMPUTER", { buildCost: 0.5, buildQueueSlots: 8 });
    const first = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    const second = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    const other = await gameTx(tx => queueBuild(f.village.id, "CLAY", { playerId: f.player.id, premiumUntil: null }, tx));
    const originalOtherDuration = other.item.completesAt.getTime() - other.item.startsAt.getTime();
    // Both rate-change observations precede completion, so cancellation below
    // exercises a pending upgrade rather than retroactively undoing production.
    const intervalMs = Math.floor((first.item.completesAt.getTime() - epoch.getTime()) / 3);
    await prisma.village.update({ where: { id: f.village.id }, data: { wood: 0, clay: 0, iron: 0 } });
    vi.setSystemTime(new Date(epoch.getTime() + intervalMs));
    await gameTx(async tx => {
      await settleResources(f.village.id, tx);
      await tx.botController.update({ where: { id: f.bot.id }, data: { effectiveConfig: jsonValue(config(10, { buildCost: 4, buildQueueSlots: 8 })) } });
    });
    vi.setSystemTime(new Date(epoch.getTime() + intervalMs * 2));
    expect((await peekVillage(f.village.id, prisma)).wood).toBeCloseTo(productionPerHour(5, 2) * 12 * intervalMs / 3_600_000, 8);
    await prisma.building.update({ where: { villageId_type: { villageId: f.village.id, type: "HQ" } }, data: { level: 25 } });
    await prisma.world.update({ where: { id: worldId }, data: { speed: 4 } });
    await gameTx(tx => cancelBuild(first.item.id, f.player.id, tx));
    const remaining = await prisma.buildQueueItem.findUniqueOrThrow({ where: { id: second.item.id } });
    const unchanged = await prisma.buildQueueItem.findUniqueOrThrow({ where: { id: other.item.id } });
    expect(remaining.targetLevel).toBe(6);
    expect(remaining.completesAt.getTime() - remaining.startsAt.getTime()).toBe(buildTimeSecFor("TIMBER", 6, 5, 4) * 1000);
    expect(remaining.paidCost).toEqual(first.cost);
    expect(unchanged.completesAt.getTime() - unchanged.startsAt.getTime()).toBe(originalOtherDuration);
    expect(unchanged.paidCost).toEqual(other.cost);
  });

  it("completes overdue build predecessors in order without downgrading or awarding early training", async () => {
    const f = await fixture(2);
    const first = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    const second = await gameTx(tx => queueBuild(f.village.id, "TIMBER", { playerId: f.player.id, premiumUntil: null }, tx));
    await handleBuildComplete(first.item.id);
    expect((await prisma.building.findUniqueOrThrow({ where: { villageId_type: { villageId: f.village.id, type: "TIMBER" } } })).level).toBe(5);
    vi.setSystemTime(second.item.completesAt);
    await Promise.all([handleBuildComplete(second.item.id), handleBuildComplete(first.item.id)]);
    expect((await prisma.building.findUniqueOrThrow({ where: { villageId_type: { villageId: f.village.id, type: "TIMBER" } } })).level).toBe(7);
    expect(await prisma.buildQueueItem.count({ where: { villageId: f.village.id } })).toBe(0);
    const train = await gameTx(tx => queueTrain(f.village.id, "SPEAR", 2, tx, f.player.id));
    vi.setSystemTime(new Date(train.item.completesAt.getTime() - 1));
    await handleTrainComplete(train.item.id);
    expect(await prisma.villageUnit.count({ where: { villageId: f.village.id } })).toBe(0);
    vi.setSystemTime(train.item.completesAt);
    await Promise.all([handleTrainComplete(train.item.id), handleTrainComplete(train.item.id)]);
    expect((await prisma.villageUnit.aggregate({ where: { villageId: f.village.id }, _sum: { count: true } }))._sum.count).toBe(2);
  });

  it("preserves mixed support cohorts through battle and recalls with exact conservation", async () => {
    const owner = await fixture(1, "COMPUTER", { combatDefense: 2, armyMovement: 2 });
    const host = await fixture(1, "HUMAN");
    const enemy = await fixture(1, "HUMAN");
    await gameTx(tx => addUnits(host.village.id, "SPEAR", 100, owner.village.id, tx, { ownerPlayerId: owner.player.id, rules: config(1, { combatDefense: 2, armyMovement: 2 }).mechanics }));
    await gameTx(tx => addUnits(host.village.id, "SPEAR", 100, owner.village.id, tx, { ownerPlayerId: owner.player.id, rules: config(1).mechanics }));
    expect(await prisma.villageUnit.count({ where: { villageId: host.village.id } })).toBe(2);
    const attack = await gameTx(tx => createCommand(tx, { kind: "ATTACK", originVillageId: enemy.village.id,
      targetVillageId: host.village.id, ownerPlayerId: enemy.player.id, units: { AXE: 50 }, travelMs: 1000 }));
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    vi.setSystemTime(attack.command.arrivesAt);
    await handleCommandArrive(attack.command.id);
    const expected = resolveBattle({ AXE: 50 }, { SPEAR: 200 }, 0, 0, { defenderStacks: [
      { units: { SPEAR: 100 }, defense: 2 }, { units: { SPEAR: 100 }, defense: 1 },
    ] });
    const survivors = await prisma.villageUnit.aggregate({ where: { villageId: host.village.id }, _sum: { count: true } });
    expect(survivors._sum.count).toBe(expected.defenderSurvivors.SPEAR);
    const recalled = await gameTx(tx => recallSupport(tx, { playerId: owner.player.id, hostVillageId: host.village.id, originVillageId: owner.village.id }));
    expect(recalled.commands).toHaveLength(2);
    expect(new Set(recalled.commands.map(c => storedRules(c.command.ruleSnapshot)?.armyMovement))).toEqual(new Set([1, 2]));
    expect(await prisma.villageUnit.count({ where: { villageId: host.village.id } })).toBe(0);
    const returning = await prisma.commandUnit.aggregate({ where: { commandId: { in: recalled.commands.map(c => c.command.id) } }, _sum: { count: true } });
    expect(returning._sum.count).toBe(survivors._sum.count);
  });

  it("never attributes lost-origin support or returns to the new owner", async () => {
    const old = await fixture(1);
    const host = await fixture(1, "HUMAN");
    const conqueror = await fixture(1, "HUMAN");
    await gameTx(tx => addUnits(host.village.id, "SPEAR", 20, old.village.id, tx, { ownerPlayerId: old.player.id, rules: config(1).mechanics }));
    await prisma.village.update({ where: { id: old.village.id }, data: { playerId: conqueror.player.id } });
    await expect(gameTx(tx => recallSupport(tx, { playerId: conqueror.player.id, hostVillageId: host.village.id, originVillageId: old.village.id }))).rejects.toMatchObject({ code: "NOT_FOUND" });
    const expelled = await gameTx(tx => expelAllSupport(tx, host.village.id));
    expect(expelled[0].command.ownerPlayerId).toBe(old.player.id);
    await handleCommandReturn(expelled[0].command.id);
    expect((await prisma.command.findUniqueOrThrow({ where: { id: expelled[0].command.id } })).status).toBe("MARCHING");
    vi.setSystemTime(expelled[0].command.arrivesAt);
    await handleCommandReturn(expelled[0].command.id);
    expect(await prisma.villageUnit.count({ where: { villageId: old.village.id } })).toBe(0);
  });

  it("keeps a captured boosted queue finite and constrains future human admission", async () => {
    const old = await fixture(10, "COMPUTER", { buildQueueSlots: 8 });
    const attacker = await fixture(1, "HUMAN");
    for (let i = 0; i < 4; i++) await gameTx(tx => queueBuild(old.village.id, "TIMBER", { playerId: old.player.id, premiumUntil: null }, tx));
    const queued = await prisma.buildQueueItem.findMany({ where: { villageId: old.village.id }, orderBy: { completesAt: "asc" } });
    await prisma.village.update({ where: { id: old.village.id }, data: { loyalty: 1, loyaltyUpdatedAt: epoch } });
    const attack = await gameTx(tx => createCommand(tx, { kind: "ATTACK", originVillageId: attacker.village.id, targetVillageId: old.village.id,
      ownerPlayerId: attacker.player.id, units: { AXE: 1000, NOBLE: 1 }, travelMs: 1000 }));
    vi.setSystemTime(attack.command.arrivesAt);
    await handleCommandArrive(attack.command.id);
    expect((await prisma.village.findUniqueOrThrow({ where: { id: old.village.id } })).playerId).toBe(attacker.player.id);
    expect((await prisma.player.findUniqueOrThrow({ where: { id: old.player.id } })).points).toBe(0);
    expect(await prisma.buildQueueItem.count({ where: { villageId: old.village.id } })).toBe(4);
    await expect(gameTx(tx => queueBuild(old.village.id, "CLAY", { playerId: attacker.player.id, premiumUntil: null }, tx))).rejects.toMatchObject({ code: "QUEUE_FULL" });
    vi.setSystemTime(queued.at(-1)!.completesAt);
    await handleBuildComplete(queued.at(-1)!.id);
    expect(await prisma.buildQueueItem.count({ where: { villageId: old.village.id } })).toBe(0);
    expect((await peekVillage(old.village.id, prisma)).rules.production).toBe(1);
    const next = await gameTx(tx => queueBuild(old.village.id, "CLAY", { playerId: attacker.player.id, premiumUntil: null }, tx));
    expect(next.item.completesAt.getTime() - next.item.startsAt.getTime()).toBe(buildTimeSecFor("CLAY", 6, 5, 2) * 1000);
  });
});
