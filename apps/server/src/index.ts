import { buildApp } from "./app";
import { env } from "./lib/env";
import { initSocket } from "./lib/socket";
import { startWorkers } from "./workers";
import { reconcile, startReconcileSweep } from "./reconcile";
import { ensureWorld } from "./services/worldgen";
import { ensureUpcomingEvents } from "./services/events";
import { startBotWorkers } from "./bots/worker";
import { startBotScheduler } from "./bots/scheduler";
import { closeBotQueue } from "./lib/bot-queue";
import { processBotOutbox } from "./services/outbox";

async function main() {
  const app = await buildApp();

  await ensureWorld();
  // keep the public event cadence alive from the very first boot
  await ensureUpcomingEvents().catch((err) => console.error("ensure events failed", err));

  // One process, two roles (Doc 01 §4): API + workers, split-ready
  // Finish historical events before accepting mutations or running live jobs.
  await reconcile();
  const gameWorker = startWorkers();
  let botWorker: ReturnType<typeof startBotWorkers> | undefined;
  let botScheduler: ReturnType<typeof startBotScheduler> | undefined;
  let reconcileTimer: ReturnType<typeof startReconcileSweep> | undefined;
  let outboxPending: Promise<unknown> | undefined;
  // Deliver already committed effects even when all bot decision gates are disabled.
  const outboxTimer = setInterval(() => {
    if (outboxPending) return;
    outboxPending = processBotOutbox(100)
      .catch((error: unknown) => console.error("bot outbox delivery failed", error))
      .finally(() => { outboxPending = undefined; });
  }, 1000);
  outboxTimer.unref();
  app.addHook("onClose", async () => {
    clearInterval(outboxTimer);
    if (reconcileTimer) clearInterval(reconcileTimer);
    await botScheduler?.close();
    await botWorker?.close();
    await outboxPending;
    await processBotOutbox(100).catch((error: unknown) => console.error("final outbox delivery failed", error));
    await closeBotQueue();
    await gameWorker.close();
  });

  await app.listen({ port: env.PORT, host: env.HOST });
  initSocket(app.server);

  // Redis is a scheduler; Postgres is the truth (Doc 01 §10.6)
  // safety net for the commit-then-schedule gap (lost jobs resolve within ~60s)
  reconcileTimer = startReconcileSweep();
  // Existing worlds remain disabled; both global and per-world gates require opt-in.
  botWorker = startBotWorkers();
  botScheduler = startBotScheduler();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await app.close();
    process.exit(0);
  };
  process.once("SIGINT", () => { void shutdown(); });
  process.once("SIGTERM", () => { void shutdown(); });

  console.log(`Warband server on :${env.PORT}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
