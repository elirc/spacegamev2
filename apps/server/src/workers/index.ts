import { Worker } from "bullmq";
import { GAME_QUEUE, type GameJobData, type GameJobName } from "../lib/queues";
import { redisConnection } from "../lib/redis";
import {
  handleBuildComplete,
  handleCommandArrive,
  handleCommandReturn,
  handleTradeArrive,
  handleTradeReturn,
  handleTrainComplete,
} from "./handlers";
import { handleEventEnd, handleEventStart } from "../services/events";
import { env } from "../lib/env";

/**
 * Single worker, concurrency WORKER_CONCURRENCY. Same-tick ordering (Doc 01
 * §10.5) no longer depends on serialized processing: every command job walks
 * its village's due list in (arrivesAt, departedAt, id) order, and atomic
 * claims + row locks serialize same-village work across concurrent handlers
 * (see handlers.ts). Different villages resolve in parallel — that's what
 * lets a thousand-attack wave drain in seconds instead of minutes.
 * Redis schedules; Postgres is truth.
 */
export function startWorkers() {
  const worker = new Worker<GameJobData>(
    GAME_QUEUE,
    async (job) => {
      const name = job.name as GameJobName;
      const { entityId } = job.data;
      switch (name) {
        case "build.complete":
          return handleBuildComplete(entityId);
        case "train.complete":
          return handleTrainComplete(entityId);
        case "command.arrive":
          return handleCommandArrive(entityId);
        case "command.return":
          return handleCommandReturn(entityId);
        case "trade.arrive":
          return handleTradeArrive(entityId);
        case "trade.return":
          return handleTradeReturn(entityId);
        case "event.start":
          return handleEventStart(entityId).then(() => undefined);
        case "event.end":
          return handleEventEnd(entityId).then(() => undefined);
        default:
          console.warn("Unknown job", name);
      }
    },
    { connection: redisConnection, concurrency: env.WORKER_CONCURRENCY },
  );
  worker.on("failed", (job, err) => {
    console.error(`job ${job?.name}:${job?.data.entityId} failed`, err);
  });
  // MANDATORY: BullMQ Workers emit "error" for run-loop/Redis-level problems
  // (lock renewal on a dropped connection, etc). An EventEmitter "error" with
  // no listener throws — which here would kill the combined API+worker
  // process over a transient Redis blip. Jobs recover via retry + reconcile.
  worker.on("error", (err) => {
    console.error("worker error (non-fatal, jobs recover via retry/reconcile)", err);
  });
  return worker;
}
