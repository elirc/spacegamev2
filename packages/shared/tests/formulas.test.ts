import { describe, expect, it } from "vitest";
import {
  buildCost,
  buildCostFor,
  buildTimeSec,
  buildingPoints,
  farmCapacity,
  productionPerHour,
  settleLoyaltyValue,
  settleResourceValue,
  slowestSpeed,
  totalCarry,
  totalPop,
  trainTimeSec,
  travelTimeMs,
  unitCost,
  villagePoints,
  warehouseCapacity,
} from "../src/formulas";
import { BUILDINGS, STARTING_BUILDINGS } from "../src/config/buildings";
import { UNITS } from "../src/config/units";
import { getQueueSlots } from "../src/config/premium";
import type { BuildingType } from "../src/types";

const levels = Array.from({ length: 25 }, (_, i) => i + 1);

describe("formula snapshots, levels 1–25 (rebalancing must be a deliberate diff)", () => {
  it("productionPerHour", () => {
    expect(levels.map((l) => productionPerHour(l).toFixed(2))).toMatchSnapshot();
    expect(productionPerHour(0)).toBe(5);
    // the level-0 floor scales with world speed like every other level
    expect(productionPerHour(0, 3)).toBe(15);
    expect(productionPerHour(3, 2)).toBeCloseTo(productionPerHour(3) * 2);
  });

  it("warehouseCapacity", () => {
    expect(levels.map((l) => warehouseCapacity(l))).toMatchSnapshot();
    // below-domain guard: no warehouse row → explicit floor, not the curve at -1
    expect(warehouseCapacity(0)).toBe(500);
  });

  it("farmCapacity", () => {
    expect(levels.map((l) => farmCapacity(l))).toMatchSnapshot();
  });

  it("buildCost for every building type", () => {
    const table: Record<string, unknown> = {};
    for (const type of Object.keys(BUILDINGS) as BuildingType[]) {
      table[type] = levels
        .filter((l) => l <= BUILDINGS[type].maxLevel)
        .map((l) => buildCostFor(type, l));
    }
    expect(table).toMatchSnapshot();
  });

  it("buildTimeSec for every building type (HQ 0 / HQ 10)", () => {
    const table: Record<string, unknown> = {};
    for (const type of Object.keys(BUILDINGS) as BuildingType[]) {
      table[type] = levels
        .filter((l) => l <= BUILDINGS[type].maxLevel)
        .map((l) => ({
          hq0: buildTimeSec(BUILDINGS[type].baseTimeSec, l, 0),
          hq10: buildTimeSec(BUILDINGS[type].baseTimeSec, l, 10),
        }));
    }
    expect(table).toMatchSnapshot();
  });

  it("trainTimeSec for every unit (barracks 0 / 10 / 20)", () => {
    const table: Record<string, unknown> = {};
    for (const [type, stats] of Object.entries(UNITS)) {
      table[type] = [0, 10, 20].map((b) => trainTimeSec(stats.baseTrainSec, 1, b));
    }
    expect(table).toMatchSnapshot();
  });

  it("buildingPoints for every building type", () => {
    const table: Record<string, unknown> = {};
    for (const type of Object.keys(BUILDINGS) as BuildingType[]) {
      table[type] = levels
        .filter((l) => l <= BUILDINGS[type].maxLevel)
        .map((l) => buildingPoints(type, l));
    }
    expect(table).toMatchSnapshot();
  });
});

describe("formula behavior", () => {
  it("world speed divides build time", () => {
    expect(buildTimeSec(900, 5, 0, 2)).toBe(Math.floor(buildTimeSec(900, 5, 0) / 2));
  });

  it("buildCost matches the exponential from Doc 01 §9", () => {
    const base = { wood: 100, clay: 100, iron: 100 };
    expect(buildCost(base, 1)).toEqual({ wood: 100, clay: 100, iron: 100 });
    expect(buildCost(base, 2).wood).toBe(126);
  });

  it("travelTimeMs: euclidean distance × slowest unit, world speed divides", () => {
    // 3-4-5 triangle: 5 tiles × 18 min/tile = 90 min
    expect(travelTimeMs({ x: 0, y: 0 }, { x: 3, y: 4 }, 18)).toBe(90 * 60_000);
    expect(travelTimeMs({ x: 0, y: 0 }, { x: 3, y: 4 }, 18, 2)).toBe(45 * 60_000);
  });

  it("slowestSpeed / totalCarry / totalPop / unitCost", () => {
    const units = { SPEAR: 10, LIGHT_CAV: 5 };
    expect(slowestSpeed(units)).toBe(18); // spear slower than cav
    expect(totalCarry(units)).toBe(10 * 25 + 5 * 80);
    expect(totalPop(units)).toBe(10 * 1 + 5 * 4);
    expect(unitCost({ SPEAR: 2 })).toEqual({ wood: 100, clay: 60, iron: 20 });
    expect(slowestSpeed({ NOBLE: 1, LIGHT_CAV: 100 })).toBe(35); // noble slowest in game
  });

  it("a fresh village's starting buildings are worth the schema default of 26 points", () => {
    expect(villagePoints(STARTING_BUILDINGS.map((type) => ({ type, level: 1 })))).toBe(26);
  });

  it("settleResourceValue caps at warehouse capacity", () => {
    expect(settleResourceValue(500, 100, 2, 1000)).toBe(700);
    expect(settleResourceValue(950, 100, 2, 1000)).toBe(1000);
    expect(settleResourceValue(500, 100, 0, 1000)).toBe(500);
  });

  it("settleLoyaltyValue regenerates +1/hr × speed, capped at 100", () => {
    expect(settleLoyaltyValue(25, 10)).toBe(35);
    expect(settleLoyaltyValue(25, 10, 2)).toBe(45);
    expect(settleLoyaltyValue(99, 500)).toBe(100);
  });

  it("getQueueSlots: 2 free, 4 premium (Doc 05 §1)", () => {
    expect(getQueueSlots({ premiumUntil: null })).toBe(2);
    expect(getQueueSlots({ premiumUntil: new Date(Date.now() + 86400_000) })).toBe(4);
    expect(getQueueSlots({ premiumUntil: new Date(Date.now() - 86400_000) })).toBe(2);
  });
});
