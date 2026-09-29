import {
  COIN_COST,
  LOYALTY_HIT_MAX,
  LOYALTY_HIT_MIN,
  POST_CAPTURE_LOYALTY,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { GameError, spendResources } from "./economy";
import { adjustedCost, rulesForPlayer } from "./rules";

/**
 * Living nobles for a player = garrisoned in their villages (own stacks) +
 * marching in commands they own + queued in training (already paid for).
 */
export async function countLivingNobles(playerId: string, tx: Tx): Promise<number> {
  const villages = await tx.village.findMany({
    where: { playerId },
    select: { id: true },
  });
  const villageIds = villages.map((v) => v.id);

  const [garrison, marching, queued] = await Promise.all([
    tx.villageUnit.aggregate({
      where: { villageId: { in: villageIds }, unitType: "NOBLE", supportFromVillageId: null },
      _sum: { count: true },
    }),
    tx.commandUnit.aggregate({
      where: { unitType: "NOBLE", command: { status: "MARCHING", ownerPlayerId: playerId } },
      _sum: { count: true },
    }),
    tx.trainQueueItem.aggregate({
      where: { villageId: { in: villageIds }, unitType: "NOBLE" },
      _sum: { count: true },
    }),
  ]);
  return (
    (garrison._sum.count ?? 0) + (marching._sum.count ?? 0) + (queued._sum.count ?? 0)
  );
}

/** Mint a gold coin in the Academy (Doc 03 §2.3): instant, consumes resources. */
export async function mintCoin(villageId: string, playerId: string, tx: Tx) {
  const academy = await tx.building.findFirst({
    where: { villageId, type: "ACADEMY", level: { gte: 1 } },
  });
  if (!academy) throw new GameError("REQUIREMENTS_UNMET", "This village has no Academy");
  const rules = await rulesForPlayer(playerId, tx);
  const village = await spendResources(villageId, adjustedCost(COIN_COST, rules.coinCost), tx);
  // Re-check ownership under the row lock — the route's pre-lock check can
  // race a conquest committing in between.
  if (village.playerId !== playerId) throw new GameError("FORBIDDEN", "Not your village");
  const player = await tx.player.update({
    where: { id: playerId },
    data: { coinsMinted: { increment: 1 } },
  });
  return player.coinsMinted;
}

// ── Pure capture math (unit-tested against Doc 03 §5) ────────────────────────

/** Uniform 20–35 loyalty hit (Doc 03 §3). rand ∈ [0,1). */
export const rollLoyaltyHit = (rand: number) =>
  LOYALTY_HIT_MIN + Math.floor(rand * (LOYALTY_HIT_MAX - LOYALTY_HIT_MIN + 1));

export interface CaptureDecision {
  loyaltyHit: number;
  loyaltyAfter: number;
  captured: boolean;
  /** loyalty written to DB (POST_CAPTURE_LOYALTY on capture, else max(0, after)) */
  newLoyalty: number;
}

/**
 * Doc 03 §4 steps 2–3: after a WON battle with ≥1 surviving noble against a
 * village the attacker doesn't own, apply the loyalty hit; at ≤0 the village
 * flips and loyalty resets to 25.
 */
export function decideCapture(params: {
  attackerWon: boolean;
  survivingNobles: number;
  targetIsOwnVillage: boolean;
  currentLoyalty: number;
  loyaltyHit: number;
}): CaptureDecision {
  const { attackerWon, survivingNobles, targetIsOwnVillage, currentLoyalty, loyaltyHit } = params;
  if (!attackerWon || survivingNobles < 1 || targetIsOwnVillage) {
    return { loyaltyHit: 0, loyaltyAfter: currentLoyalty, captured: false, newLoyalty: currentLoyalty };
  }
  const loyaltyAfter = currentLoyalty - loyaltyHit;
  const captured = loyaltyAfter <= 0;
  return {
    loyaltyHit,
    loyaltyAfter,
    captured,
    newLoyalty: captured ? POST_CAPTURE_LOYALTY : Math.max(0, loyaltyAfter),
  };
}
