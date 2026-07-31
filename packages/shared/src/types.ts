export interface Resources {
  wood: number;
  clay: number;
  iron: number;
}

export interface Coord {
  x: number;
  y: number;
}

export const BUILDING_TYPES = [
  "HQ",
  "TIMBER",
  "CLAY",
  "IRON",
  "FARM",
  "WAREHOUSE",
  "BARRACKS",
  "WALL",
  "ACADEMY",
  "MARKET",
] as const;
export type BuildingType = (typeof BUILDING_TYPES)[number];

export const EVENT_TYPES = ["LOOT_RACE", "BARB_HUNT", "POINTS_SPRINT"] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export const EVENT_LABELS: Record<EventType, { title: string; description: string }> = {
  LOOT_RACE: {
    title: "🎒 Loot Race",
    description: "Plunder the most resources from raids while the event runs.",
  },
  BARB_HUNT: {
    title: "🏹 Barbarian Hunt",
    description: "Win the most attacks against barbarian villages.",
  },
  POINTS_SPRINT: {
    title: "🏗️ Points Sprint",
    description: "Gain the most points (building growth) during the event.",
  },
};

export const UNIT_TYPES = [
  "SPEAR",
  "SWORD",
  "AXE",
  "SCOUT",
  "LIGHT_CAV",
  "NOBLE",
] as const;
export type UnitType = (typeof UNIT_TYPES)[number];

export type UnitClass = "infantry" | "cavalry";

/** Sparse map of unit type -> count. Missing keys mean 0. */
export type UnitCounts = Partial<Record<UnitType, number>>;

export const COMMAND_KINDS = ["ATTACK", "SUPPORT", "SCOUT", "RETURN"] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

export const REPORT_TYPES = [
  "BATTLE",
  "SCOUT",
  "SUPPORT",
  "TRADE",
  "CONQUEST",
  "SYSTEM",
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

export const ALLIANCE_ROLES = ["LEADER", "OFFICER", "MEMBER"] as const;
export type AllianceRole = (typeof ALLIANCE_ROLES)[number];

export interface UnitStats {
  attack: number;
  defInf: number;
  defCav: number;
  /** minutes per tile (lower = faster) */
  speedMinPerTile: number;
  carry: number;
  pop: number;
  class: UnitClass;
  cost: Resources;
  /** base training seconds at Barracks 0, world speed 1 */
  baseTrainSec: number;
  /** true for units consumed by conquest rules (noble) */
  isNoble?: boolean;
}

export interface BuildingConfig {
  maxLevel: number;
  baseCost: Resources;
  /** base build seconds at level 1, HQ 0, world speed 1 */
  baseTimeSec: number;
  /** points contributed by level 1; higher levels scale by POINT_GROWTH */
  basePoints: number;
  /** requirements: minimum levels of other buildings */
  requires: Partial<Record<BuildingType, number>>;
}

export interface BattleResult {
  attackerWon: boolean;
  atkPower: number;
  defPower: number;
  ratio: number;
  /** luck actually applied, e.g. -0.07 for -7% */
  luck: number;
  attackerLosses: UnitCounts;
  defenderLosses: UnitCounts;
  attackerSurvivors: UnitCounts;
  defenderSurvivors: UnitCounts;
}
