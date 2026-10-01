import {
  DIRECT_SEND_DAILY_CAP,
  MAX_OPEN_OFFERS_PER_VILLAGE,
  MERCHANT_CARRY,
  MERCHANT_SPEED_MIN_PER_TILE,
  merchantsForLevel,
  merchantsNeeded,
  tradeRatioOk,
  travelTimeMs,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { jobIdFor } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import {
  GameError,
  depositResources,
  settleResources,
  spendResources,
  type SettledVillage,
} from "./economy";

/**
 * Merchants at home = market capacity − merchants out on any leg of a trip
 * − merchants reserved by OPEN offers. The reservation closes the exploit
 * where any number of offers could be posted from one village (each passing
 * the free-merchant check) and all ship simultaneously on accept, driving the
 * village's merchants-in-flight far past capacity (measured: 6-merchant
 * village → 30 in flight).
 */
export async function availableMerchants(villageId: string, marketLevel: number, tx: Tx) {
  const [out, openOffers] = await Promise.all([
    tx.tradeShipment.aggregate({
      where: { homeVillageId: villageId, status: { not: "DONE" } },
      _sum: { merchantCount: true },
    }),
    tx.tradeOffer.findMany({
      where: { villageId, status: "OPEN" },
      select: { offerWood: true, offerClay: true, offerIron: true },
    }),
  ]);
  // per-offer ceil — each offer ships as its own convoy when accepted
  const reserved = openOffers.reduce(
    (sum, o) => sum + merchantsNeeded(o.offerWood + o.offerClay + o.offerIron),
    0,
  );
  return merchantsForLevel(marketLevel) - (out._sum.merchantCount ?? 0) - reserved;
}

/**
 * Create a shipment row + deterministic job id. Caller schedules the job
 * after commit. Travel uses merchant speed and world speed.
 */
async function createShipment(
  tx: Tx,
  params: {
    from: SettledVillage;
    to: { id: string; x: number; y: number };
    homeVillageId: string;
    merchantCount: number;
    wood: number;
    clay: number;
    iron: number;
    /** SEND (default) counts against the anti-pushing cap; OFFER is exempt */
    kind?: "SEND" | "OFFER";
  },
) {
  const travelMs = travelTimeMs(
    { x: params.from.x, y: params.from.y },
    { x: params.to.x, y: params.to.y },
    MERCHANT_SPEED_MIN_PER_TILE,
    params.from.worldSpeed,
  );
  const arrivesAt = addMs(now(), travelMs);
  const shipment = await tx.tradeShipment.create({
    data: {
      fromVillageId: params.from.id,
      toVillageId: params.to.id,
      homeVillageId: params.homeVillageId,
      merchantCount: params.merchantCount,
      wood: params.wood,
      clay: params.clay,
      iron: params.iron,
      kind: params.kind ?? "SEND",
      arrivesAt,
      jobId: "",
    },
  });
  const jobId = jobIdFor("trade.arrive", shipment.id);
  await tx.tradeShipment.update({ where: { id: shipment.id }, data: { jobId } });
  return { shipment: { ...shipment, jobId }, delayMs: msUntil(arrivesAt) };
}

const requireMarket = (village: SettledVillage) => {
  if (village.buildings.MARKET < 1) {
    throw new GameError("REQUIREMENTS_UNMET", "This village has no Market");
  }
};

/** Direct resource send (ally feeding, alliance coordination). */
export async function sendResources(
  tx: Tx,
  params: {
    playerId: string;
    originVillageId: string;
    targetVillageId: string;
    wood: number;
    clay: number;
    iron: number;
  },
) {
  const total = params.wood + params.clay + params.iron;
  if (total <= 0) throw new GameError("BAD_AMOUNT", "Nothing to send");
  if (params.originVillageId === params.targetVillageId) {
    throw new GameError("BAD_TARGET", "Cannot send resources to the same village");
  }

  const origin = await settleResources(params.originVillageId, tx);
  if (origin.playerId !== params.playerId) throw new GameError("FORBIDDEN", "Not your village");
  requireMarket(origin);

  const target = await tx.village.findUnique({
    where: { id: params.targetVillageId },
    select: { id: true, x: true, y: true, worldId: true, playerId: true },
  });
  if (!target || target.worldId !== origin.worldId) {
    throw new GameError("BAD_TARGET", "Target village not found");
  }
  if (!target.playerId) throw new GameError("BAD_TARGET", "Barbarians don't accept deliveries");

  // Anti-pushing (closes the anticheat doc's top HOLE): NET transfers to
  // ANOTHER player are capped per rolling 24h across both players' villages.
  // Your own villages are exempt (internal logistics is core play). Direct
  // sends count in full; accepted offers count their net imbalance — BOTH
  // channels draw on the SAME budget in BOTH check sites, otherwise a pair
  // could push 100k via sends plus another 100k of lopsided offers.
  if (target.playerId !== params.playerId) {
    // The aggregate below is only guarded by the ORIGIN village's row lock, so
    // two sends from two different villages of the same player would serialize
    // on different locks and could both pass at 90k/100k. Lock the sender's
    // player row (after the village lock — the codebase's canonical order) so
    // the cap check-and-insert is atomic per player.
    await tx.$queryRaw`SELECT "id" FROM "Player" WHERE "id" = ${params.playerId} FOR UPDATE`;
    const since = new Date(Date.now() - 86_400_000);
    const pairWhere = (kind: string, from: string, to: string | null) => ({
      kind,
      fromVillage: { playerId: from },
      toVillage: { playerId: to },
      departedAt: { gt: since },
    });
    const sum = (agg: { _sum: { wood: number | null; clay: number | null; iron: number | null } }) =>
      (agg._sum.wood ?? 0) + (agg._sum.clay ?? 0) + (agg._sum.iron ?? 0);
    const [sends, offersOut, offersBack] = await Promise.all([
      tx.tradeShipment.aggregate({ where: pairWhere("SEND", params.playerId, target.playerId), _sum: { wood: true, clay: true, iron: true } }),
      tx.tradeShipment.aggregate({ where: pairWhere("OFFER", params.playerId, target.playerId), _sum: { wood: true, clay: true, iron: true } }),
      tx.tradeShipment.aggregate({ where: pairWhere("OFFER", target.playerId, params.playerId), _sum: { wood: true, clay: true, iron: true } }),
    ]);
    const sentToday = sum(sends) + Math.max(0, sum(offersOut) - sum(offersBack));
    if (sentToday + total > DIRECT_SEND_DAILY_CAP) {
      throw new GameError(
        "PUSHING_CAP",
        `Daily direct-send limit to this player is ${DIRECT_SEND_DAILY_CAP} resources (${Math.max(0, DIRECT_SEND_DAILY_CAP - sentToday)} remaining)`,
      );
    }
  }

  const needed = merchantsNeeded(total);
  const free = await availableMerchants(origin.id, origin.buildings.MARKET, tx);
  if (needed > free) {
    throw new GameError("NO_MERCHANTS", `Needs ${needed} merchants, ${free} available`);
  }
  await spendResources(origin.id, { wood: params.wood, clay: params.clay, iron: params.iron }, tx);
  return createShipment(tx, {
    from: origin,
    to: target,
    homeVillageId: origin.id,
    merchantCount: needed,
    wood: params.wood,
    clay: params.clay,
    iron: params.iron,
    kind: "SEND",
  });
}

/** Create a public trade offer; the offered resources are escrowed immediately. */
export async function createOffer(
  tx: Tx,
  params: {
    playerId: string;
    villageId: string;
    offer: { wood: number; clay: number; iron: number };
    ask: { wood: number; clay: number; iron: number };
  },
) {
  const offerTotal = params.offer.wood + params.offer.clay + params.offer.iron;
  const askTotal = params.ask.wood + params.ask.clay + params.ask.iron;
  if (!tradeRatioOk(offerTotal, askTotal)) {
    throw new GameError("BAD_RATIO", "Offer and ask must be within a 3:1 value ratio");
  }

  const village = await settleResources(params.villageId, tx);
  if (village.playerId !== params.playerId) throw new GameError("FORBIDDEN", "Not your village");
  requireMarket(village);

  // cap open offers per village — merchants reserved below already bound the
  // economics, this bounds the DB rows / market-listing noise
  const openCount = await tx.tradeOffer.count({
    where: { villageId: village.id, status: "OPEN" },
  });
  if (openCount >= MAX_OPEN_OFFERS_PER_VILLAGE) {
    throw new GameError("TOO_MANY_OFFERS", `Max ${MAX_OPEN_OFFERS_PER_VILLAGE} open offers per village`);
  }

  // escrow: goods leave the warehouse now so they can't be double-spent, and
  // the merchants to carry them are RESERVED now (availableMerchants counts
  // open offers) so accepts can never oversubscribe the village's merchants
  const needed = merchantsNeeded(offerTotal);
  const free = await availableMerchants(village.id, village.buildings.MARKET, tx);
  if (needed > free) {
    throw new GameError("NO_MERCHANTS", `Needs ${needed} merchants, ${free} available`);
  }
  await spendResources(village.id, params.offer, tx);

  return tx.tradeOffer.create({
    data: {
      worldId: village.worldId,
      villageId: village.id,
      offerWood: params.offer.wood,
      offerClay: params.offer.clay,
      offerIron: params.offer.iron,
      askWood: params.ask.wood,
      askClay: params.ask.clay,
      askIron: params.ask.iron,
    },
  });
}

/**
 * Cancel an open offer → escrow returns instantly (goods never left town).
 * Ownership is checked against the village's CURRENT owner: escrow belongs to
 * the village, so conquest transfers it with everything else — same semantics
 * as loot/warehouse contents (deliberate; revisit if escrow should die with
 * the old owner instead).
 */
export async function cancelOffer(tx: Tx, offerId: string, playerId: string) {
  const offer = await tx.tradeOffer.findUnique({
    where: { id: offerId },
    include: { village: { select: { id: true, playerId: true } } },
  });
  if (!offer) throw new GameError("NOT_FOUND", "Offer not found");
  if (offer.village.playerId !== playerId) throw new GameError("FORBIDDEN", "Not your offer");
  const claimed = await tx.tradeOffer.updateMany({
    where: { id: offerId, status: "OPEN" },
    data: { status: "CANCELLED" },
  });
  if (claimed.count === 0) throw new GameError("ALREADY_RESOLVED", "Offer is no longer open");
  await depositResources(
    offer.villageId,
    { wood: offer.offerWood, clay: offer.offerClay, iron: offer.offerIron },
    tx,
  );
}

/**
 * Accept an offer: acceptor pays the ask (escrowed + shipped to the offerer),
 * the offerer's escrowed goods ship to the acceptor. Two shipments, each
 * carried by its own village's merchants.
 */
export async function acceptOffer(
  tx: Tx,
  params: { playerId: string; offerId: string; villageId: string },
) {
  // atomic claim FIRST — two accepts must not both ship
  const claimed = await tx.tradeOffer.updateMany({
    where: { id: params.offerId, status: "OPEN" },
    data: { status: "ACCEPTED" },
  });
  if (claimed.count === 0) throw new GameError("ALREADY_RESOLVED", "Offer is no longer open");

  const offer = await tx.tradeOffer.findUniqueOrThrow({
    where: { id: params.offerId },
    include: { village: { select: { id: true, x: true, y: true, playerId: true, worldId: true } } },
  });
  if (offer.villageId === params.villageId) {
    throw new GameError("BAD_TARGET", "You cannot accept your own offer");
  }

  // Lock both villages in canonical id order: two players accepting each
  // other's offers simultaneously would otherwise lock (A,B) vs (B,A) and
  // deadlock (AB-BA).
  const [firstId, secondId] = [params.villageId, offer.villageId].sort();
  const first = await settleResources(firstId, tx);
  const second = await settleResources(secondId, tx);
  const acceptor = params.villageId === firstId ? first : second;
  const offerer = params.villageId === firstId ? second : first;
  if (acceptor.playerId !== params.playerId) throw new GameError("FORBIDDEN", "Not your village");
  if (acceptor.worldId !== offer.worldId) throw new GameError("BAD_TARGET", "Wrong world");
  requireMarket(acceptor);

  const askTotal = offer.askWood + offer.askClay + offer.askIron;
  const neededAcceptor = merchantsNeeded(askTotal);
  const freeAcceptor = await availableMerchants(acceptor.id, acceptor.buildings.MARKET, tx);
  if (neededAcceptor > freeAcceptor) {
    throw new GameError("NO_MERCHANTS", `Needs ${neededAcceptor} merchants, ${freeAcceptor} available`);
  }

  // Anti-pushing, offer edition: lopsided offers were an uncapped transfer
  // channel (post 3000-for-1000 all day → accomplice snipes each one → 2000
  // net per round-trip, no ceiling — recreating the hole the SEND cap
  // closed). Count only the NET imbalance between the two players against the
  // same 24h cap: balanced trades contribute ~0, so the real market is
  // unaffected; own-villages remain exempt like direct sends.
  {
    const offerTotalForCap = offer.offerWood + offer.offerClay + offer.offerIron;
    const askTotalForCap = offer.askWood + offer.askClay + offer.askIron;
    const net = offerTotalForCap - askTotalForCap; // >0: flows offerer → acceptor
    const offererPlayerId = offerer.playerId;
    if (net !== 0 && offererPlayerId && offererPlayerId !== params.playerId) {
      const fromPlayerId = net > 0 ? offererPlayerId : params.playerId;
      const toPlayerId = net > 0 ? params.playerId : offererPlayerId;
      // serialize with sendResources' cap check (same player-row lock, same
      // village → player lock order)
      await tx.$queryRaw`SELECT "id" FROM "Player" WHERE "id" = ${fromPlayerId} FOR UPDATE`;
      const since = new Date(Date.now() - 86_400_000);
      const pairWhere = (kind: string, from: string, to: string) => ({
        kind,
        fromVillage: { playerId: from },
        toVillage: { playerId: to },
        departedAt: { gt: since },
      });
      const sum = (agg: { _sum: { wood: number | null; clay: number | null; iron: number | null } }) =>
        (agg._sum.wood ?? 0) + (agg._sum.clay ?? 0) + (agg._sum.iron ?? 0);
      const [sends, offersOut, offersBack] = await Promise.all([
        tx.tradeShipment.aggregate({ where: pairWhere("SEND", fromPlayerId, toPlayerId), _sum: { wood: true, clay: true, iron: true } }),
        tx.tradeShipment.aggregate({ where: pairWhere("OFFER", fromPlayerId, toPlayerId), _sum: { wood: true, clay: true, iron: true } }),
        tx.tradeShipment.aggregate({ where: pairWhere("OFFER", toPlayerId, fromPlayerId), _sum: { wood: true, clay: true, iron: true } }),
      ]);
      const pushedToday = sum(sends) + Math.max(0, sum(offersOut) - sum(offersBack));
      if (pushedToday + Math.abs(net) > DIRECT_SEND_DAILY_CAP) {
        throw new GameError(
          "PUSHING_CAP",
          `Accepting this offer would exceed the daily net-transfer limit of ${DIRECT_SEND_DAILY_CAP} resources between these players`,
        );
      }
    }
  }

  // acceptor pays the ask
  await spendResources(
    acceptor.id,
    { wood: offer.askWood, clay: offer.askClay, iron: offer.askIron },
    tx,
  );
  const payment = await createShipment(tx, {
    from: acceptor,
    to: { id: offer.village.id, x: offer.village.x, y: offer.village.y },
    homeVillageId: acceptor.id,
    merchantCount: neededAcceptor,
    wood: offer.askWood,
    clay: offer.askClay,
    iron: offer.askIron,
    kind: "OFFER",
  });

  // Offerer's escrowed goods ship out, carried by the offerer's merchants.
  // Deliberately NOT gated on the offerer's free merchants: the goods must
  // ship once accepted; an overcommit just blocks the offerer's NEW trades
  // until these merchants return.
  const offerTotal = offer.offerWood + offer.offerClay + offer.offerIron;
  const goods = await createShipment(tx, {
    from: offerer,
    to: { id: acceptor.id, x: acceptor.x, y: acceptor.y },
    homeVillageId: offerer.id,
    merchantCount: merchantsNeeded(offerTotal),
    wood: offer.offerWood,
    clay: offer.offerClay,
    iron: offer.offerIron,
    kind: "OFFER",
  });

  return { payment, goods, offer };
}

export { MERCHANT_CARRY };
