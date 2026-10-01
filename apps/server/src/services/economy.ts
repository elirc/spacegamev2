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
  worldSpeed: number;
  buildings: Record<BuildingType, number>;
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
) {
  const at = now();
  const hours = hoursBetween(village.resourcesUpdatedAt, at);
  const cap = warehouseCapacity(levels.WAREHOUSE);
  const wood = settleResourceValue(village.wood, productionPerHour(levels.TIMBER, worldSpeed), hours, cap);
  const clay = settleResourceValue(village.clay, productionPerHour(levels.CLAY, worldSpeed), hours, cap);
  const iron = settleResourceValue(village.iron, productionPerHour(levels.IRON, worldSpeed), hours, cap);

  const loyaltyHours = hoursBetween(village.loyaltyUpdatedAt, at);
  // Loyalty is an Int (0–100) but regenerates fractionally (+1/hr × speed).
  // Only advance the anchor by the whole points actually credited — resetting
  // it to `now` on every settle would discard sub-hour progress and freeze
  // regen on any village that gets read more than once an hour.
  const regenPerHour = LOYALTY_REGEN_PER_HOUR * worldSpeed;
  let loyalty = village.loyalty;
  let loyaltyAnchor: Date;
  if (village.loyalty >= MAX_LOYALTY || regenPerHour <= 0) {
    loyaltyAnchor = at;
  } else {
    loyalty = Math.floor(settleLoyaltyValue(village.loyalty, loyaltyHours, worldSpeed));
    const gained = loyalty - village.loyalty;
    loyaltyAnchor =
      loyalty >= MAX_LOYALTY
        ? at
        : new Date(village.loyaltyUpdatedAt.getTime() + (gained / regenPerHour) * 3_600_000);
  }
  return { at, wood, clay, iron, loyalty, loyaltyAnchor };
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

  const [world, buildings] = await Promise.all([
    tx.world.findUniqueOrThrow({ where: { id: village.worldId }, select: { speed: true } }),
    tx.building.findMany({ where: { villageId }, select: { type: true, level: true } }),
  ]);
  const levels = buildingLevels(buildings);
  const s = computeSettlement(village, world.speed, levels);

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
    worldSpeed: world.speed,
    buildings: levels,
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
  const [world, buildings] = await Promise.all([
    db.world.findUniqueOrThrow({ where: { id: village.worldId }, select: { speed: true } }),
    db.building.findMany({ where: { villageId }, select: { type: true, level: true } }),
  ]);
  const levels = buildingLevels(buildings);
  const s = computeSettlement(village, world.speed, levels);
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
    worldSpeed: world.speed,
    buildings: levels,
  };
}

/**
 * Batched peek: 3 queries total for N villages instead of 3 per village.
 * Same read-only settlement math as peekVillage. Missing ids are simply
 * absent from the result — callers decide whether that's an error.
 */
export async function peekVillages(villageIds: string[], db: Tx): Promise<SettledVillage[]> {
  if (villageIds.length === 0) return [];
  const villages = await db.village.findMany({
    where: { id: { in: villageIds } },
    select: {
      id: true, worldId: true, playerId: true, name: true, x: true, y: true,
      points: true, loyalty: true, loyaltyUpdatedAt: true,
      wood: true, clay: true, iron: true, resourcesUpdatedAt: true,
    },
  });
  const worldIds = [...new Set(villages.map((v) => v.worldId))];
  const [worlds, buildings] = await Promise.all([
    db.world.findMany({ where: { id: { in: worldIds } }, select: { id: true, speed: true } }),
    db.building.findMany({
      where: { villageId: { in: villageIds } },
      select: { villageId: true, type: true, level: true },
    }),
  ]);
  const speedByWorld = new Map(worlds.map((w) => [w.id, w.speed]));
  const buildingsByVillage = new Map<string, Array<{ type: string; level: number }>>();
  for (const b of buildings) {
    const list = buildingsByVillage.get(b.villageId) ?? [];
    list.push(b);
    buildingsByVillage.set(b.villageId, list);
  }
  return villages.map((village) => {
    const speed = speedByWorld.get(village.worldId) ?? 1;
    const levels = buildingLevels(buildingsByVillage.get(village.id) ?? []);
    const s = computeSettlement(village, speed, levels);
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
      worldSpeed: speed,
      buildings: levels,
    };
  });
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
  // Defense-in-depth: a negative cost would MINT resources. Unreachable via
  // HTTP (zod min(0)) but internal callers get no such guarantee.
  if (cost.wood < 0 || cost.clay < 0 || cost.iron < 0) {
    throw new GameError("BAD_AMOUNT", "Negative cost");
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

/**
 * Deposit resources (loot returns, refunds), capped at warehouse capacity.
 * `lost` reports what the cap destroyed so callers can surface it (a trade
 * delivery silently evaporating above cap looked like theft to the buyer).
 */
export async function depositResources(
  villageId: string,
  amount: Resources,
  tx: Tx,
): Promise<SettledVillage & { lost: Resources }> {
  const village = await settleResources(villageId, tx);
  const cap = warehouseCapacity(village.buildings.WAREHOUSE);
  const wood = Math.min(cap, village.wood + Math.max(0, amount.wood));
  const clay = Math.min(cap, village.clay + Math.max(0, amount.clay));
  const iron = Math.min(cap, village.iron + Math.max(0, amount.iron));
  const lost = {
    wood: Math.round(village.wood + Math.max(0, amount.wood) - wood),
    clay: Math.round(village.clay + Math.max(0, amount.clay) - clay),
    iron: Math.round(village.iron + Math.max(0, amount.iron) - iron),
  };
  await tx.village.update({ where: { id: villageId }, data: { wood, clay, iron } });
  return { ...village, wood, clay, iron, lost };
}

/**
 * Population used by a village: garrisoned own troops + own troops marching or
 * supporting elsewhere + training queue.
 * SPEC-GAP: buildings consume no population (troops only).
 */
export async function usedPopulation(villageId: string, tx: Tx): Promise<number> {
  const [garrison, marching, trainQueue] = await Promise.all([
    // own troops at home + own support stationed elsewhere (origin = this village)
    tx.villageUnit.findMany({
      where: {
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

export const populationCap = (farmLevel: number) => farmCapacity(farmLevel);
