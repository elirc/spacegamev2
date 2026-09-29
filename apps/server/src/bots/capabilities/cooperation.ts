import { botRandom, merchantsNeeded, MERCHANT_SPEED_MIN_PER_TILE, productionPerHour, travelTimeMs,
  type BotConfig, type Resources } from "@warband/shared";
import type { BotObservation } from "../observation-types";
import type { BotState, Json } from "../types";
import { RESOURCE_KEYS, reservationFor } from "./economy";
import type { Candidate, CapabilityPlan } from "./types";

const HOUR = 3_600_000;
const MAX_MEMBERS = 40;
const total = (r: Resources) => r.wood + r.clay + r.iron;
const producer = { wood: "TIMBER", clay: "CLAY", iron: "IRON" } as const;
interface CooperationGoal {
  allianceId: string; targetId: string; sourceId: string; kind: "defend" | "trade"; since: string; expiresAt: string;
}
function previousGoals(state: BotState): CooperationGoal[] {
  return Array.isArray(state.cooperationGoals) ? state.cooperationGoals.filter((g): g is Json & CooperationGoal =>
    !!g && typeof g === "object" && !Array.isArray(g) && typeof g.allianceId === "string" &&
    typeof g.sourceId === "string" && typeof g.since === "string") as unknown as CooperationGoal[] : [];
}

/** Cooperation uses the same directory, applications, war room and public offers
 * available to a player. Identity never makes another computer an automatic ally. */
export function planCooperation(o: BotObservation, c: BotConfig, state: BotState, _sequence: number): CapabilityPlan {
  const next = { ...state };
  const candidates: Candidate[] = [];
  if (!c.engagement.alliances || o.world.alliancesAllowed === false || c.behavior.cooperation <= 0.2) {
    next.cooperationGoals = []; next.allianceSeekingSince = null;
    return { state: next, candidates };
  }
  const allianceId = o.player.allianceId;
  if (!allianceId || o.alliance?.id !== allianceId) {
    next.cooperationGoals = [];
    if (allianceId || (o.player.allianceJoinCooldownUntil && +o.player.allianceJoinCooldownUntil > +o.at)) {
      next.allianceSeekingSince = null;
      return { state: next, candidates, waitReason: "alliance-membership-cooldown" };
    }
    const directory = (o.nearbyAlliances ?? []).filter(a => a.members < MAX_MEMBERS);
    const invites = o.invites.filter(i => i.kind === "INVITE" && +i.expiresAt > +o.at && (i.alliance.members ?? 0) < MAX_MEMBERS &&
      !(o.nearbyAlliances ?? []).some(a => a.id === i.allianceId && a.members >= MAX_MEMBERS));
    if (invites.length) {
      const invite = [...invites].sort((a, b) => +a.expiresAt - +b.expiresAt || a.id.localeCompare(b.id))[0];
      candidates.push({ score: 88, intent: { kind: "ALLIANCE_ACCEPT", inviteId: invite.id, reason: "Accept a legitimate alliance invitation" } });
      return { state: next, candidates };
    }
    // Wait for an existing application rather than flooding directories or founding
    // an alliance while another leader is considering this player's request.
    if (o.invites.some(i => i.kind === "APPLICATION" && +i.expiresAt > +o.at)) return { state: next, candidates };
    const distance = (id: string) => Math.min(...o.targets.filter(t => t.allianceId === id)
      .flatMap(t => o.villages.map(v => Math.hypot(v.x - t.x, v.y - t.y))));
    directory.sort((a, b) => distance(a.id) - distance(b.id) ||
      botRandom(c.randomness.seed, `alliance:${a.id}`, 0) - botRandom(c.randomness.seed, `alliance:${b.id}`, 0));
    if (directory.length) {
      candidates.push({ score: 76, intent: { kind: "ALLIANCE_APPLY", allianceId: directory[0].id,
        reason: "Apply to a nearby public alliance with room for members" } });
      return { state: next, candidates };
    }
    const started = typeof state.allianceSeekingSince === "string" ? Date.parse(state.allianceSeekingSince) : NaN;
    next.allianceSeekingSince = Number.isFinite(started) ? state.allianceSeekingSince! : o.at.toISOString();
    const delay = (2 + 6 * botRandom(c.randomness.seed, "alliance-founding-delay", 0)) * HOUR;
    const neighbours = o.targets.some(t => t.playerId && t.playerId !== o.player.id && !t.allianceId);
    const createdRecently = o.player.lastAllianceCreatedAt && +o.at - +o.player.lastAllianceCreatedAt < 7 * 24 * HOUR;
    if (neighbours && c.behavior.cooperation >= 0.5 && !createdRecently && Number.isFinite(started) && +o.at - started >= delay) {
      // Per-player/day names avoid one global computer alliance and allow recovery
      // from a remote tag collision without privileged directory reads.
      const day = Math.floor(+o.at / (24 * HOUR));
      const suffix = Math.floor(botRandom(`${c.randomness.seed}:${o.player.id}`, "alliance-tag", day) * 36 ** 4)
        .toString(36).padStart(4, "0").toUpperCase();
      candidates.push({ score: 74, intent: { kind: "ALLIANCE_CREATE", tag: `A${suffix}`, name: `Frontier ${suffix}`,
        reason: "Found a local alliance after seeking nearby partners" } });
    }
    return { state: next, candidates };
  }
  next.allianceSeekingSince = null;
  if (["LEADER", "OFFICER"].includes(o.player.role) && o.alliance.members.length < MAX_MEMBERS) {
    const application = [...(o.allianceApplications ?? [])].filter(a => a.allianceId === allianceId && +a.expiresAt > +o.at)
      .sort((a, b) => +a.expiresAt - +b.expiresAt || a.id.localeCompare(b.id))[0];
    if (application) candidates.push({ score: 88, intent: { kind: "ALLIANCE_ACCEPT", inviteId: application.id,
      reason: "Admit a willing applicant using alliance officer permissions" } });
  }
  const prior = previousGoals(state);
  const goals: CooperationGoal[] = [];
  const remember = (kind: CooperationGoal["kind"], targetId: string, sourceId: string, expiresAt: Date) => {
    const previous = prior.find(g => g.allianceId === allianceId && g.kind === kind && g.sourceId === sourceId);
    goals.push({ allianceId, kind, targetId, sourceId, expiresAt: expiresAt.toISOString(), since: previous?.since ?? o.at.toISOString() });
  };
  // These durable defensive targets are reconciled against the war room every
  // snapshot. Military support handles travel time, home reserves and duplication.
  for (const threat of o.alliedIncoming.filter(t => t.kind === "ATTACK" && +t.arrivesAt > +o.at).slice(0, 40))
    remember("defend", threat.targetVillageId, threat.id, threat.arrivesAt);

  // A public offer explicitly requests supplies. No allied stock, queue, army or
  // controller state is inspected to infer a hidden need.
  for (const offer of o.marketOffers.filter(item => item.village.allianceId === allianceId && item.village.playerId !== o.player.id).slice(0, 40)) {
    const payment = { wood: offer.askWood, clay: offer.askClay, iron: offer.askIron };
    const goods = { wood: offer.offerWood, clay: offer.offerClay, iron: offer.offerIron };
    if (total(payment) > total(goods) * 1.25 || total(payment) < 1) continue;
    for (const v of o.villages) {
      const reserved = reservationFor(state, v.id);
      const merchants = v.freeMerchants - o.marketOffers.filter(item => item.villageId === v.id)
        .reduce((sum, item) => sum + merchantsNeeded(item.offerWood + item.offerClay + item.offerIron), 0);
      if (v.buildings.MARKET < 1 || merchants < merchantsNeeded(total(payment)) ||
        o.incoming.some(t => t.kind === "ATTACK" && t.targetVillageId === v.id)) continue;
      const hours = travelTimeMs(offer.village, v, MERCHANT_SPEED_MIN_PER_TILE, o.world.speed) / HOUR;
      if (RESOURCE_KEYS.some(k => payment[k] > Math.max(0, v[k] - Math.max(reserved[k], v.warehouseCapacity * c.behavior.reserves * 0.25)) ||
        v[k] - payment[k] + goods[k] + o.shipments.filter(s => s.toVillageId === v.id && s.status === "MARCHING").reduce((sum, s) => sum + s[k], 0) +
        productionPerHour(v.buildings[producer[k]], v.worldSpeed) * v.rules.production * hours > v.warehouseCapacity)) continue;
      remember("trade", offer.villageId, offer.id, new Date(+o.at + HOUR));
      candidates.push({ score: 45 + c.behavior.cooperation * 15, villageId: v.id, cost: payment,
        intent: { kind: "ACCEPT_OFFER", villageId: v.id, offerId: offer.id, reason: "Supply an ally's publicly requested resources from unreserved surplus" } });
      break;
    }
  }
  next.cooperationGoals = goals.slice(0, 80) as unknown as Json;
  return { state: next, candidates };
}
