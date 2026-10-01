import type { BuildingType, Coord, Resources, UnitCounts } from "./types";
import { BUILDINGS } from "./config/buildings";
import { UNITS } from "./config/units";
import { LOYALTY_REGEN_PER_HOUR, MAX_LOYALTY } from "./config/conquest";

// ── Doc 01 §9 — verbatim core formulas ────────────────────────────────────────

export const productionPerHour = (level: number, worldSpeed = 1) =>
  level === 0 ? 5 * worldSpeed : 30 * Math.pow(1.163, level - 1) * worldSpeed;

// level 0 (no warehouse row / destroyed) gets an explicit floor instead of
// evaluating the curve below its domain
export const warehouseCapacity = (level: number) =>
  level <= 0 ? 500 : Math.floor(1000 * Math.pow(1.2294, level - 1));

export const farmCapacity = (level: number) => 240 * level;

export const buildCost = (base: Resources, level: number): Resources => ({
  wood: Math.floor(base.wood * Math.pow(1.26, level - 1)),
  clay: Math.floor(base.clay * Math.pow(1.26, level - 1)),
  iron: Math.floor(base.iron * Math.pow(1.26, level - 1)),
});

export const buildTimeSec = (baseSec: number, level: number, hqLevel: number, speed = 1) =>
  Math.floor((baseSec * Math.pow(1.18, level - 1) * Math.pow(0.96, hqLevel)) / speed);

export const travelTimeMs = (from: Coord, to: Coord, slowestMinPerTile: number, speed = 1) => {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  return Math.round((dist * slowestMinPerTile * 60_000) / speed);
};

// ── Derived helpers (shared by client previews and server) ────────────────────

export const distance = (from: Coord, to: Coord) =>
  Math.hypot(to.x - from.x, to.y - from.y);

/** Barracks: −3% train time per level (Doc 01 §2.3), same shape as HQ modifier. */
export const trainTimeSec = (
  baseSec: number,
  count: number,
  barracksLevel: number,
  speed = 1,
) => Math.floor((baseSec * count * Math.pow(0.97, barracksLevel)) / speed);

export const buildCostFor = (type: BuildingType, level: number): Resources =>
  buildCost(BUILDINGS[type].baseCost, level);

export const buildTimeSecFor = (
  type: BuildingType,
  level: number,
  hqLevel: number,
  speed = 1,
) => buildTimeSec(BUILDINGS[type].baseTimeSec, level, hqLevel, speed);

/** Slowest unit speed (min/tile) among a set of units — drives travel time. */
export const slowestSpeed = (units: UnitCounts): number => {
  let slowest = 0;
  for (const [type, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    const s = UNITS[type as keyof typeof UNITS].speedMinPerTile;
    if (s > slowest) slowest = s;
  }
  return slowest;
};

export const totalCarry = (units: UnitCounts): number => {
  let carry = 0;
  for (const [type, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    carry += UNITS[type as keyof typeof UNITS].carry * count;
  }
  return carry;
};

export const totalPop = (units: UnitCounts): number => {
  let pop = 0;
  for (const [type, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    pop += UNITS[type as keyof typeof UNITS].pop * count;
  }
  return pop;
};

export const unitCost = (units: UnitCounts): Resources => {
  const total: Resources = { wood: 0, clay: 0, iron: 0 };
  for (const [type, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    const c = UNITS[type as keyof typeof UNITS].cost;
    total.wood += c.wood * count;
    total.clay += c.clay * count;
    total.iron += c.iron * count;
  }
  return total;
};

// ── Points ────────────────────────────────────────────────────────────────────
// Doc 01 §2.6: village points = Σ building level values.
// SPEC-GAP: per-level growth unspecified; level L contributes
// round(basePoints × 1.2^(L-1)) and a building's total is the sum over 1..L.

export const POINT_GROWTH = 1.2;

export const pointsForLevel = (type: BuildingType, level: number): number =>
  level <= 0 ? 0 : Math.round(BUILDINGS[type].basePoints * Math.pow(POINT_GROWTH, level - 1));

export const buildingPoints = (type: BuildingType, level: number): number => {
  let total = 0;
  for (let l = 1; l <= level; l++) total += pointsForLevel(type, l);
  return total;
};

export const villagePoints = (
  buildings: Array<{ type: BuildingType; level: number }>,
): number => buildings.reduce((sum, b) => sum + buildingPoints(b.type, b.level), 0);

// ── Lazy settlement math (Doc 01 §2.2 / §6.2, Doc 03 §3) ─────────────────────

/** current = min(cap, stored + rate × hoursSince), per resource. Pure math half of settleResources. */
export const settleResourceValue = (
  stored: number,
  ratePerHour: number,
  hoursElapsed: number,
  capacity: number,
): number => Math.min(capacity, stored + ratePerHour * hoursElapsed);

/** loyalty = min(100, loyalty + hoursSince × regen × worldSpeed) (Doc 03 §3). */
export const settleLoyaltyValue = (
  loyalty: number,
  hoursElapsed: number,
  worldSpeed = 1,
): number =>
  Math.min(MAX_LOYALTY, loyalty + hoursElapsed * LOYALTY_REGEN_PER_HOUR * worldSpeed);
