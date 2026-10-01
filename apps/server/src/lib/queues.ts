import { Queue } from "bullmq";
import { producerRedis } from "./redis";
import { withDeadline } from "./deadline";

export const GAME_QUEUE = "game";

export type GameJobName =
  | "build.complete"
  | "train.complete"
  | "command.arrive"
  | "command.return"
  | "trade.arrive"
  | "trade.return"
  | "event.start"
  | "event.end";

export interface GameJobData {
  /** BuildQueueItem / TrainQueueItem / Command id */
  entityId: string;
}

export const gameQueue = new Queue<GameJobData>(GAME_QUEUE, {
  connection: producerRedis,
  defaultJobOptions: {
    // count AND age bounds — count-only retention kept stale payloads forever
    // on a quiet queue
    removeOnComplete: { count: 1000, age: 24 * 3600 },
    removeOnFail: { count: 5000, age: 7 * 24 * 3600 },
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
  },
});

/**
 * Deterministic jobIds ("build.complete_<itemId>") make re-scheduling
 * idempotent: startup reconciliation can blindly re-add jobs and BullMQ
 * dedupes. (BullMQ forbids ":" in custom ids.)
 */
export const jobIdFor = (name: GameJobName, entityId: string) =>
  `${name}_${entityId}`;

export const scheduleGameJob = async (
  name: GameJobName,
  entityId: string,
  delayMs: number,
) => {
  const jobId = jobIdFor(name, entityId);
  await withDeadline(gameQueue.add(name, { entityId }, { delay: Math.max(0, delayMs), jobId }));
  return jobId;
};

/** Bulk add — one Redis round trip instead of one per job. */
export const scheduleGameJobs = async (
  jobs: Array<{ name: GameJobName; entityId: string; delayMs: number }>,
) => {
  if (jobs.length === 0) return;
  await withDeadline(gameQueue.addBulk(
    jobs.map((j) => ({
      name: j.name,
      data: { entityId: j.entityId },
      opts: { delay: Math.max(0, j.delayMs), jobId: jobIdFor(j.name, j.entityId) },
    })),
  ));
};

export const removeGameJob = async (jobId: string) => {
  const job = await withDeadline(gameQueue.getJob(jobId));
  if (job) {
    try { await withDeadline(job.remove()); }
    catch (err) {
      // An active worker may already own it. Its database claim will no-op
      // after cancellation; connection/timeouts must still reach the caller.
      if (!(err instanceof Error) || !/locked/i.test(err.message)) throw err;
    }
  }
};
