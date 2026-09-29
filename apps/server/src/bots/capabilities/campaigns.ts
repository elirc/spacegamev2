import { resolveBattle, totalPop, UNIT_TYPES, type BotConfig, type UnitCounts } from "@warband/shared";
import type { BotObservation, ObservedVillage, PublicVillage, TargetIntel } from "../observe";
import type { BotState, Json } from "../types";

export interface MilitaryCampaign {
  targetId: string; originId: string; targetPlayerId: string | null;
  stage: "scouting" | "assembling" | "marching" | "returning" | "captured";
  lastReportId: string | null; updatedAt: string;
}
export function readCampaigns(state: BotState): MilitaryCampaign[] {
  if (!Array.isArray(state.militaryCampaigns)) return [];
  return state.militaryCampaigns.filter((row): row is Json & MilitaryCampaign => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    return typeof row.targetId === "string" && typeof row.originId === "string" &&
      (row.targetPlayerId === null || typeof row.targetPlayerId === "string") &&
      ["scouting", "assembling", "marching", "returning", "captured"].includes(String(row.stage)) &&
      typeof row.updatedAt === "string" && (row.lastReportId === null || typeof row.lastReportId === "string");
  }).slice(0, 50) as MilitaryCampaign[];
}

export function legalMilitaryTarget(target: PublicVillage, observation: BotObservation, config: BotConfig): boolean {
  if (target.playerId === observation.player.id || (observation.player.allianceId && target.allianceId === observation.player.allianceId)) return false;
  const category = !target.playerId ? "neutral" : target.isBot ? "bot" : "human";
  if (!config.engagement.targetClasses.includes(category) || target.canEngage === false) return false;
  // Human consent/grace is supplied as an eligibility boolean by the observer.
  if (category === "human" && target.canEngage !== true) return false;
  return true;
}

export function freshIntel(intel: TargetIntel | undefined, observation: BotObservation, config: BotConfig): intel is TargetIntel & { units: UnitCounts } {
  if (!intel?.units || intel.buildings?.WALL === undefined) return false;
  const elapsedHours = Math.max(0, (observation.at.getTime() - intel.observedAt.getTime()) / 3_600_000);
  return intel.confidence >= 0.65 + 0.2 * (1 - config.behavior.riskTolerance) && elapsedHours <= 3;
}

/** Never mixes foreign stationed support into the force available to launch. */
export function attackForce(village: ObservedVillage, config: BotConfig, conquest: boolean): UnitCounts {
  const force: UnitCounts = {};
  for (const type of UNIT_TYPES) {
    if (type === "SCOUT" || type === "NOBLE") continue;
    const count = village.units[type] ?? 0;
    const reserve = Math.max(config.behavior.reserves, type === "SPEAR" || type === "SWORD" ? 0.6 : 0.1);
    const available = Math.max(0, count - Math.ceil(count * reserve));
    if (available > 0) force[type] = available;
  }
  if (conquest && (village.units.NOBLE ?? 0) >= 1) force.NOBLE = 1;
  return force;
}

/** Worst luck and bounded unknown bot defenses make this an intentionally cautious estimate. */
export function safeBattle(force: UnitCounts, intel: TargetIntel, target: PublicVillage, village: ObservedVillage, config: BotConfig, conquest: boolean) {
  if (!intel.units || intel.buildings?.WALL === undefined || totalPop(force) <= 0) return false;
  const defenders: UnitCounts = {};
  const uncertainty = 1 + (1 - intel.confidence);
  const defenseMultiplier = target.isBot ? 2 : 1;
  for (const type of UNIT_TYPES) {
    if ((intel.units[type] ?? 0) > 0) defenders[type] = Math.ceil(intel.units[type]! * uncertainty);
  }
  const battle = resolveBattle(force, defenders, intel.buildings.WALL, -0.15,
    { attack: village.rules.combatAttack, defenderStacks: [{ units: defenders, defense: defenseMultiplier }] });
  if (!battle.attackerWon) return false;
  if (totalPop(battle.attackerLosses) / Math.max(1, totalPop(force)) > config.behavior.maxLossFraction) return false;
  if (conquest && (battle.attackerSurvivors.NOBLE ?? 0) < 1) return false;
  return true;
}

/** State advances from observed commitments, never from an unselected proposal. */
export function reconcileCampaigns(observation: BotObservation, config: BotConfig, state: BotState): MilitaryCampaign[] {
  const targets = new Map(observation.targets.map(v => [v.id, v]));
  const own = new Set(observation.villages.map(v => v.id));
  const campaigns: MilitaryCampaign[] = [];
  for (const old of readCampaigns(state)) {
    const target = targets.get(old.targetId);
    const intel = observation.intel.find(i => i.villageId === old.targetId);
    const village = observation.villages.find(v => v.id === old.originId);
    if (!village && observation.villages.length >= observation.villageCount) continue;
    const campaign = { ...old };
    if (own.has(old.targetId) || target?.playerId === observation.player.id) {
      campaign.stage = "captured";
    } else if (target && (!legalMilitaryTarget(target, observation, config) || target.playerId !== old.targetPlayerId)) {
      continue;
    } else if (village) {
      const outbound = village.marching.find(c => c.targetVillageId === old.targetId && c.kind !== "RETURN");
      const returning = village.marching.find(c => c.originVillageId === old.targetId && c.kind === "RETURN");
      campaign.stage = outbound ? (outbound.kind === "SCOUT" ? "scouting" : "marching") : returning ? "returning" : "assembling";
    }
    if (intel) campaign.lastReportId = intel.reportId;
    if (campaign.stage !== old.stage || campaign.lastReportId !== old.lastReportId) campaign.updatedAt = observation.at.toISOString();
    // Keep captured colonies long enough to reinforce, then let normal defense own them.
    if (campaign.stage === "captured" && observation.at.getTime() - new Date(campaign.updatedAt).getTime() > 86_400_000) continue;
    if (campaign.stage === "assembling" && observation.at.getTime() - Date.parse(campaign.updatedAt) >
      (1 + config.behavior.patience * 6) * 86_400_000) continue;
    campaigns.push(campaign);
  }
  return campaigns;
}
