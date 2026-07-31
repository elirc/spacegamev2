import type { BuildingConfig, BuildingType, UnitType } from "../types";

// Max levels, effects and the Academy's cost/requirements come from
// Doc 01 §2.3 and Doc 03 §2.1. Base costs, base times and point values are
// unspecified in the docs.
// SPEC-GAP: baseCost / baseTimeSec / basePoints chosen (Tribal Wars-inspired);
// picked so a fresh village (HQ/TIMBER/CLAY/IRON/FARM/WAREHOUSE at 1) = 26 points,
// matching the schema default.
export const BUILDINGS: Record<BuildingType, BuildingConfig> = {
  HQ: {
    maxLevel: 20,
    baseCost: { wood: 90, clay: 80, iron: 70 },
    baseTimeSec: 900,
    basePoints: 10,
    requires: {},
  },
  TIMBER: {
    maxLevel: 25,
    baseCost: { wood: 50, clay: 60, iron: 40 },
    baseTimeSec: 600,
    basePoints: 3,
    requires: {},
  },
  CLAY: {
    maxLevel: 25,
    baseCost: { wood: 65, clay: 50, iron: 40 },
    baseTimeSec: 600,
    basePoints: 3,
    requires: {},
  },
  IRON: {
    maxLevel: 25,
    baseCost: { wood: 75, clay: 65, iron: 70 },
    baseTimeSec: 720,
    basePoints: 3,
    requires: {},
  },
  FARM: {
    maxLevel: 25,
    baseCost: { wood: 45, clay: 40, iron: 30 },
    baseTimeSec: 1200,
    basePoints: 4,
    requires: {},
  },
  WAREHOUSE: {
    maxLevel: 25,
    baseCost: { wood: 60, clay: 50, iron: 40 },
    baseTimeSec: 900,
    basePoints: 3,
    requires: {},
  },
  BARRACKS: {
    maxLevel: 20,
    baseCost: { wood: 200, clay: 170, iron: 90 },
    baseTimeSec: 1800,
    basePoints: 4,
    // SPEC-GAP: HQ 3 requirement chosen; docs say "HQ unlocks everything"
    requires: { HQ: 3 },
  },
  WALL: {
    maxLevel: 20,
    baseCost: { wood: 50, clay: 100, iron: 20 },
    baseTimeSec: 3600,
    basePoints: 4,
    // SPEC-GAP: Barracks 1 requirement chosen
    requires: { BARRACKS: 1 },
  },
  // Trading post. SPEC-GAP: market was v1.2 in the docs; values chosen.
  MARKET: {
    maxLevel: 15,
    baseCost: { wood: 100, clay: 100, iron: 100 },
    baseTimeSec: 2700,
    basePoints: 5,
    requires: { HQ: 3, WAREHOUSE: 2 },
  },
  // Doc 03 §2.1 — max level 1, fixed cost, requires HQ 20 + Barracks 15
  ACADEMY: {
    maxLevel: 1,
    baseCost: { wood: 15000, clay: 25000, iron: 10000 },
    // SPEC-GAP: Academy build time unspecified; 6h chosen
    baseTimeSec: 21600,
    basePoints: 50,
    requires: { HQ: 20, BARRACKS: 15 },
  },
};

/** Buildings every fresh village starts with at level 1. SPEC-GAP: chosen set; sums to 26 points. */
export const STARTING_BUILDINGS: BuildingType[] = [
  "HQ",
  "TIMBER",
  "CLAY",
  "IRON",
  "FARM",
  "WAREHOUSE",
];

/**
 * Barracks unlocks units by level (Doc 01 §2.3 "Units by level"). SPEC-GAP:
 * exact levels chosen. Single source of truth — typed per UnitType so call
 * sites don't need `?? 1` fallbacks (the old `Record<string, number>` typing
 * forced them, and UnitStats.requiresBarracks duplicated these values unused).
 */
export const UNIT_UNLOCK_BARRACKS: Record<UnitType, number> = {
  SPEAR: 1,
  SWORD: 3,
  AXE: 5,
  SCOUT: 7,
  LIGHT_CAV: 10,
  NOBLE: 15, // also requires Academy 1 (Doc 03)
};
