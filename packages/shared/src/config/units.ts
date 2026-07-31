import type { UnitStats, UnitType } from "../types";

// Combat stats, speed, carry and pop are verbatim from Doc 01 §2.4 and
// Doc 03 §2.2 (Nobleman).
// SPEC-GAP: resource costs and base train times for MVP units are unspecified;
// Tribal Wars-inspired values chosen. Noble cost is from Doc 03 §2.2.
// SPEC-GAP: unit class assignment — scouts counted as cavalry (mounted).
export const UNITS: Record<UnitType, UnitStats> = {
  SPEAR: {
    attack: 10,
    defInf: 15,
    defCav: 45,
    speedMinPerTile: 18,
    carry: 25,
    pop: 1,
    class: "infantry",
    cost: { wood: 50, clay: 30, iron: 10 },
    baseTrainSec: 600,
  },
  SWORD: {
    attack: 25,
    defInf: 50,
    defCav: 15,
    speedMinPerTile: 22,
    carry: 15,
    pop: 1,
    class: "infantry",
    cost: { wood: 30, clay: 30, iron: 70 },
    baseTrainSec: 900,
  },
  AXE: {
    attack: 40,
    defInf: 10,
    defCav: 5,
    speedMinPerTile: 18,
    carry: 10,
    pop: 1,
    class: "infantry",
    cost: { wood: 60, clay: 30, iron: 40 },
    baseTrainSec: 780,
  },
  SCOUT: {
    attack: 0,
    defInf: 2,
    defCav: 1,
    speedMinPerTile: 9,
    carry: 0,
    pop: 2,
    class: "cavalry",
    cost: { wood: 50, clay: 50, iron: 20 },
    baseTrainSec: 450,
  },
  LIGHT_CAV: {
    attack: 130,
    defInf: 30,
    defCav: 40,
    speedMinPerTile: 10,
    carry: 80,
    pop: 4,
    class: "cavalry",
    cost: { wood: 125, clay: 100, iron: 250 },
    baseTrainSec: 1200,
  },
  // Doc 03 §2.2 — slowest unit in the game; +1 gold coin handled in conquest config
  NOBLE: {
    attack: 30,
    defInf: 100,
    defCav: 50,
    speedMinPerTile: 35,
    carry: 0,
    pop: 100,
    class: "infantry",
    cost: { wood: 40000, clay: 50000, iron: 60000 },
    // SPEC-GAP: noble train time unspecified; 3h chosen
    baseTrainSec: 10800,
    isNoble: true,
  },
};
