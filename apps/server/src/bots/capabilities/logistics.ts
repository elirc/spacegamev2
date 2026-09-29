import { MERCHANT_CARRY, MERCHANT_SPEED_MIN_PER_TILE, merchantsNeeded, productionPerHour, travelTimeMs,
  type BotConfig, type Resources } from "@warband/shared";
import type { BotObservation, ObservedVillage } from "../observation-types";
import type { BotState } from "../types";
import { RESOURCE_KEYS, canAfford, reservationFor, zeroResources } from "./economy";
import type { Candidate, CapabilityPlan } from "./types";

const total = (r: Resources) => r.wood + r.clay + r.iron;
const producer = { wood: "TIMBER", clay: "CLAY", iron: "IRON" } as const;
const offered = (o: BotObservation["marketOffers"][number]): Resources => ({ wood: o.offerWood, clay: o.offerClay, iron: o.offerIron });
const asked = (o: BotObservation["marketOffers"][number]): Resources => ({ wood: o.askWood, clay: o.askClay, iron: o.askIron });

function incoming(o: BotObservation, villageId: string): Resources {
  const resources = zeroResources();
  for (const shipment of o.shipments)
    if (shipment.toVillageId === villageId && shipment.status === "MARCHING")
      for (const k of RESOURCE_KEYS) resources[k] += shipment[k];
  return resources;
}
function surplus(v: ObservedVillage, c: BotConfig, state: BotState): Resources {
  const reserved = reservationFor(state, v.id);
  return Object.fromEntries(RESOURCE_KEYS.map(k => [k, Math.floor(Math.max(0,
    v[k] - Math.max(reserved[k], v.warehouseCapacity * c.behavior.reserves * 0.25)))])) as unknown as Resources;
}
function shortage(v: ObservedVillage, o: BotObservation, state: BotState): Resources {
  const reserved = reservationFor(state, v.id), underway = incoming(o, v.id);
  return Object.fromEntries(RESOURCE_KEYS.map(k => [k, Math.max(0, reserved[k] - v[k] - underway[k])])) as unknown as Resources;
}

/** Transfers and offers only spend surplus. Incoming shipments and escrowed
 * offers reserve destination space and merchants before another is proposed. */
export function planLogistics(o: BotObservation, c: BotConfig, state: BotState, _sequence: number): CapabilityPlan {
  const candidates: Candidate[] = [];
  const score = 42 + c.behavior.weights.logistics * 2 + c.behavior.resourceBalancing * 8;
  for (const v of o.villages) {
    if (v.buildings.MARKET < 1) continue;
    const ownOffers = o.marketOffers.filter(offer => offer.villageId === v.id);
    const need = shortage(v, o, state);
    const spare = surplus(v, c, state);
    const committed = ownOffers.reduce((sum, offer) => sum + merchantsNeeded(total(offered(offer))), 0);
    const merchants = Math.max(0, v.freeMerchants - committed);
    const carry = merchants * MERCHANT_CARRY;
    for (const offer of ownOffers) {
      const escrow = offered(offer);
      const stale = o.at.getTime() - offer.createdAt.getTime() > (2 + c.behavior.patience * 10) * 3600_000;
      const obstructsGoal = RESOURCE_KEYS.some(k => need[k] > 0 && escrow[k] > 0);
      if ((stale || obstructsGoal) && RESOURCE_KEYS.every(k => v[k] + escrow[k] <= v.warehouseCapacity))
        candidates.push({ intent: { kind: "CANCEL_OFFER", offerId: offer.id, reason: obstructsGoal ? "Recover escrow for economic goal" : "Retire stale market offer" },
          villageId: v.id, score: obstructsGoal ? 110 : score + 5 });
    }
    if (carry <= 0) continue;
    for (const target of o.villages) {
      if (target.id === v.id) continue;
      const destinationNeed = shortage(target, o, state);
      const underway = incoming(o, target.id);
      const travelHours = travelTimeMs(v, target, MERCHANT_SPEED_MIN_PER_TILE,
        v.worldSpeed * v.rules.merchantMovement) / 3600_000;
      const shipment = zeroResources();
      let remaining = carry;
      for (const k of [...RESOURCE_KEYS].sort((a, b) => destinationNeed[b] - destinationNeed[a])) {
        const production = productionPerHour(target.buildings[producer[k]], target.worldSpeed) * target.rules.production * travelHours;
        const space = Math.max(0, target.warehouseCapacity - target[k] - underway[k] - production);
        shipment[k] = Math.floor(Math.min(remaining, spare[k], destinationNeed[k], space, 1_000_000));
        remaining -= shipment[k];
      }
      if (total(shipment) >= 100)
        candidates.push({ intent: { kind: "SEND_RESOURCES", originVillageId: v.id, targetVillageId: target.id,
          ...shipment, reason: `Supply ${target.id}'s funded development goal` }, villageId: v.id, cost: shipment,
          score: score + c.behavior.logisticsPreference * 7 + Math.min(5, total(shipment) / 1000) });
    }
    for (const offer of o.marketOffers) {
      if (offer.village.playerId === o.player.id || offer.villageId === v.id) continue;
      const goods = offered(offer), payment = asked(offer);
      if (total(payment) > carry || !canAfford(spare, payment)) continue;
      // A public offer reveals no seller stock or army information. Accept only
      // exchanges that reduce an observed bottleneck at an acceptable price.
      const useful = RESOURCE_KEYS.reduce((sum, k) => sum + Math.min(need[k], goods[k]), 0);
      if (useful <= 0 || total(payment) > useful * (1 + c.behavior.resourceBalancing * 0.25)) continue;
      const underway = incoming(o, v.id);
      const travelHours = travelTimeMs(offer.village, v, MERCHANT_SPEED_MIN_PER_TILE,
        o.world.speed) / 3600_000;
      if (RESOURCE_KEYS.some(k => v[k] - payment[k] + goods[k] + underway[k] +
        productionPerHour(v.buildings[producer[k]], v.worldSpeed) * v.rules.production * travelHours > v.warehouseCapacity)) continue;
      candidates.push({ intent: { kind: "ACCEPT_OFFER", villageId: v.id, offerId: offer.id, reason: "Trade surplus for development bottleneck" },
        villageId: v.id, cost: payment, score: score + 10 });
    }
    if (ownOffers.length > 0 || c.behavior.resourceBalancing <= 0) continue;
    const scarce = [...RESOURCE_KEYS].sort((a, b) => need[b] - need[a] || a.localeCompare(b))[0];
    const abundant = [...RESOURCE_KEYS].filter(k => k !== scarce).sort((a, b) => spare[b] - spare[a] || a.localeCompare(b))[0];
    const amount = Math.floor(Math.min(need[scarce], spare[abundant], carry, 5000));
    if (amount >= 250) {
      const offer = zeroResources(), ask = zeroResources(); offer[abundant] = amount; ask[scarce] = amount;
      candidates.push({ intent: { kind: "CREATE_OFFER", villageId: v.id, offer, ask, reason: "Exchange surplus for development bottleneck" },
        villageId: v.id, cost: offer, score: score - 5 });
    }
  }
  return { candidates, state };
}
