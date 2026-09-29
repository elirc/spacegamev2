import { UNIT_TYPES, UNITS, unitCost, trainTimeSec, type BotConfig, type Resources, type UnitCounts, type UnitType } from "@warband/shared";
import type { BotObservation, ObservedVillage } from "../observe";
import type { BotState, Json } from "../types";
import type { Candidate, CapabilityPlan } from "./types";
import { attackForce, freshIntel, legalMilitaryTarget, reconcileCampaigns, safeBattle, type MilitaryCampaign } from "./campaigns";
import { defenseCandidates } from "./defense";
import { reservationFor, RESOURCE_KEYS } from "./economy";

function costFor(type: UnitType, count: number, village: ObservedVillage): Resources {
  const base = unitCost({ [type]: count });
  return { wood: Math.ceil(base.wood * village.rules.trainCost), clay: Math.ceil(base.clay * village.rules.trainCost), iron: Math.ceil(base.iron * village.rules.trainCost) };
}

function recruitment(village: ObservedVillage, observation: BotObservation, config: BotConfig, state: BotState): Candidate[] {
  const threatened = observation.incoming.some(c => c.targetVillageId === village.id && c.kind === "ATTACK");
  const queueLimit = Math.min(2, village.rules.trainingQueueLimit ?? 2);
  if (village.trainQueue.length >= queueLimit || village.buildings.BARRACKS < 1) return [];
  const queueEnd = village.trainQueue.at(-1)?.completesAt;
  if (queueEnd && queueEnd.getTime() - observation.at.getTime() > 30 * 60_000 / observation.world.speed) return [];
  const owned: UnitCounts = { ...village.units };
  const add = (type: string, count: number) => { owned[type as UnitType] = (owned[type as UnitType] ?? 0) + count; };
  for (const stack of village.supportSent) add(stack.unitType, stack.count);
  for (const march of village.marching) for (const stack of march.units) add(stack.unitType, stack.count);
  for (const item of village.trainQueue) add(item.unitType, item.count);
  const candidates: Candidate[] = [];
  const composition = config.behavior.militaryComposition;
  const weightSum = UNIT_TYPES.filter(t => t !== "NOBLE").reduce((sum, t) => sum + composition[t], 0);
  const desiredPop = Math.min(village.populationCapacity * 0.6, Math.max(60, village.points * (0.3 + config.behavior.aggression)));
  for (const type of UNIT_TYPES) {
    if (type === "NOBLE" || village.buildings.BARRACKS < UNITS[type].requiresBarracks) continue;
    const desired = type === "SCOUT" ? (composition.SCOUT > 0 && config.engagement.targetClasses.length ? Math.ceil(2 * composition.SCOUT) : 0) : Math.ceil(desiredPop * composition[type] / Math.max(1, weightSum) / UNITS[type].pop);
    const deficit = desired - (owned[type] ?? 0);
    if (deficit <= 0) continue;
    const single = costFor(type, 1, village);
    let count = Math.min(20, deficit, Math.floor((village.populationCapacity - village.populationUsed) / UNITS[type].pop),
      ...(["wood", "clay", "iron"] as const).map(r => Math.floor(village[r] * (1 - config.behavior.reserves) / single[r])));
    if (count < 1) continue;
    // Exact aggregate ceil prices can differ from a multiple of the one-unit price.
    while (count > 0 && (["wood", "clay", "iron"] as const).some(r => costFor(type, count, village)[r] > village[r] * (1 - config.behavior.reserves))) count--;
    if (count < 1) continue;
    const defensive = type === "SPEAR" || type === "SWORD";
    const earliestAttack = observation.incoming.filter(c => c.kind === "ATTACK" && c.targetVillageId === village.id)
      .reduce((first, c) => Math.min(first, c.arrivesAt.getTime()), Infinity);
    const readyAt = Math.max(observation.at.getTime(), queueEnd?.getTime() ?? 0) +
      Math.max(1, trainTimeSec(UNITS[type].baseTrainSec, count, village.buildings.BARRACKS, observation.world.speed * village.rules.recruitment)) * 1000;
    const emergency = threatened && defensive && readyAt < earliestAttack;
    const reserved = reservationFor(state, village.id);
    const share = config.behavior.spending.military / Math.max(0.001, Object.values(config.behavior.spending).reduce((sum, n) => sum + n, 0));
    const limit = emergency ? 1 - config.behavior.reserves * 0.5 : share * (1 - config.behavior.reserves);
    // Fit the batch to spendable surplus instead of proposing 20 units forever
    // when the reservation and spending share only allow a smaller batch.
    while (count > 0 && RESOURCE_KEYS.some(k => costFor(type, count, village)[k] >
      Math.max(0, village[k] - (emergency ? 0 : reserved[k])) * limit)) count--;
    if (count < 1) continue;
    candidates.push({ villageId: village.id, cost: costFor(type, count, village),
      score: emergency ? 120 : type === "SCOUT" && (owned.SCOUT ?? 0) === 0 ? 65 :
        35 + 20 * (defensive ? config.behavior.defensePreference : config.behavior.offensePreference) + 10 * deficit / Math.max(1, desired),
      priority: emergency ? "urgent" : "normal",
      intent: { kind: "TRAIN", villageId: village.id, unitType: type, count,
        reason: emergency ? "Recruit defenders before a visible incoming attack arrives" : `Recruit ${type} toward the configured army composition` } });
  }
  return candidates;
}

export function planMilitary(observation: BotObservation, config: BotConfig, state: BotState, sequence: number): CapabilityPlan {
  const campaigns = reconcileCampaigns(observation, config, state);
  const candidates = defenseCandidates(observation, config, campaigns);
  let waitReason: string | undefined;
  const threatened = new Set(observation.incoming.filter(c => c.kind === "ATTACK").map(c => c.targetVillageId));
  const allMarches = observation.villages.flatMap(v => v.marching);
  for (const village of observation.villages) {
    candidates.push(...recruitment(village, observation, config, state));
    if (threatened.has(village.id)) continue;
    const active = campaigns.find(c => c.originId === village.id && c.stage !== "captured");
    if (active && ["marching", "returning", "scouting"].includes(active.stage)) {
      waitReason = "Waiting for committed campaign troops and reports";
      continue;
    }
    const targets = observation.targets.filter(t => legalMilitaryTarget(t, observation, config) && (!active || t.id === active.targetId)).sort((a, b) => {
      const activeA = a.id === active?.targetId ? -1 : 0;
      const activeB = b.id === active?.targetId ? -1 : 0;
      const distance = (target: typeof a) => Math.hypot(village.x - target.x, village.y - target.y);
      const retaliating = (target: typeof a) => observation.incoming.some(threat => threat.kind === "ATTACK" && threat.origin?.id === target.id);
      return activeA - activeB || distance(a) / (1 + 4 * config.behavior.retaliation * Number(retaliating(a))) -
        distance(b) / (1 + 4 * config.behavior.retaliation * Number(retaliating(b))) || a.id.localeCompare(b.id);
    }).slice(0, 12);
    for (const target of targets) {
      if (allMarches.some(c => (c.targetVillageId === target.id && c.kind !== "RETURN") || (c.originVillageId === target.id && c.kind === "RETURN"))) continue;
      const intel = observation.intel.find(i => i.villageId === target.id);
      const conquest = config.behavior.expansion > 0.1 && (village.units.NOBLE ?? 0) > 0;
      const campaign: MilitaryCampaign | undefined = conquest || active?.targetId === target.id ? {
          targetId: target.id, originId: village.id, targetPlayerId: target.playerId, stage: "assembling",
          lastReportId: intel?.reportId ?? null, updatedAt: observation.at.toISOString(),
        } : undefined;
      if (!freshIntel(intel, observation, config)) {
        if ((village.units.SCOUT ?? 0) < 1 || allMarches.some(c => c.kind === "SCOUT" && c.originVillageId === village.id)) {
          waitReason = "Need a scout and fresh target intelligence before committing an army";
          continue;
        }
        candidates.push({ villageId: village.id, campaign, score: conquest ? 69 : 40 + config.behavior.aggression * 15,
          intent: { kind: "COMMAND", commandKind: "SCOUT", originVillageId: village.id, targetVillageId: target.id,
            targetPlayerId: target.playerId, units: { SCOUT: 1 }, reason: "Refresh target intelligence before deciding whether combat is safe" } });
        break;
      }
      if (target.playerId && (observation.player.points ?? 0) < 500 && observation.player.protectionUntil.getTime() > observation.at.getTime()) {
        waitReason = "Developing under beginner protection";
        continue;
      }
      if (!conquest && config.behavior.aggression <= 0.05) continue;
      const force = attackForce(village, config, conquest);
      if (!safeBattle(force, intel, target, village, config, conquest)) {
        waitReason = conquest ? "Assembling a force that can win while preserving a noble" : "Known defenses exceed the configured loss budget";
        // Avoid replacing a persistent conquest target just because its first force is too small.
        if (conquest || active?.targetId === target.id) break;
        continue;
      }
      candidates.push({ villageId: village.id, campaign, score: conquest ? 70 : 45 + 20 * config.behavior.aggression,
        intent: { kind: "COMMAND", commandKind: "ATTACK", originVillageId: village.id, targetVillageId: target.id,
          targetPlayerId: target.playerId, units: force,
          reason: conquest ? "Continue the loyalty campaign with a noble expected to survive" : "Raid a scouted target within the configured loss budget" } });
      break;
    }
  }
  // Sequence is deliberately not used as randomness: identical snapshots/configuration
  // produce identical strategic proposals even after a retried worker lease.
  void sequence;
  return { candidates, state: { ...state, militaryCampaigns: campaigns as unknown as Json }, waitReason };
}
