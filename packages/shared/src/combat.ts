import type { BattleResult, Resources, UnitCounts, UnitType } from "./types";
import { UNITS } from "./config/units";

export const LUCK_RANGE = 0.15; // uniform −15%…+15% (Doc 01 §2.5)

/** Wall: +5% defense per level (multiplier) + basic flat defense (Doc 01 §2.3/§2.5). */
export const wallMultiplier = (wallLevel: number) => 1 + 0.05 * wallLevel;
// SPEC-GAP: wall flat bonus magnitude unspecified; 20 def per level chosen
export const WALL_FLAT_DEF_PER_LEVEL = 20;
export const wallFlatBonus = (wallLevel: number) => WALL_FLAT_DEF_PER_LEVEL * wallLevel;

const clampCount = (n: number) => Math.max(0, Math.round(n));

const scaleLosses = (units: UnitCounts, lossFraction: number) => {
  const losses: UnitCounts = {};
  const survivors: UnitCounts = {};
  for (const [type, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    const lost = clampCount(count * lossFraction);
    losses[type as UnitType] = lost;
    survivors[type as UnitType] = count - lost;
  }
  return { losses, survivors };
};

export interface BattleModifiers {
  attack?: number;
  defenderStacks?: Array<{ units: UnitCounts; defense: number }>;
}

/** Allocate aggregate casualties without losing or creating troops through stack rounding. */
export function allocateStackLosses(
  stacks: Array<{ id: string; unitType: string; count: number }>, losses: UnitCounts,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const type of new Set(stacks.map(stack => stack.unitType))) {
    const group = stacks.filter(stack => stack.unitType === type).sort((a, b) => a.id.localeCompare(b.id));
    const total = group.reduce((sum, stack) => sum + stack.count, 0);
    const lost = Math.min(total, Math.max(0, losses[type as UnitType] ?? 0));
    let assigned = 0;
    const fractions = group.map(stack => {
      const exact = total ? lost * stack.count / total : 0;
      const count = Math.floor(exact);
      result[stack.id] = count;
      assigned += count;
      return { id: stack.id, fraction: exact - count };
    }).sort((a, b) => b.fraction - a.fraction || a.id.localeCompare(b.id));
    for (let i = 0; assigned < lost && i < fractions.length; i++, assigned++) result[fractions[i].id]++;
  }
  return result;
}

/**
 * Deterministic battle resolution per Doc 01 §2.5. Pure function — no DB, no IO.
 *
 * @param luck uniform in [-LUCK_RANGE, +LUCK_RANGE]; caller seeds/logs it.
 */
export function resolveBattle(
  attackers: UnitCounts,
  defenders: UnitCounts,
  wallLevel: number,
  luck: number,
  modifiers: BattleModifiers = {},
): BattleResult {
  const attackModifier = modifiers.attack ?? 1;
  if (!Number.isFinite(attackModifier) || attackModifier < 0.5 || attackModifier > 2) throw new RangeError("Invalid attack modifier");
  const clampedLuck = Math.max(-LUCK_RANGE, Math.min(LUCK_RANGE, luck));

  // 1. Attacker power split into infantry/cavalry classes
  let infAtk = 0;
  let cavAtk = 0;
  for (const [type, count] of Object.entries(attackers)) {
    if (!count || count <= 0) continue;
    const stats = UNITS[type as UnitType];
    if (stats.class === "cavalry") cavAtk += stats.attack * count;
    else infAtk += stats.attack * count;
  }
  const rawAtk = infAtk + cavAtk;

  // 3. Luck applied to attacker power
  const atkPower = rawAtk * attackModifier * (1 + clampedLuck);

  // 2. Defender power weighted by attacker class mix, × wall multiplier + flat bonus
  const infShare = rawAtk > 0 ? infAtk / rawAtk : 1;
  const cavShare = 1 - infShare;
  let baseDef = 0;
  const defenseGroups = modifiers.defenderStacks?.some(group => group.defense !== 1)
    ? modifiers.defenderStacks : [{ units: defenders, defense: 1 }];
  for (const group of defenseGroups) {
    if (!Number.isFinite(group.defense) || group.defense < 0.5 || group.defense > 2) throw new RangeError("Invalid defense modifier");
    for (const [type, count] of Object.entries(group.units)) {
      if (!count || count <= 0) continue;
      const stats = UNITS[type as UnitType];
      baseDef += (stats.defInf * infShare + stats.defCav * cavShare) * count * group.defense;
    }
  }
  const defPower = baseDef * wallMultiplier(wallLevel) + wallFlatBonus(wallLevel);

  // Degenerate cases
  const hasAttackers = Object.values(attackers).some((c) => (c ?? 0) > 0);
  if (!hasAttackers) {
    return {
      attackerWon: false,
      atkPower: 0,
      defPower,
      ratio: 0,
      luck: clampedLuck,
      attackerLosses: {},
      defenderLosses: {},
      attackerSurvivors: {},
      defenderSurvivors: { ...defenders },
    };
  }
  if (defPower <= 0) {
    // Undefended village: attacker wins without losses
    return {
      attackerWon: true,
      atkPower,
      defPower: 0,
      ratio: Infinity,
      luck: clampedLuck,
      attackerLosses: {},
      defenderLosses: {},
      attackerSurvivors: { ...attackers },
      defenderSurvivors: {},
    };
  }

  // 4. Power-curve loss fractions
  const r = atkPower / defPower;
  if (r >= 1) {
    const atkLossFraction = Math.pow(1 / r, 1.5);
    const atk = scaleLosses(attackers, atkLossFraction);
    const def = scaleLosses(defenders, 1);
    return {
      attackerWon: true,
      atkPower,
      defPower,
      ratio: r,
      luck: clampedLuck,
      attackerLosses: atk.losses,
      defenderLosses: def.losses,
      attackerSurvivors: atk.survivors,
      defenderSurvivors: def.survivors,
    };
  }
  const defLossFraction = Math.pow(r, 1.5);
  const atk = scaleLosses(attackers, 1);
  const def = scaleLosses(defenders, defLossFraction);
  return {
    attackerWon: false,
    atkPower,
    defPower,
    ratio: r,
    luck: clampedLuck,
    attackerLosses: atk.losses,
    defenderLosses: def.losses,
    attackerSurvivors: atk.survivors,
    defenderSurvivors: def.survivors,
  };
}

/**
 * Loot: min(carryCapacity, available), split evenly across wood/clay/iron
 * (Doc 01 §2.5). SPEC-GAP: when one resource can't cover its even share, the
 * remainder spills over into the others (single redistribution pass).
 */
export function computeLoot(carryCapacity: number, available: Resources): Resources {
  const availTotal =
    Math.max(0, available.wood) + Math.max(0, available.clay) + Math.max(0, available.iron);
  const total = Math.min(carryCapacity, availTotal);
  if (total <= 0) return { wood: 0, clay: 0, iron: 0 };

  const share = total / 3;
  const loot: Resources = {
    wood: Math.min(share, Math.max(0, available.wood)),
    clay: Math.min(share, Math.max(0, available.clay)),
    iron: Math.min(share, Math.max(0, available.iron)),
  };
  let remainder = total - (loot.wood + loot.clay + loot.iron);
  for (const key of ["wood", "clay", "iron"] as const) {
    if (remainder <= 0) break;
    const room = Math.max(0, available[key]) - loot[key];
    const take = Math.min(room, remainder);
    loot[key] += take;
    remainder -= take;
  }
  return {
    wood: Math.floor(loot.wood),
    clay: Math.floor(loot.clay),
    iron: Math.floor(loot.iron),
  };
}
