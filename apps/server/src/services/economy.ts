import {
  farmCapacity,
  LOYALTY_REGEN_PER_HOUR,
  MAX_LOYALTY,
  productionPerHour,
  settleLoyaltyValue,
  settleResourceValue,
  totalPop,
  warehouseCapacity,
  type BuildingType,
  type Resources,
  type UnitCounts,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { hoursBetween, now } from "../lib/time";
import { rulesForPlayer, type MechanicalRules } from "./rules";

export class GameError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface SettledVillage {
  id: string;
  worldId: string;
  playerId: string | null;
  name: string;
  x: number;
  y: number;
  points: number;
  loyalty: number;
  wood: number;
  clay: number;
  iron: number;
  resourcesUpdatedAt: Date;
  resourceCapacity?: number;
  worldSpeed: number;
  buildings: Record<BuildingType, number>;
  rules: MechanicalRules;
}

const buildingLevels = (
  rows: Array<{ type: string; level: number }>,
): Record<BuildingType, number> => {
  const levels = {
    HQ: 0, TIMBER: 0, CLAY: 0, IRON: 0, FARM: 0,
    WAREHOUSE: 0, BARRACKS: 0, WALL: 0, ACADEMY: 0, MARKET: 0,
  } as Record<BuildingType, number>;
  for (const row of rows) levels[row.type as BuildingType] = row.level;
  return levels;
};

interface VillageRow {
  id: string; worldId: string; playerId: string | null; name: string;
  x: number; y: number; points: number; loyalty: number;
  loyaltyUpdatedAt: Date; wood: number; clay: number; iron: number;
  resourcesUpdatedAt: Date;
}

/** Pure settlement math shared by the locked (write) and peek (read) paths. */
function computeSettlement(
  village: VillageRow,
  worldSpeed: number,
  levels: Record<BuildingType, number>,
  rules: MechanicalRules,
  pendingBuilds: Array<{ buildingType: string; targetLevel: number; completesAt: Date }> = [],
) {
  // Late jobs and clock corrections must never rewind a stored resource anchor.
  const eventAt = now();
  const at = new Date(Math.max(eventAt.getTime(), village.resourcesUpdatedAt.getTime()));
  // A read/spend can run before the queue worker. Integrate committed upgrades
  // virtually, leaving buildings/notifications to their ordered timer handlers.
  const effectiveLevels = { ...levels };
  let wood = village.wood, clay = village.clay, iron = village.iron;
  let anchor = village.resourcesUpdatedAt;
  let capacity = 0;
  const settleSegment = (until: Date) => {
    const hours = hoursBetween(anchor, until);
    capacity = Math.floor(warehouseCapacity(effectiveLevels.WAREHOUSE) * rules.warehouseCapacity);
    wood = settleResourceValue(wood, productionPerHour(effectiveLevels.TIMBER, worldSpeed) * rules.production, hours, capacity);
    clay = settleResourceValue(clay, productionPerHour(effectiveLevels.CLAY, worldSpeed) * rules.production, hours, capacity);
    iron = settleResourceValue(iron, productionPerHour(effectiveLevels.IRON, worldSpeed) * rules.production, hours, capacity);
    anchor = until;
  };
  for (const build of pendingBuilds) {
    if (build.completesAt > at) break;
    if (build.completesAt > anchor) settleSegment(build.completesAt);
    const type = build.buildingType as BuildingType;
    effectiveLevels[type] = Math.max(effectiveLevels[type] ?? 0, build.targetLevel);
  }
  settleSegment(at);

  const loyaltyAt = new Date(Math.max(eventAt.getTime(), village.loyaltyUpdatedAt.getTime()));
  const loyaltyHours = hoursBetween(village.loyaltyUpdatedAt, loyaltyAt);
  // Loyalty is an Int (0–100) but regenerates fractionally (+1/hr × speed).
  // Only advance the anchor by the whole points actually credited — resetting
  // it to `now` on every settle would discard sub-hour progress and freeze
  // regen on any village that gets read more than once an hour.
  const regenPerHour = LOYALTY_REGEN_PER_HOUR * worldSpeed;
  let loyalty = village.loyalty;
  let loyaltyAnchor = village.loyaltyUpdatedAt;
  if (village.loyalty >= MAX_LOYALTY || regenPerHour <= 0) {
    loyaltyAnchor = loyaltyAt;
  } else {
    loyalty = Math.floor(settleLoyaltyValue(village.loyalty, loyaltyHours, worldSpeed));
    const gained = loyalty - village.loyalty;
    loyaltyAnchor =
      loyalty >= MAX_LOYALTY
        ? loyaltyAt
        : new Date(village.loyaltyUpdatedAt.getTime() + (gained / regenPerHour) * 3_600_000);
  }
  return { at, wood, clay, iron, loyalty, loyaltyAnchor, capacity };
}

/**
 * THE single settlement helper (Doc 01 §6.2 / §10.1). Must be called inside a
 * transaction. Row-locks the village (SELECT ... FOR UPDATE), lazily settles
 * resources AND loyalty, writes them back, and returns the fresh state.
 * Every read of village resources and every spend goes through here.
 */
export async function settleResources(villageId: string, tx: Tx): Promise<SettledVillage> {
  const locked = await tx.$queryRaw<
    Array<{
      id: string; worldId: string; playerId: string | null; name: string;
      x: number; y: number; points: number; loyalty: number;
      loyaltyUpdatedAt: Date; wood: number; clay: number; iron: number;
      resourcesUpdatedAt: Date;
    }>
  >`SELECT id, "worldId", "playerId", name, x, y, points, loyalty,
           "loyaltyUpdatedAt", wood, clay, iron, "resourcesUpdatedAt"
    FROM "Village" WHERE id = ${villageId} FOR UPDATE`;
  const village = locked[0];
  if (!village) throw new GameError("VILLAGE_NOT_FOUND", "Village not found");

  const [world, buildings, rules, pendingBuilds] = await Promise.all([
    tx.world.findUniqueOrThrow({ where: { id: village.worldId }, select: { speed: true } }),
    tx.building.findMany({ where: { villageId }, select: { type: true, level: true } }),
    rulesForPlayer(village.playerId, tx),
    tx.buildQueueItem.findMany({ where: { villageId, completesAt: { lte: new Date(Math.max(now().getTime(), village.resourcesUpdatedAt.getTime())) } }, orderBy: [{ completesAt: "asc" }, { startsAt: "asc" }, { id: "asc" }] }),
  ]);
  const levels = buildingLevels(buildings);
  const s = computeSettlement(village, world.speed, levels, rules, pendingBuilds);

  await tx.village.update({
    where: { id: villageId },
    data: {
      wood: s.wood, clay: s.clay, iron: s.iron, resourcesUpdatedAt: s.at,
      loyalty: s.loyalty, loyaltyUpdatedAt: s.loyaltyAnchor,
    },
  });

  return {
    id: village.id,
    worldId: village.worldId,
    playerId: village.playerId,
    name: village.name,
    x: village.x,
    y: village.y,
    points: village.points,
    loyalty: s.loyalty,
    wood: s.wood,
    clay: s.clay,
    iron: s.iron,
    resourcesUpdatedAt: s.at,
    resourceCapacity: s.capacity,
    worldSpeed: world.speed,
    buildings: levels,
    rules,
  };
}

/**
 * Read-only settlement for views: same math as settleResources but no row
 * lock and no write. GET endpoints must use this — polling thousands of
 * players through the FOR UPDATE path turns every read into a write
 * transaction that contends with battle resolution (and lets strangers
 * grief-lock a village by spamming its view). The stored anchors are only
 * advanced by real mutations, which always go through settleResources.
 */
export async function peekVillage(villageId: string, db: Tx): Promise<SettledVillage> {
  const village = await db.village.findUnique({
    where: { id: villageId },
    select: {
      id: true, worldId: true, playerId: true, name: true, x: true, y: true,
      points: true, loyalty: true, loyaltyUpdatedAt: true,
      wood: true, clay: true, iron: true, resourcesUpdatedAt: true,
    },
  });
  if (!village) throw new GameError("VILLAGE_NOT_FOUND", "Village not found");
  const [world, buildings, rules, pendingBuilds] = await Promise.all([
    db.world.findUniqueOrThrow({ where: { id: village.worldId }, select: { speed: true } }),
    db.building.findMany({ where: { villageId }, select: { type: true, level: true } }),
    rulesForPlayer(village.playerId, db),
    db.buildQueueItem.findMany({ where: { villageId, completesAt: { lte: new Date(Math.max(now().getTime(), village.resourcesUpdatedAt.getTime())) } }, orderBy: [{ completesAt: "asc" }, { startsAt: "asc" }, { id: "asc" }] }),
  ]);
  const levels = buildingLevels(buildings);
  const s = computeSettlement(village, world.speed, levels, rules, pendingBuilds);
  return {
    id: village.id,
    worldId: village.worldId,
    playerId: village.playerId,
    name: village.name,
    x: village.x,
    y: village.y,
    points: village.points,
    loyalty: s.loyalty,
    wood: s.wood,
    clay: s.clay,
    iron: s.iron,
    resourcesUpdatedAt: s.at,
    resourceCapacity: s.capacity,
    worldSpeed: world.speed,
    buildings: levels,
    rules,
  };
}

/**
 * Settle, verify affordability, then decrement — the only way resources are
 * ever spent (Doc 01 §10.1). Callers must already be inside gameTx.
 */
export async function spendResources(
  villageId: string,
  cost: Resources,
  tx: Tx,
): Promise<SettledVillage> {
  if ([cost.wood, cost.clay, cost.iron].some(value => !Number.isFinite(value) || value < 0)) {
    throw new GameError("BAD_COST", "Resource costs must be finite and nonnegative");
  }
  const village = await settleResources(villageId, tx);
  if (village.wood < cost.wood || village.clay < cost.clay || village.iron < cost.iron) {
    throw new GameError("INSUFFICIENT_RESOURCES", "Not enough resources");
  }
  const wood = village.wood - cost.wood;
  const clay = village.clay - cost.clay;
  const iron = village.iron - cost.iron;
  await tx.village.update({ where: { id: villageId }, data: { wood, clay, iron } });
  return { ...village, wood, clay, iron };
}

/** Deposit resources (loot returns, refunds), capped at warehouse capacity. */
export async function depositResources(
  villageId: string,
  amount: Resources,
  tx: Tx,
): Promise<SettledVillage> {
  if ([amount.wood, amount.clay, amount.iron].some(value => !Number.isFinite(value) || value < 0)) {
    throw new GameError("BAD_AMOUNT", "Deposits must be finite and nonnegative");
  }
  const village = await settleResources(villageId, tx);
  const cap = village.resourceCapacity ?? Math.floor(warehouseCapacity(village.buildings.WAREHOUSE) * village.rules.warehouseCapacity);
  const wood = Math.min(cap, village.wood + Math.max(0, amount.wood));
  const clay = Math.min(cap, village.clay + Math.max(0, amount.clay));
  const iron = Math.min(cap, village.iron + Math.max(0, amount.iron));
  await tx.village.update({ where: { id: villageId }, data: { wood, clay, iron } });
  return { ...village, wood, clay, iron };
}

/**
 * Population used by a village: garrisoned own troops + own troops marching or
 * supporting elsewhere + training queue.
 * SPEC-GAP: buildings consume no population (troops only).
 */
export async function usedPopulation(villageId: string, tx: Tx): Promise<number> {
  const owner = await tx.village.findUnique({ where: { id: villageId }, select: { playerId: true } });
  const playerId = owner?.playerId ?? null;
  const [garrison, marching, trainQueue] = await Promise.all([
    // own troops at home + own support stationed elsewhere (origin = this village)
    tx.villageUnit.findMany({
      where: {
        AND: [{ OR: [{ ownerPlayerId: playerId }, { ownerPlayerId: null }] }],
        OR: [
          { villageId, supportFromVillageId: null },
          { supportFromVillageId: villageId },
        ],
      },
      select: { unitType: true, count: true },
    }),
    // outbound commands own their units; RETURN commands belong to the village
    // they are heading home to (targetVillageId)
    tx.command.findMany({
      where: {
        status: "MARCHING",
        ownerPlayerId: playerId,
        OR: [
          { originVillageId: villageId, kind: { not: "RETURN" } },
          { targetVillageId: villageId, kind: "RETURN" },
        ],
      },
      include: { units: true },
    }),
    tx.trainQueueItem.findMany({
      where: { villageId },
      select: { unitType: true, count: true },
    }),
  ]);

  const counts: UnitCounts = {};
  const add = (unitType: string, count: number) => {
    counts[unitType as keyof UnitCounts] =
      (counts[unitType as keyof UnitCounts] ?? 0) + count;
  };
  for (const u of garrison) add(u.unitType, u.count);
  for (const cmd of marching) for (const u of cmd.units) add(u.unitType, u.count);
  for (const t of trainQueue) add(t.unitType, t.count);
  return totalPop(counts);
}

export const populationCap = (farmLevel: number, multiplier = 1) => Math.floor(farmCapacity(farmLevel) * multiplier);
