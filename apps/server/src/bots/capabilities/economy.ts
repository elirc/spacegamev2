import { BUILDINGS, COIN_COST, UNITS, buildCostFor, productionPerHour, warehouseCapacity,
  type BotConfig, type BuildingType, type Resources } from "@warband/shared";
import type { BotObservation, ObservedVillage } from "../observation-types";
import type { BotIntent, BotState, Json } from "../types";
import type { Candidate, CapabilityPlan } from "./types";

export const RESOURCE_KEYS = ["wood", "clay", "iron"] as const;
const PRODUCERS = { wood: "TIMBER", clay: "CLAY", iron: "IRON" } as const;
export const zeroResources = (): Resources => ({ wood: 0, clay: 0, iron: 0 });
export const scaledCost = (cost: Resources, multiplier: number): Resources => ({
  wood: cost.wood > 0 ? Math.max(1, Math.ceil(cost.wood * multiplier)) : 0,
  clay: cost.clay > 0 ? Math.max(1, Math.ceil(cost.clay * multiplier)) : 0,
  iron: cost.iron > 0 ? Math.max(1, Math.ceil(cost.iron * multiplier)) : 0,
});
export const canAfford = (available: Resources, cost: Resources) =>
  RESOURCE_KEYS.every(key => available[key] >= cost[key]);
export const projectedLevel = (v: ObservedVillage, type: BuildingType) =>
  v.buildings[type] + v.buildQueue.filter(item => item.buildingType === type).length;
export function reservationFor(state: BotState, villageId: string): Resources {
  const value = (state.economyReservations as Record<string, Json> | undefined)?.[villageId];
  if (!value || typeof value !== "object" || Array.isArray(value)) return zeroResources();
  return Object.fromEntries(RESOURCE_KEYS.map(k => [k, typeof value[k] === "number" ? Math.max(0, value[k]) : 0])) as unknown as Resources;
}

interface Goal {
  key: string; villageId: string; stage: string; kind: "BUILD" | "MINT" | "TRAIN";
  buildingType: BuildingType | null; targetLevel: number; cost: Resources;
  createdAt: string; expiresAt: string; lastProgressAt: string; progress: number;
  status: string; renewals: number;
}
interface Wanted { kind: "BUILD" | "MINT" | "TRAIN"; type?: BuildingType; stage: string }
const ownObject = (value: Json | undefined): Record<string, Json> =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

/** Bounded development stages end in a funded Academy, coin and noble, rather
 * than allowing low-cost upgrades to consume that saving forever. */
function desiredGoal(v: ObservedVillage, o: BotObservation, c: BotConfig, capital: boolean): Wanted | null {
  const level = (type: BuildingType) => projectedLevel(v, type);
  const build = (type: BuildingType, stage: string): Wanted => ({ kind: "BUILD", type, stage });
  const producer = (target: number, stage: string) => {
    const types = Object.values(PRODUCERS).filter(t => level(t) < target);
    // The weakest producer is a permanent throughput bottleneck; resource
    // balance breaks ties without letting one plentiful resource dominate.
    types.sort((a, b) => level(a) - level(b) ||
      (v[RESOURCE_KEYS[Object.values(PRODUCERS).indexOf(a)]] - v[RESOURCE_KEYS[Object.values(PRODUCERS).indexOf(b)]]) || a.localeCompare(b));
    return types[0] ? build(types[0], stage) : null;
  };
  // Captured or damaged villages recover essential production first.
  for (const type of ["WAREHOUSE", "FARM", "TIMBER", "CLAY", "IRON", "HQ"] as const)
    if (level(type) < 1) return build(type, "recovery");
  let want = producer(4, "bootstrap"); if (want) return want;
  if (level("HQ") < 3) return build("HQ", "bootstrap");
  if (level("BARRACKS") < 1) return build("BARRACKS", "bootstrap");
  if (v.populationCapacity - v.populationUsed < Math.max(20, v.populationCapacity * 0.08) && level("FARM") < BUILDINGS.FARM.maxLevel)
    return build("FARM", "population");
  want = producer(10, "growth"); if (want) return want;
  if (level("HQ") < 10) return build("HQ", "growth");
  if (level("BARRACKS") < 7) return build("BARRACKS", "growth");
  if (level("WALL") < Math.round(1 + c.behavior.defensePreference * 3)) return build("WALL", "defense");
  if (level("MARKET") < 1) return build("MARKET", "logistics");
  const matureProduction = Math.round(15 + 4 * c.behavior.economyFocus);
  want = producer(matureProduction, "industry"); if (want) return want;
  if (!capital) {
    if (level("BARRACKS") < Math.round(10 + c.behavior.offensePreference * 5)) return build("BARRACKS", "military");
    if (level("MARKET") < Math.round(2 + c.behavior.logisticsPreference * 5)) return build("MARKET", "logistics");
    if (level("WALL") < Math.round(3 + c.behavior.defensePreference * 7)) return build("WALL", "defense");
    if (level("WAREHOUSE") < 18) return build("WAREHOUSE", "supply");
    return null;
  }
  if (level("HQ") < 20) return build("HQ", "academy-prerequisites");
  if (level("BARRACKS") < 15) return build("BARRACKS", "academy-prerequisites");
  if (level("ACADEMY") < 1) return build("ACADEMY", "academy");
  // Do not mint endlessly while a living noble is waiting for its army/target.
  if (c.behavior.expansion <= 0.1 || c.behavior.militaryComposition.NOBLE === 0) return null;
  const desiredNobles = Math.max(1, Math.min(4, Math.ceil(o.villageCount * c.behavior.expansion * Math.max(0.25, c.behavior.militaryComposition.NOBLE))));
  if (o.player.livingNobles >= desiredNobles) return null;
  if (o.player.coinsMinted <= o.player.livingNobles) return { kind: "MINT", stage: "coin" };
  if (v.populationCapacity - v.populationUsed < UNITS.NOBLE.pop && level("FARM") < BUILDINGS.FARM.maxLevel)
    return build("FARM", "noble-population");
  return { kind: "TRAIN", stage: "noble" };
}

function goalCost(v: ObservedVillage, wanted: Wanted): Resources {
  if (wanted.kind === "MINT") return scaledCost(COIN_COST, v.rules.coinCost);
  if (wanted.kind === "TRAIN") return scaledCost(UNITS.NOBLE.cost, v.rules.trainCost);
  return scaledCost(buildCostFor(wanted.type!, projectedLevel(v, wanted.type!) + 1), v.rules.buildCost);
}

/** Resolve actual, not queued, prerequisites. Preparing queues can satisfy the
 * long-term stage but are never mistaken for currently usable buildings. */
function resolveWanted(v: ObservedVillage, wanted: Wanted): { wanted: Wanted; waiting?: string } {
  let current = wanted;
  for (let depth = 0; depth < 12; depth++) {
    if (current.kind !== "BUILD" && v.buildings.ACADEMY < 1)
      return { wanted: current, waiting: "academy-under-construction" };
    if (current.kind === "BUILD") {
      const missing = Object.entries(BUILDINGS[current.type!].requires).find(([t, n]) => v.buildings[t as BuildingType] < n!);
      if (missing) {
        const [type, required] = missing as [BuildingType, number];
        if (projectedLevel(v, type) >= required) return { wanted: current, waiting: `prerequisite-queued:${type}` };
        current = { kind: "BUILD", type, stage: current.stage }; continue;
      }
    }
    const cost = goalCost(v, current);
    if (Math.max(...RESOURCE_KEYS.map(k => cost[k])) > v.warehouseCapacity) {
      if (projectedLevel(v, "WAREHOUSE") > v.buildings.WAREHOUSE)
        return { wanted: current, waiting: "warehouse-under-construction" };
      if (v.buildings.WAREHOUSE >= BUILDINGS.WAREHOUSE.maxLevel)
        return { wanted: current, waiting: "cost-exceeds-maximum-storage" };
      if (current.kind === "BUILD" && current.type === "WAREHOUSE")
        return { wanted: current, waiting: "warehouse-upgrade-exceeds-storage" };
      current = { kind: "BUILD", type: "WAREHOUSE", stage: `${wanted.stage}-storage` }; continue;
    }
    return { wanted: current };
  }
  return { wanted: current, waiting: "prerequisite-cycle" };
}

function goalProgress(v: ObservedVillage, cost: Resources) {
  return RESOURCE_KEYS.reduce((sum, key) => sum + Math.min(cost[key], v[key]), 0);
}

export function planEconomy(o: BotObservation, c: BotConfig, state: BotState, _sequence: number): CapabilityPlan {
  const at = o.at.getTime();
  const next = { ...state };
  const priorGoals = ownObject(state.economyGoals);
  // Records expire independently of bounded observation pages, including villages
  // which were conquered away and can no longer be observed privately.
  const goals: Record<string, Json> = {};
  for (const [id, value] of Object.entries(priorGoals)) {
    const expiresAt = ownObject(value).expiresAt;
    if (typeof expiresAt === "string" && Date.parse(expiresAt) > at) goals[id] = value;
  }
  const oldCapital = typeof state.capitalVillageId === "string" ? state.capitalVillageId : null;
  const seenCapital = o.villages.find(v => v.id === oldCapital);
  const missingPages = seenCapital ? 0 : (typeof state.capitalMissingPages === "number" ? state.capitalMissingPages : 0) + 1;
  const pageCycle = Math.ceil(o.villageCount / Math.max(1, o.villages.length)) + 1;
  const knownLost = o.targets.some(v => v.id === oldCapital && v.playerId !== o.player.id) ||
    (!seenCapital && o.villages.length >= o.villageCount);
  const capitalSeen = seenCapital ? at : typeof state.capitalLastSeenAt === "number" ? state.capitalLastSeenAt : 0;
  const capital = oldCapital && !knownLost && missingPages < pageCycle && at - capitalSeen < 7 * 86400_000 ? oldCapital : [...o.villages]
    .sort((a, b) => b.buildings.ACADEMY - a.buildings.ACADEMY || b.buildings.HQ - a.buildings.HQ || b.points - a.points || a.id.localeCompare(b.id))[0]?.id ?? null;
  next.capitalVillageId = capital;
  next.capitalLastSeenAt = o.villages.some(v => v.id === capital) ? at : capitalSeen;
  next.capitalMissingPages = capital !== oldCapital ? 0 : missingPages;
  const reservations: Record<string, Json> = {};
  const roles: Record<string, Json> = {};
  const candidates: Candidate[] = [];
  const waits: string[] = [];
  for (const v of o.villages) {
    roles[v.id] = v.id === capital ? "capital" : v.buildings.HQ < 10 ? "developing" :
      c.behavior.logisticsPreference > c.behavior.offensePreference ? "supplier" : "military";
    const raw = desiredGoal(v, o, c, v.id === capital);
    if (!raw) { delete goals[v.id]; reservations[v.id] = zeroResources() as unknown as Json; continue; }
    const resolved = resolveWanted(v, raw);
    const wanted = resolved.wanted;
    const cost = goalCost(v, wanted);
    const targetLevel = wanted.kind === "BUILD" ? projectedLevel(v, wanted.type!) + 1 :
      wanted.kind === "MINT" ? o.player.coinsMinted + 1 : o.player.livingNobles + 1;
    const key = `${wanted.kind}:${wanted.type ?? ""}:${targetLevel}`;
    const previous = ownObject(priorGoals[v.id]);
    const same = previous.key === key;
    const progress = goalProgress(v, cost);
    const growing = same && typeof previous.progress === "number" && progress > previous.progress;
    const waitHours = Math.max(...RESOURCE_KEYS.map(k => Math.max(0, cost[k] - v[k]) /
      Math.max(1, productionPerHour(v.buildings[PRODUCERS[k]], v.worldSpeed) * v.rules.production)));
    const ttl = Math.min(30 * 86400_000, Math.max(6 * 3600_000, waitHours * 3600_000 * (1.5 + c.behavior.patience)));
    const expired = same && (typeof previous.expiresAt !== "string" || Date.parse(previous.expiresAt) <= at);
    let waiting = resolved.waiting;
    if (!waiting && wanted.kind === "BUILD" && v.buildQueue.length >= v.rules.buildQueueSlots) waiting = "build-queue-full";
    if (!waiting && wanted.kind === "TRAIN" && (v.trainQueue.length >= (v.rules.trainingQueueLimit ?? 2))) waiting = "training-queue-full";
    if (!waiting && wanted.kind === "TRAIN" && v.populationUsed + UNITS.NOBLE.pop > v.populationCapacity) waiting = "population-capacity";
    if (!waiting && !canAfford(v, cost)) waiting = "saving-resources";
    const goal: Goal = { key, villageId: v.id, stage: wanted.stage, kind: wanted.kind,
      buildingType: wanted.type ?? null, targetLevel, cost,
      createdAt: same && !expired && typeof previous.createdAt === "string" ? previous.createdAt : o.at.toISOString(),
      expiresAt: same && !expired && typeof previous.expiresAt === "string" ? previous.expiresAt : new Date(at + ttl).toISOString(),
      lastProgressAt: growing || !same ? o.at.toISOString() : typeof previous.lastProgressAt === "string" ? previous.lastProgressAt : o.at.toISOString(),
      progress, status: waiting ?? "ready", renewals: same ? (typeof previous.renewals === "number" ? previous.renewals : 0) + (expired ? 1 : 0) : 0 };
    goals[v.id] = goal as unknown as Json;
    // Impossible costs must not hold the entire village economy hostage. Queue
    // waits still reserve their attainable goal so saving survives construction.
    reservations[v.id] = waiting?.includes("exceeds") || waiting === "prerequisite-cycle" ? zeroResources() as unknown as Json : cost as unknown as Json;
    if (waiting) { waits.push(`${v.id}:${wanted.stage}:${waiting}${expired ? ":replanned-expired-goal" : ""}`); continue; }
    const intent: BotIntent = wanted.kind === "BUILD" ? { kind: "BUILD", villageId: v.id, buildingType: wanted.type! } :
      wanted.kind === "MINT" ? { kind: "MINT", villageId: v.id } : { kind: "TRAIN", villageId: v.id, unitType: "NOBLE", count: 1 };
    intent.reason = `${wanted.stage}: ${key}`;
    const urgent = wanted.stage === "recovery" || wanted.stage === "population";
    const score = urgent ? 105 : wanted.kind !== "BUILD" || wanted.type === "ACADEMY" ? 96 + c.behavior.weights.expansion :
      65 + c.behavior.weights.economy * 2 + c.behavior.infrastructurePreference * 5;
    candidates.push({ intent, score, cost, villageId: v.id, fulfillsGoal: true });
  }
  next.economyGoals = goals; next.economyReservations = reservations; next.villageRoles = roles;
  next.villageCursor = o.nextVillageCursor;
  return { candidates, state: next, waitReason: waits.slice(0, 5).join("; ") || undefined };
}

/** Storage thresholds are derived from the real costs (baseline Academy 17,
 * coin 18, noble 21), including custom rules, never hard-coded as bot bonuses. */
export function storageLevelFor(cost: Resources, multiplier = 1): number | null {
  for (let level = 1; level <= BUILDINGS.WAREHOUSE.maxLevel; level++)
    if (Math.floor(warehouseCapacity(level) * multiplier) >= Math.max(cost.wood, cost.clay, cost.iron)) return level;
  return null;
}
