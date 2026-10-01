// Trading system config. SPEC-GAP: the market was out of the original v1 docs
// (Doc 01 §1.4 listed it as v1.2); all numbers here are Tribal Wars-inspired.

/** Resources one merchant can carry per trip. */
export const MERCHANT_CARRY = 1000;

/** Merchants gained per Market level. */
export const MERCHANTS_PER_LEVEL = 2;

/** Merchant travel speed (min/tile) — slower than cavalry, faster than nobles. */
export const MERCHANT_SPEED_MIN_PER_TILE = 6;

/**
 * Anti-pushing cap: an offer's asking value may not be more lopsided than
 * this ratio in either direction (total offered vs total asked).
 */
export const MAX_TRADE_RATIO = 3;

/**
 * Open offers per village. Merchants are reserved by open offers (so spam has
 * a real cost); this additionally bounds DB rows and market-listing noise.
 */
export const MAX_OPEN_OFFERS_PER_VILLAGE = 10;

/**
 * Anti-pushing: max NET resources one player may move to another player per
 * rolling 24h, per direction (all resource types summed, both players'
 * villages pooled). Direct sends count in full; accepted market offers count
 * their net imbalance (offer − ask), so balanced trades cost nothing.
 * Transfers between your own villages are exempt.
 */
export const DIRECT_SEND_DAILY_CAP = 100_000;

export const merchantsForLevel = (marketLevel: number) =>
  MERCHANTS_PER_LEVEL * marketLevel;

export const merchantsNeeded = (total: number) =>
  Math.max(1, Math.ceil(total / MERCHANT_CARRY));

/** True when the offer/ask value ratio is within the allowed band. */
export const tradeRatioOk = (offerTotal: number, askTotal: number) => {
  if (offerTotal <= 0 || askTotal <= 0) return false;
  const ratio = offerTotal / askTotal;
  return ratio <= MAX_TRADE_RATIO && ratio >= 1 / MAX_TRADE_RATIO;
};
