import { prisma } from "./lib/prisma";
import { scheduleGameJob } from "./lib/queues";
import { msUntil } from "./lib/time";
import {
  handleBuildComplete,
  handleCommandArrive,
  handleCommandReturn,
  handleTradeArrive,
  handleTradeReturn,
  handleTrainComplete,
} from "./workers/handlers";
import { ensureUpcomingEvents, handleEventEnd, handleEventStart } from "./services/events";

/**
 * Resolve everything whose completesAt/arrivesAt is in the past but is still
 * pending (its Redis job was lost to a crash, or the commit-then-schedule gap
 * swallowed it). Handlers are idempotent, so overlapping with live worker
 * jobs is safe. `graceMs` avoids racing jobs that are due right now.
 */
export async function resolveOverdue(graceMs = 0, batch = 1000) {
  const cutoff = new Date(Date.now() - graceMs);

  // `take` bounds memory after long downtime; the next sweep (or the next
  // loop of startup reconciliation) picks up the remainder in order.
  const overdueBuilds = await prisma.buildQueueItem.findMany({
    where: { completesAt: { lte: cutoff } },
    orderBy: { completesAt: "asc" },
    take: batch,
  });
  for (const item of overdueBuilds) await handleBuildComplete(item.id);

  const overdueTrains = await prisma.trainQueueItem.findMany({
    where: { completesAt: { lte: cutoff } },
    orderBy: { completesAt: "asc" },
    take: batch,
  });
  for (const item of overdueTrains) await handleTrainComplete(item.id);

  const overdueCommands = await prisma.command.findMany({
    where: { status: "MARCHING", arrivesAt: { lte: cutoff } },
    orderBy: [{ arrivesAt: "asc" }, { departedAt: "asc" }, { id: "asc" }],
    take: batch,
  });
  for (const cmd of overdueCommands) {
    if (cmd.kind === "RETURN") await handleCommandReturn(cmd.id);
    else await handleCommandArrive(cmd.id);
  }

  const overdueShipments = await prisma.tradeShipment.findMany({
    where: { status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { lte: cutoff } },
    orderBy: { arrivesAt: "asc" },
    take: batch,
  });
  for (const s of overdueShipments) {
    if (s.status === "MARCHING") await handleTradeArrive(s.id);
    else await handleTradeReturn(s.id);
  }

  const overdueEventStarts = await prisma.event.findMany({
    where: { status: "SCHEDULED", startsAt: { lte: cutoff } },
  });
  for (const e of overdueEventStarts) await handleEventStart(e.id);
  const overdueEventEnds = await prisma.event.findMany({
    where: { status: "ACTIVE", endsAt: { lte: cutoff } },
  });
  for (const e of overdueEventEnds) await handleEventEnd(e.id);

  // keep the public event cadence alive (idempotent)
  await ensureUpcomingEvents().catch((err) => console.error("ensure events failed", err));

  return (
    overdueBuilds.length +
    overdueTrains.length +
    overdueCommands.length +
    overdueShipments.length +
    overdueEventStarts.length +
    overdueEventEnds.length
  );
}

/**
 * Periodic safety net for the commit-then-schedule gap: a crash (or Redis
 * outage) between a DB commit and its BullMQ add leaves the row pending with
 * no job. The sweep turns "stuck until next restart" into "stuck ≤60s".
 */
export function startReconcileSweep(intervalMs = 60_000) {
  // in-flight guard: a sweep slower than the interval (big overdue backlog)
  // must not overlap the next tick — overlapping sweeps double-walk the same
  // rows and race ensureUpcomingEvents' check-then-create.
  let running = false;
  // expired refresh tokens are otherwise only cleaned opportunistically when
  // that user refreshes — abandoned accounts would accumulate rows forever
  let lastTokenCleanup = 0;
  const TOKEN_CLEANUP_EVERY_MS = 60 * 60_000;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await resolveOverdue(10_000);
      if (Date.now() - lastTokenCleanup >= TOKEN_CLEANUP_EVERY_MS) {
        lastTokenCleanup = Date.now();
        const purged = await prisma.refreshToken.deleteMany({
          where: { expiresAt: { lt: new Date() } },
        });
        if (purged.count > 0) console.log(`reconcile: purged ${purged.count} expired refresh tokens`);
      }
    } catch (err) {
      console.error("reconcile sweep failed", err);
    } finally {
      running = false;
    }
  }, intervalMs);
  timer.unref();
  return timer;
}

/**
 * Startup reconciliation (Doc 01 §10.6): resolve overdue work, then
 * re-schedule future jobs. Deterministic jobIds make double-adds a no-op.
 */
export async function reconcile() {
  const nowDate = new Date();
  // resolveOverdue is batched — drain fully at boot (bounded: each pass only
  // re-finds rows that are still pending, so a clean pass returns 0)
  let total = 0;
  for (let pass = 0; pass < 20; pass++) {
    const n = await resolveOverdue();
    total += n;
    if (n === 0) break;
  }

  // Re-schedule future jobs (idempotent thanks to deterministic jobIds)
  const futureBuilds = await prisma.buildQueueItem.findMany({
    where: { completesAt: { gt: nowDate } },
  });
  for (const item of futureBuilds) {
    await scheduleGameJob("build.complete", item.id, msUntil(item.completesAt));
  }
  const futureTrains = await prisma.trainQueueItem.findMany({
    where: { completesAt: { gt: nowDate } },
  });
  for (const item of futureTrains) {
    await scheduleGameJob("train.complete", item.id, msUntil(item.completesAt));
  }
  const futureCommands = await prisma.command.findMany({
    where: { status: "MARCHING", arrivesAt: { gt: nowDate } },
  });
  for (const cmd of futureCommands) {
    const name = cmd.kind === "RETURN" ? "command.return" : "command.arrive";
    await scheduleGameJob(name, cmd.id, msUntil(cmd.arrivesAt));
  }
  const futureShipments = await prisma.tradeShipment.findMany({
    where: { status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { gt: nowDate } },
  });
  for (const s of futureShipments) {
    const name = s.status === "MARCHING" ? "trade.arrive" : "trade.return";
    await scheduleGameJob(name, s.id, msUntil(s.arrivesAt));
  }
  const futureEvents = await prisma.event.findMany({
    where: { status: { in: ["SCHEDULED", "ACTIVE"] } },
  });
  for (const e of futureEvents) {
    if (e.status === "SCHEDULED" && e.startsAt > nowDate) {
      await scheduleGameJob("event.start", e.id, msUntil(e.startsAt));
    }
    if (e.endsAt > nowDate) {
      await scheduleGameJob("event.end", e.id, msUntil(e.endsAt));
    }
  }

  if (total > 0) console.log(`reconciled ${total} overdue timer(s)`);
}
