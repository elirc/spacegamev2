import { BUILDINGS, COIN_COST, UNITS, buildCostFor, unitCost, type BotConfig, type Resources } from "@warband/shared";
import type { BotObservation, ObservedVillage } from "./observation-types";
import type { BotIntent, BotPlan, BotState } from "./types";
import { RESOURCE_KEYS, canAfford, planEconomy, projectedLevel, reservationFor, scaledCost } from "./capabilities/economy";
import { planLogistics } from "./capabilities/logistics";
import { planMilitary } from "./capabilities/military";
import { planCooperation } from "./capabilities/cooperation";
import type { Candidate } from "./capabilities/types";
import { readCampaigns } from "./capabilities/campaigns";

/** Bounded personality influence; emergencies retain a separate priority tier. */
export function strategyAdjustment(candidate: Candidate, c: BotConfig): number {
  const i = candidate.intent;
  let category: keyof BotConfig["behavior"]["weights"] | undefined;
  let spending: keyof BotConfig["behavior"]["spending"] | undefined;
  if (i.kind === "BUILD") {
    category = i.buildingType === "WALL" ? "defense" : i.buildingType === "MARKET" ? "logistics" : i.buildingType === "ACADEMY" ? "expansion" : "economy";
    spending = "economy";
  } else if (i.kind === "MINT" || (i.kind === "TRAIN" && i.unitType === "NOBLE")) {
    category = "expansion"; spending = "economy";
  } else if (i.kind === "TRAIN") {
    category = i.unitType === "SCOUT" ? "scouting" : "military"; spending = "military";
  } else if (i.kind === "COMMAND") {
    category = i.commandKind === "SUPPORT" ? "defense" : i.commandKind === "SCOUT" ? "scouting" : (i.units.NOBLE ?? 0) > 0 ? "expansion" : "military";
  } else if (i.kind === "RECALL_SUPPORT") category = "defense";
  else if (["SEND_RESOURCES", "CREATE_OFFER", "ACCEPT_OFFER", "CANCEL_OFFER"].includes(i.kind)) {
    category = "logistics"; spending = "logistics";
  }
  const baseline = { economy: 5, military: 4, defense: 5, scouting: 3, logistics: 3, expansion: 4 };
  const shares = { economy: 0.5, military: 0.4, logistics: 0.1 };
  return (category ? 4 * (c.behavior.weights[category] - baseline[category]) : 0) +
    (spending ? 15 * (c.behavior.spending[spending] - shares[spending]) : 0);
}

/** Named streams avoid decision changes merely because another capability
 * added a random draw. Noise never makes an illegal candidate eligible. */
export function plannerDraw(seed: string, sequence: number, key: string): number {
  let hash = 2166136261;
  for (const ch of `${seed}:planner:${sequence}:${key}`) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  hash ^= hash >>> 16; hash = Math.imul(hash, 0x85ebca6b); hash ^= hash >>> 13;
  return (hash >>> 0) / 0x100000000;
}
function originId(intent: BotIntent): string | undefined {
  return "villageId" in intent ? intent.villageId : "originVillageId" in intent ? intent.originVillageId : undefined;
}
function actionCost(intent: BotIntent, v: ObservedVillage, o: BotObservation): Resources | undefined {
  switch (intent.kind) {
    case "BUILD": return scaledCost(buildCostFor(intent.buildingType, projectedLevel(v, intent.buildingType) + 1), v.rules.buildCost);
    case "TRAIN": return scaledCost(unitCost({ [intent.unitType]: intent.count }), v.rules.trainCost);
    case "MINT": return scaledCost(COIN_COST, v.rules.coinCost);
    case "SEND_RESOURCES": return { wood: intent.wood, clay: intent.clay, iron: intent.iron };
    case "CREATE_OFFER": return intent.offer;
    case "ACCEPT_OFFER": {
      const offer = o.marketOffers.find(item => item.id === intent.offerId);
      return offer ? { wood: offer.askWood, clay: offer.askClay, iron: offer.askIron } : undefined;
    }
    default: return undefined;
  }
}

function eligible(candidate: Candidate, o: BotObservation, c: BotConfig, state: BotState): boolean {
  if (!Number.isFinite(candidate.score) || candidate.score <= 0) return false;
  const intent = candidate.intent;
  const id = originId(intent) ?? candidate.villageId;
  const v = o.villages.find(item => item.id === id);
  if (id && (!v || v.playerId !== o.player.id)) return false;
  if (!v) return !["BUILD", "TRAIN", "MINT", "COMMAND", "SEND_RESOURCES", "CREATE_OFFER", "ACCEPT_OFFER"].includes(intent.kind);
  if (intent.kind === "BUILD") {
    if (projectedLevel(v, intent.buildingType) >= BUILDINGS[intent.buildingType].maxLevel || v.buildQueue.length >= v.rules.buildQueueSlots) return false;
    if (Object.entries(BUILDINGS[intent.buildingType].requires).some(([type, level]) => v.buildings[type as keyof typeof v.buildings] < level!)) return false;
  }
  if (intent.kind === "TRAIN") {
    if (!Number.isSafeInteger(intent.count) || intent.count < 1 || intent.count > 10000 ||
      v.buildings.BARRACKS < UNITS[intent.unitType].requiresBarracks ||
      v.populationUsed + UNITS[intent.unitType].pop * intent.count > v.populationCapacity ||
      (v.rules.trainingQueueLimit !== null && v.trainQueue.length >= v.rules.trainingQueueLimit)) return false;
    if (intent.unitType === "NOBLE" && (v.buildings.ACADEMY < 1 || o.player.livingNobles + intent.count > o.player.coinsMinted)) return false;
  }
  if (intent.kind === "MINT" && v.buildings.ACADEMY < 1) return false;
  if (intent.kind === "COMMAND") {
    const counts = Object.entries(intent.units);
    if (!counts.some(([, count]) => count! > 0) || counts.some(([type, count]) =>
      !Number.isSafeInteger(count) || count! < 0 || count! > (v.units[type as keyof typeof v.units] ?? 0))) return false;
  }
  const cost = actionCost(intent, v, o) ?? candidate.cost;
  if (!cost) return true;
  if (!canAfford(v, cost)) return false;
  if (candidate.fulfillsGoal) return true;
  const reserved = reservationFor(state, v.id);
  if (candidate.priority !== "urgent" && RESOURCE_KEYS.some(k => v[k] - cost[k] < Math.min(v[k], reserved[k]))) return false;
  if (intent.kind === "TRAIN") {
    const spendingTotal = Object.values(c.behavior.spending).reduce((sum, weight) => sum + weight, 0);
    const share = c.behavior.spending.military / Math.max(0.001, spendingTotal);
    const limit = candidate.priority === "urgent" ? 1 - c.behavior.reserves * 0.5 : share * (1 - c.behavior.reserves);
    if (RESOURCE_KEYS.some(k => cost[k] > Math.max(0, v[k] - (candidate.priority === "urgent" ? 0 : reserved[k])) * limit)) return false;
  }
  return true;
}

/** One action is deliberately committed per snapshot. It fits every configured
 * positive action cap and cannot double-spend resources, units, merchants or a
 * global noble allowance across independently proposed capabilities. */
export function planBot(observation: BotObservation, config: BotConfig, state: BotState, sequence: number): BotPlan {
  if (config.activity.paused || observation.world.status === "ARCHIVED")
    return { intents: [], state: { ...state }, waitReason: config.activity.paused ? "paused" : "world-not-running" };
  const economy = planEconomy(observation, config, state, sequence);
  const military = planMilitary(observation, config, economy.state, sequence);
  const logistics = planLogistics(observation, config, military.state, sequence);
  const cooperation = planCooperation(observation, config, logistics.state, sequence);
  const next = { ...cooperation.state };
  const candidates = [...economy.candidates, ...military.candidates, ...logistics.candidates, ...cooperation.candidates]
    .filter(candidate => eligible(candidate, observation, config, next));
  const history = state.villageLastAction && typeof state.villageLastAction === "object" && !Array.isArray(state.villageLastAction)
    ? { ...state.villageLastAction } : {};
  const scored = candidates.map(candidate => {
    const key = JSON.stringify(candidate.intent);
    const village = originId(candidate.intent) ?? candidate.villageId;
    // Remember every village: a last-village-only bonus alternates the first two
    // ids forever and starves later colonies. Aging remains bounded by 24 points.
    const last = village ? history[village] : undefined;
    const fairness = village ? typeof last === "number" ? Math.min(24, Math.max(0, sequence - last) * 2) : 24 : 0;
    // Cheap nearby raids can return between every decision and otherwise beat
    // a ready development goal forever. Age only affordable goal candidates;
    // emergencies still win the separate priority tier and no resource is free.
    const goals = next.economyGoals as Record<string, { createdAt?: string }> | undefined;
    const createdAt = village && goals?.[village]?.createdAt;
    const goalAge = candidate.fulfillsGoal && createdAt ? Math.min(80,
      Math.max(0, observation.at.getTime() - Date.parse(createdAt)) / (config.activity.intervalSeconds * 1000) * 2) : 0;
    return { candidate, key, score: candidate.score + strategyAdjustment(candidate, config) + fairness + goalAge +
      (plannerDraw(config.randomness.seed, sequence, key) * 2 - 1) * 3 * config.randomness.intensity };
  }).sort((a, b) => Number(b.candidate.priority === "urgent") - Number(a.candidate.priority === "urgent") || b.score - a.score || a.key.localeCompare(b.key));
  const chosen = config.activity.maxActionsPerDecision > 0 ? scored[0]?.candidate : undefined;
  if (chosen) {
    if (chosen.campaign) next.militaryCampaigns = [...readCampaigns(next)
      .filter(c => c.originId !== chosen.campaign!.originId || c.stage === "captured"), chosen.campaign].slice(-50) as unknown as BotState[string];
    next.lastActionVillageId = originId(chosen.intent) ?? chosen.villageId ?? null;
    if (typeof next.lastActionVillageId === "string") history[next.lastActionVillageId] = sequence;
    next.villageLastAction = Object.fromEntries(Object.entries(history)
      .filter(([, value]) => typeof value === "number").sort((a, b) => Number(b[1]) - Number(a[1])).slice(0, 200));
    next.lastDecision = { sequence, at: observation.at.toISOString(), action: chosen.intent.kind,
      reason: chosen.intent.reason ?? "highest viable utility", candidates: candidates.length };
    return { intents: [chosen.intent], state: next };
  }
  const reason = economy.waitReason || military.waitReason || (observation.villages.length ? "no-viable-action" : "no-owned-villages");
  next.lastDecision = { sequence, at: observation.at.toISOString(), action: "WAIT", reason, candidates: 0 };
  return { intents: [], state: next, waitReason: reason };
}
