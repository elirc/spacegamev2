import {
  BUILDINGS,
  DEFAULT_BOT_CONFIG,
  buildCostFor,
  buildTimeSecFor,
  getQueueSlots,
  villagePoints,
  type BuildingType,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { jobIdFor, removeGameJob, scheduleGameJob } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import { GameError, depositResources, settleResources, spendResources } from "./economy";
import { adjustedCost, storedRules, storedBuildTiming, storedCost } from "./rules";

/**
 * Queue a building upgrade (Doc 01 §6.3). Called inside gameTx; the caller
 * schedules the returned BullMQ job AFTER the transaction commits.
 */
export async function queueBuild(
  villageId: string,
  type: BuildingType,
  requester: { playerId: string; premiumUntil: Date | null },
  tx: Tx,
) {
  const config = BUILDINGS[type];
  if (!config) throw new GameError("BAD_BUILDING", "Unknown building type");

  const village = await settleResources(villageId, tx);
  if (village.playerId !== requester.playerId) {
    throw new GameError("FORBIDDEN", "Not your village");
  }
  const queue = await tx.buildQueueItem.findMany({
    where: { villageId },
    orderBy: [{ completesAt: "asc" }, { id: "asc" }],
  });

  const slots = village.rules.buildQueueSlots === 2
    ? getQueueSlots({ premiumUntil: requester.premiumUntil }) : village.rules.buildQueueSlots;
  if (queue.length >= slots) throw new GameError("QUEUE_FULL", "Build queue is full");

  // Target level accounts for upgrades already queued for this building
  const queuedForType = queue.filter((q) => q.buildingType === type).length;
  const currentLevel = village.buildings[type];
  const targetLevel = currentLevel + queuedForType + 1;
  if (targetLevel > config.maxLevel) {
    throw new GameError("MAX_LEVEL", `${type} is already at max level`);
  }

  for (const [reqType, reqLevel] of Object.entries(config.requires)) {
    if (village.buildings[reqType as BuildingType] < (reqLevel ?? 0)) {
      throw new GameError("REQUIREMENTS_UNMET", `Requires ${reqType} level ${reqLevel}`);
    }
  }

  const cost = adjustedCost(buildCostFor(type, targetLevel), village.rules.buildCost);
  await spendResources(villageId, cost, tx);

  // Sequential queue: starts when the previous item completes
  const at = now();
  const lastCompletes = queue.length > 0 ? queue[queue.length - 1].completesAt : at;
  const startsAt = lastCompletes > at ? lastCompletes : at;
  const durationSec = Math.max(1, buildTimeSecFor(type, targetLevel, village.buildings.HQ, village.worldSpeed * village.rules.construction));
  const completesAt = addMs(startsAt, durationSec * 1000);

  const item = await tx.buildQueueItem.create({
    data: {
      villageId,
      buildingType: type,
      targetLevel,
      startsAt,
      completesAt,
      jobId: "", // set below with deterministic id
      paidCost: cost,
      ruleSnapshot: { mechanics: { ...village.rules }, buildTiming: { hqLevel: village.buildings.HQ, worldSpeed: village.worldSpeed } },
    },
  });
  const jobId = jobIdFor("build.complete", item.id);
  await tx.buildQueueItem.update({ where: { id: item.id }, data: { jobId } });

  return { item: { ...item, jobId }, cost, delayMs: msUntil(completesAt) };
}

/** Cancel a queued item: 90% refund, remove job, shift later items earlier. */
export async function cancelBuild(itemId: string, playerId: string, tx: Tx) {
  // Take the village row lock BEFORE touching the queue. Deleting/reading the
  // queue first races a concurrent queueBuild (which locks first): the cancel
  // tx would snapshot `remaining` without the uncommitted new item, skip the
  // repricing shift, and let a player skip a building level for a 90% refund.
  const ref = await tx.buildQueueItem.findUnique({
    where: { id: itemId },
    select: { villageId: true },
  });
  if (!ref) throw new GameError("NOT_FOUND", "Queue item not found");
  const village = await settleResources(ref.villageId, tx); // ← the lock
  if (village.playerId !== playerId) throw new GameError("FORBIDDEN", "Not your village");

  // Re-read under the lock — the item may have completed or been cancelled
  // while we waited for the lock.
  const item = await tx.buildQueueItem.findUnique({ where: { id: itemId } });
  if (!item) throw new GameError("NOT_FOUND", "Queue item not found");
  if (item.completesAt <= now()) throw new GameError("ALREADY_COMPLETED", "This upgrade has already completed");

  const itemRules = storedRules(item.ruleSnapshot) ?? DEFAULT_BOT_CONFIG.mechanics;
  const cost = storedCost(item.paidCost) ?? adjustedCost(buildCostFor(item.buildingType as BuildingType, item.targetLevel), itemRules.buildCost);
  await tx.buildQueueItem.delete({ where: { id: itemId } });
  // 90% refund for the cancelled item itself (Doc 01 §6.3)
  const refund = { wood: cost.wood * 0.9, clay: cost.clay * 0.9, iron: cost.iron * 0.9 };

  const remaining = await tx.buildQueueItem.findMany({
    where: { villageId: village.id },
    orderBy: [{ completesAt: "asc" }, { id: "asc" }],
  });
  const at = now();
  let cursor = at;
  const rescheduled: Array<{ id: string; jobId: string; delayMs: number }> = [];
  for (const q of remaining) {
    const queueRules = storedRules(q.ruleSnapshot) ?? DEFAULT_BOT_CONFIG.mechanics;
    // Later upgrades of the SAME building shift down one level (the cancelled
    // level no longer exists beneath them); refund the price difference in
    // full — it's a repricing, not a cancellation.
    let targetLevel = q.targetLevel;
    if (q.buildingType === item.buildingType && q.targetLevel > item.targetLevel) {
      targetLevel = q.targetLevel - 1;
      const oldCost = storedCost(q.paidCost) ?? adjustedCost(buildCostFor(q.buildingType as BuildingType, q.targetLevel), queueRules.buildCost);
      const newCost = adjustedCost(buildCostFor(q.buildingType as BuildingType, targetLevel), queueRules.buildCost);
      refund.wood += oldCost.wood - newCost.wood;
      refund.clay += oldCost.clay - newCost.clay;
      refund.iron += oldCost.iron - newCost.iron;
    }
    const originalDurationMs = q.completesAt.getTime() - q.startsAt.getTime();
    const timing = storedBuildTiming(q.ruleSnapshot);
    const durationMs = targetLevel === q.targetLevel ? originalDurationMs : timing
      ? Math.max(1, buildTimeSecFor(q.buildingType as BuildingType, targetLevel, timing.hqLevel,
        timing.worldSpeed * queueRules.construction)) * 1000
      // Legacy queues lack their exact HQ/world basis: retain captured duration
      // and scale only the level component instead of applying current bonuses.
      : Math.max(1000, Math.round(originalDurationMs * Math.pow(1.18, targetLevel - q.targetLevel)));
    // An item already under construction keeps its start time (progress is
    // never reset by cancelling something behind it)
    const startsAt = q.startsAt <= at ? q.startsAt : cursor;
    const completesAt = addMs(startsAt, Math.max(1000, durationMs));
    cursor = completesAt;

    const changed =
      targetLevel !== q.targetLevel ||
      startsAt.getTime() !== q.startsAt.getTime() ||
      completesAt.getTime() !== q.completesAt.getTime();
    if (changed) {
      await tx.buildQueueItem.update({
        where: { id: q.id },
        data: { startsAt, completesAt, targetLevel,
          ...(targetLevel !== q.targetLevel ? { paidCost: adjustedCost(buildCostFor(q.buildingType as BuildingType, targetLevel), queueRules.buildCost) } : {}) },
      });
      rescheduled.push({ id: q.id, jobId: q.jobId, delayMs: msUntil(completesAt) });
    }
  }

  await depositResources(village.id, refund, tx);
  return { removedJobId: item.jobId, rescheduled, villageId: village.id };
}

/** Apply the side effects of cancelBuild outside the transaction. */
export async function applyCancelBuildJobs(result: {
  removedJobId: string;
  rescheduled: Array<{ id: string; jobId: string; delayMs: number }>;
}) {
  await removeGameJob(result.removedJobId);
  for (const r of result.rescheduled) {
    await removeGameJob(r.jobId);
    await scheduleGameJob("build.complete", r.id, r.delayMs);
  }
}

/** Recompute and persist village points + owner player points. */
export async function recomputePoints(villageId: string, tx: Tx) {
  const village = await tx.village.findUniqueOrThrow({
    where: { id: villageId },
    include: { buildings: { select: { type: true, level: true } } },
  });
  const points = villagePoints(
    village.buildings.map((b) => ({ type: b.type as BuildingType, level: b.level })),
  );
  await tx.village.update({ where: { id: villageId }, data: { points } });
  if (village.playerId) {
    // Serialize the player-total write: two concurrent recomputes for
    // different villages of the same player would each sum with the other's
    // not-yet-committed points and the last writer would win with a stale
    // total. Lock order everywhere is village → player.
    await tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${village.playerId} FOR UPDATE`;
    const villages = await tx.village.findMany({
      where: { playerId: village.playerId },
      select: { id: true, points: true },
    });
    const total = villages.reduce((s, v) => s + (v.id === villageId ? points : v.points), 0);
    await tx.player.update({ where: { id: village.playerId }, data: { points: total } });
  }
  return points;
}
