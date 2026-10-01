import { buildApp } from "./app";
import { env } from "./lib/env";
import { prisma } from "./lib/prisma";
import { gameQueue } from "./lib/queues";
import { redisConnection, rateLimitRedis, producerRedis } from "./lib/redis";
import { initSocket } from "./lib/socket";
import { startWorkers } from "./workers";
import { reconcile, startReconcileSweep } from "./reconcile";
import { ensureWorld } from "./services/worldgen";
import { ensureUpcomingEvents } from "./services/events";

async function main() {
  const app = await buildApp();

  await ensureWorld();

  // One process, two roles (Doc 01 §4): API + workers, split-ready
  const worker = startWorkers();

  await app.listen({ port: env.PORT, host: env.HOST });
  initSocket(app.server);

  // Graceful shutdown: without it every deploy hard-kills in-flight HTTP
  // responses and abandons active jobs mid-transaction (they then sit in the
  // stalled set ~30s; two unlucky consecutive deploys move a job to failed).
  // worker.close() waits for active jobs; app.close() drains HTTP.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`${signal} received — draining (10s cap)`);
    const deadline = setTimeout(() => process.exit(1), 10_000);
    deadline.unref();
    void Promise.allSettled([worker.close(), app.close()])
      .then(() => Promise.allSettled([gameQueue.close(), prisma.$disconnect()]))
      .then(() => {
        redisConnection.disconnect();
        rateLimitRedis.disconnect();
        producerRedis.disconnect();
        process.exit(0);
      });
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  // Redis is a scheduler; Postgres is the truth (Doc 01 §10.6).
  // A reconcile failure must NOT kill the boot: the 60s sweep retries the
  // same work, and a server that can't boot is strictly worse than one with
  // a delayed timer. (Individual items are already error-isolated inside.)
  // safety net for the commit-then-schedule gap (lost jobs resolve within ~60s)
  startReconcileSweep();
  // Event scheduling must not delay HTTP availability, even with many worlds
  // and an unavailable Redis producer. The sweep retries failed scheduling.
  void ensureUpcomingEvents().catch((err) => console.error("ensure events failed", err));
  void reconcile().catch((err) => console.error("startup reconcile failed", err));

  console.log(`Warband server on :${env.PORT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
