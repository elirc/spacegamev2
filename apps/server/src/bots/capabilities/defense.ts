import { slowestSpeed, totalPop, travelTimeMs, type BotConfig, type UnitCounts } from "@warband/shared";
import type { BotObservation, ObservedVillage, VillageSummary } from "../observe";
import type { Candidate } from "./types";
import type { MilitaryCampaign } from "./campaigns";

function supportForce(village: ObservedVillage, config: BotConfig): UnitCounts {
  const units: UnitCounts = {};
  for (const type of ["SPEAR", "SWORD", "LIGHT_CAV"] as const) {
    const home = village.units[type] ?? 0;
    const send = Math.floor(home * Math.min(0.5, 1 - config.behavior.reserves));
    if (send > 0) units[type] = send;
  }
  return units;
}

export function defenseCandidates(observation: BotObservation, config: BotConfig, campaigns: MilitaryCampaign[]): Candidate[] {
  const candidates: Candidate[] = [];
  const threatened = new Set(observation.incoming.filter(c => c.kind === "ATTACK").map(c => c.targetVillageId));
  const threats = [...observation.incoming.filter(c => c.kind === "ATTACK"),
    ...(config.engagement.alliances && observation.world.alliancesAllowed !== false && observation.player.allianceId &&
      observation.alliance?.id === observation.player.allianceId && config.behavior.cooperation > 0.2 ? observation.alliedIncoming : [])];
  const needs = new Map<string, { target: VillageSummary; deadline?: Date; urgent: boolean }>();
  for (const threat of threats) {
    const prior = needs.get(threat.targetVillageId);
    if (!prior?.deadline || prior.deadline > threat.arrivesAt) needs.set(threat.targetVillageId, { target: threat.target, deadline: threat.arrivesAt, urgent: true });
  }
  for (const village of observation.villages) {
    if (village.loyalty < 80 && totalPop(village.units) < 50 && !needs.has(village.id)) {
      needs.set(village.id, { target: village, urgent: false });
    }
  }
  for (const campaign of campaigns.filter(c => c.stage === "captured")) {
    const target = observation.targets.find(t => t.id === campaign.targetId && t.playerId === observation.player.id);
    if (target && !needs.has(target.id) && !observation.villages.some(v => v.id === target.id && totalPop(v.units) >= 50)) {
      needs.set(target.id, { target, urgent: false });
    }
  }
  for (const need of needs.values()) {
    const alreadySupported = observation.villages.some(v => v.marching.some(c => c.kind === "SUPPORT" && c.targetVillageId === need.target.id) ||
      v.supportSent.some(s => s.villageId === need.target.id && s.count > 0));
    if (alreadySupported) continue;
    for (const donor of observation.villages) {
      if (donor.id === need.target.id || threatened.has(donor.id)) continue;
      const units = supportForce(donor, config);
      if (totalPop(units) < 5) continue;
      const travelMs = travelTimeMs(donor, need.target, slowestSpeed(units), observation.world.speed * donor.rules.armyMovement);
      if (need.deadline && observation.at.getTime() + travelMs + 1000 >= need.deadline.getTime()) continue;
      candidates.push({ score: need.urgent ? 120 : 68, priority: need.urgent ? "urgent" : "normal", villageId: donor.id,
        intent: { kind: "COMMAND", commandKind: "SUPPORT", originVillageId: donor.id, targetVillageId: need.target.id,
          units, reason: need.urgent ? "Reinforce a visible attack before arrival while retaining home reserves" : "Garrison a newly captured village" } });
    }
  }
  for (const home of observation.villages) {
    const hosts = new Set(home.supportSent.filter(s => s.count > 0).map(s => s.villageId));
    for (const hostId of hosts) {
      const host = observation.targets.find(t => t.id === hostId);
      const stranded = host && host.playerId !== observation.player.id &&
        (!observation.player.allianceId || host.allianceId !== observation.player.allianceId);
      const recalled: UnitCounts = {};
      for (const stack of home.supportSent.filter(s => s.villageId === hostId)) {
        recalled[stack.unitType as keyof UnitCounts] = (recalled[stack.unitType as keyof UnitCounts] ?? 0) + stack.count;
      }
      const defendHome = threatened.has(home.id) && host && observation.incoming.some(c => c.kind === "ATTACK" && c.targetVillageId === home.id &&
        observation.at.getTime() + travelTimeMs(host, home, slowestSpeed(recalled), observation.world.speed * home.rules.armyMovement) < c.arrivesAt.getTime());
      if (!stranded && !defendHome) continue;
      candidates.push({ score: defendHome ? 120 : 58, priority: defendHome ? "urgent" : "normal", villageId: home.id,
        intent: { kind: "RECALL_SUPPORT", hostVillageId: hostId, originVillageId: home.id,
          reason: defendHome ? "Recall support in time to defend home" : "Recover support from a village no longer owned by an ally" } });
    }
  }
  return candidates;
}
