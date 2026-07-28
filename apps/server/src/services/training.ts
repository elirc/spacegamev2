import {
  UNITS,
  UNIT_UNLOCK_BARRACKS,
  maxLivingNobles,
  trainTimeSec,
  unitCost,
  type UnitType,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { jobIdFor } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import { GameError, populationCap, settleResources, spendResources, usedPopulation } from "./economy";
import { countLivingNobles } from "./conquest";

/** Queue a training batch. Caller schedules the BullMQ job after commit. */
export async function queueTrain(
  villageId: string,
  unitType: UnitType,
  count: number,
  tx: Tx,
  requesterId?: string,
) {
  const stats = UNITS[unitType];
  if (!stats) throw new GameError("BAD_UNIT", "Unknown unit type");
  if (count < 1) throw new GameError("BAD_COUNT", "Count must be positive");

  const village = await settleResources(villageId, tx);
  if (!village.playerId) throw new GameError("FORBIDDEN", "Barbarian village");
  // Re-check ownership under the row lock — the pre-lock route check can race
  // a conquest committing in between.
  if (requesterId && village.playerId !== requesterId) {
    throw new GameError("FORBIDDEN", "Not your village");
  }

  if (village.buildings.BARRACKS < 1) {
    throw new GameError("REQUIREMENTS_UNMET", "Build a Barracks first");
  }
  const unlock = UNIT_UNLOCK_BARRACKS[unitType] ?? 1;
  if (village.buildings.BARRACKS < unlock) {
    throw new GameError("REQUIREMENTS_UNMET", `Requires Barracks level ${unlock}`);
  }

  if (unitType === "NOBLE") {
    if (village.buildings.ACADEMY < 1) {
      throw new GameError("REQUIREMENTS_UNMET", "Requires an Academy");
    }
    // The living-noble count spans ALL of the player's villages, but this tx
    // only holds one village's row lock — two concurrent trains from two
    // villages would both pass the cap. Serialize on the player row.
    // Lock order everywhere is village → player, so this cannot deadlock.
    await tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${village.playerId} FOR UPDATE`;
    const player = await tx.player.findUniqueOrThrow({
      where: { id: village.playerId },
      select: { id: true, coinsMinted: true },
    });
    const living = await countLivingNobles(player.id, tx);
    if (living + count > maxLivingNobles(player.coinsMinted)) {
      throw new GameError(
        "NOBLE_CAP",
        `Gold coins limit living nobles to ${maxLivingNobles(player.coinsMinted)}`,
      );
    }
  }

  // Farm cap: used pop (incl. queued) + new batch must fit
  const used = await usedPopulation(villageId, tx);
  const cap = populationCap(village.buildings.FARM);
  if (used + stats.pop * count > cap) {
    throw new GameError("FARM_FULL", "Not enough farm capacity");
  }

  const cost = unitCost({ [unitType]: count });
  await spendResources(villageId, cost, tx);

  // Single sequential training queue per village
  const queue = await tx.trainQueueItem.findMany({
    where: { villageId },
    orderBy: { completesAt: "asc" },
  });
  const at = now();
  const lastCompletes = queue.length > 0 ? queue[queue.length - 1].completesAt : at;
  const startsAt = lastCompletes > at ? lastCompletes : at;
  const durationSec = trainTimeSec(
    stats.baseTrainSec,
    count,
    village.buildings.BARRACKS,
    village.worldSpeed,
  );
  const completesAt = addMs(startsAt, durationSec * 1000);

  const item = await tx.trainQueueItem.create({
    data: { villageId, unitType, count, startsAt, completesAt, jobId: "" },
  });
  const jobId = jobIdFor("train.complete", item.id);
  await tx.trainQueueItem.update({ where: { id: item.id }, data: { jobId } });

  return { item: { ...item, jobId }, cost, delayMs: msUntil(completesAt) };
}

/** Add units to a garrison stack (own troops or support), upserting the row. */
export async function addUnits(
  villageId: string,
  unitType: string,
  count: number,
  supportFromVillageId: string | null,
  tx: Tx,
) {
  if (count <= 0) return;
  const existing = await tx.villageUnit.findFirst({
    where: { villageId, unitType, supportFromVillageId },
  });
  if (existing) {
    await tx.villageUnit.update({
      where: { id: existing.id },
      data: { count: existing.count + count },
    });
  } else {
    await tx.villageUnit.create({
      data: { villageId, unitType, count, supportFromVillageId },
    });
  }
}
