import { prisma } from "./lib/prisma";
import { scheduleGameJob } from "./lib/queues";
import { msUntil } from "./lib/time";
import { resolveCommittedTimer } from "./workers/handlers";
import { nextPendingTimer } from "./services/pending-timers";
import { atGameTime } from "./lib/time";
import { ensureUpcomingEvents, handleEventEnd, handleEventStart } from "./services/events";

/**
 * Resolve everything whose completesAt/arrivesAt is in the past but is still
 * pending (its Redis job was lost to a crash, or the commit-then-schedule gap
 * swallowed it). Handlers are idempotent, so overlapping with live worker
 * jobs is safe. `graceMs` avoids racing jobs that are due right now.
 */
export async function resolveOverdue(graceMs = 0, batch = 1000) {
  const cutoff = new Date(Date.now() - graceMs);

  let completed = 0;
  while (completed < Math.max(1, batch)) {
    const timer = await nextPendingTimer(cutoff);
    if (!timer) break;
    if (timer.name === "event.start") await atGameTime(timer.at, () => handleEventStart(timer.id));
    else if (timer.name === "event.end") await atGameTime(timer.at, () => handleEventEnd(timer.id));
    else await resolveCommittedTimer(timer);
    completed++;
  }
  await ensureUpcomingEvents().catch((err) => console.error("ensure events failed", err));
  return completed;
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
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await resolveOverdue(10_000);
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
  for (;;) {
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
