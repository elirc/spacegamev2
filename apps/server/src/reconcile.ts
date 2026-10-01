import { prisma } from "./lib/prisma";
import { scheduleGameJobs, type GameJobName } from "./lib/queues";
import { msUntil } from "./lib/time";
import { flushOutbox } from "./lib/outbox";
import { gameMetrics, pruneOperationalHistory } from "./lib/operations";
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

  // Per-item error isolation: without it, ONE permanently-failing item (e.g.
  // a battle whose rimming respawn throws WORLD_FULL) aborts the whole sweep —
  // and because queries order by due-time asc, the poisoned item is first on
  // EVERY sweep, permanently killing the safety net for everything behind it.
  let failed = 0;
  const safely = async (label: string, id: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      failed++;
      console.error(`reconcile: ${label} ${id} failed`, err);
    }
  };

  // `take` bounds memory after long downtime; the next sweep (or the next
  // loop of startup reconciliation) picks up the remainder in order.
  const overdueBuilds = await prisma.buildQueueItem.findMany({
    where: { completesAt: { lte: cutoff } },
    orderBy: { completesAt: "asc" },
    take: batch,
  });
  for (const item of overdueBuilds) await safely("build", item.id, () => handleBuildComplete(item.id));

  const overdueTrains = await prisma.trainQueueItem.findMany({
    where: { completesAt: { lte: cutoff } },
    orderBy: { completesAt: "asc" },
    take: batch,
  });
  for (const item of overdueTrains) await safely("train", item.id, () => handleTrainComplete(item.id));

  const overdueCommands = await prisma.command.findMany({
    where: { status: "MARCHING", arrivesAt: { lte: cutoff } },
    orderBy: [{ arrivesAt: "asc" }, { departedAt: "asc" }, { id: "asc" }],
    take: batch,
  });
  for (const cmd of overdueCommands) {
    if (cmd.kind === "RETURN") await safely("return", cmd.id, () => handleCommandReturn(cmd.id));
    else await safely("arrival", cmd.id, () => handleCommandArrive(cmd.id));
  }

  const overdueShipments = await prisma.tradeShipment.findMany({
    where: { status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { lte: cutoff } },
    orderBy: { arrivesAt: "asc" },
    take: batch,
  });
  for (const s of overdueShipments) {
    if (s.status === "MARCHING") await safely("trade", s.id, () => handleTradeArrive(s.id));
    else await safely("trade-return", s.id, () => handleTradeReturn(s.id));
  }

  const overdueEventStarts = await prisma.event.findMany({
    where: { status: "SCHEDULED", startsAt: { lte: cutoff } },
  });
  for (const e of overdueEventStarts) await safely("event-start", e.id, () => handleEventStart(e.id));
  const overdueEventEnds = await prisma.event.findMany({
    where: { status: "ACTIVE", endsAt: { lte: cutoff } },
  });
  for (const e of overdueEventEnds) await safely("event-end", e.id, () => handleEventEnd(e.id));

  // keep the public event cadence alive (idempotent)
  await ensureUpcomingEvents().catch((err) => console.error("ensure events failed", err));
  await flushOutbox();

  // failures don't count as progress — otherwise boot's drain loop would spin
  // its full pass budget re-attempting the same poisoned items
  return Math.max(
    0,
    overdueBuilds.length +
      overdueTrains.length +
      overdueCommands.length +
      overdueShipments.length +
      overdueEventStarts.length +
      overdueEventEnds.length -
      failed,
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
      console.log(JSON.stringify({ event: "game.metrics", ...await gameMetrics() }));
      if (Date.now() - lastTokenCleanup >= TOKEN_CLEANUP_EVERY_MS) {
        lastTokenCleanup = Date.now();
        await pruneOperationalHistory();
        const purged = await prisma.refreshToken.deleteMany({
          where: { expiresAt: { lt: new Date() } },
        });
        if (purged.count > 0) console.log(`reconcile: purged ${purged.count} expired refresh tokens`);
        // Nothing else ever deleted historical rows, so on an active world
        // Report / resolved Command / DONE TradeShipment become the dominant
        // tables within months and slow every hot MARCHING/aggregate scan.
        // Retention: reports 30d, resolved commands 7d, done shipments 25h
        // (the anti-pushing aggregate only looks back 24h).
        const cutoffCmd = new Date(Date.now() - 7 * 24 * 3_600_000);
        const oldCommands = await prisma.command.findMany({
          where: { status: { in: ["RESOLVED", "CANCELLED"] }, arrivesAt: { lt: cutoffCmd } },
          select: { id: true },
          take: 5000, // bounded per sweep; the next hour takes the next slice
        });
        if (oldCommands.length > 0) {
          const ids = oldCommands.map((c) => c.id);
          await prisma.commandUnit.deleteMany({ where: { commandId: { in: ids } } });
          await prisma.command.deleteMany({ where: { id: { in: ids } } });
        }
        // bounded like the command prune — an unbounded first DELETE on a
        // months-old world would be a minutes-long, lock-heavy statement
        const oldReportRows = await prisma.report.findMany({
          where: { createdAt: { lt: new Date(Date.now() - 30 * 24 * 3_600_000) } },
          select: { id: true },
          take: 5000,
        });
        const oldReports =
          oldReportRows.length > 0
            ? await prisma.report.deleteMany({ where: { id: { in: oldReportRows.map((r) => r.id) } } })
            : { count: 0 };
        const oldShipmentRows = await prisma.tradeShipment.findMany({
          where: { status: "DONE", arrivesAt: { lt: new Date(Date.now() - 25 * 3_600_000) } },
          select: { id: true },
          take: 5000,
        });
        const oldShipments =
          oldShipmentRows.length > 0
            ? await prisma.tradeShipment.deleteMany({
                where: { id: { in: oldShipmentRows.map((s) => s.id) } },
              })
            : { count: 0 };
        if (oldCommands.length + oldReports.count + oldShipments.count > 0) {
          console.log(
            `reconcile: pruned ${oldCommands.length} commands, ${oldReports.count} reports, ${oldShipments.count} shipments`,
          );
        }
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

  // Re-schedule future jobs (idempotent thanks to deterministic jobIds).
  // Chunked reads + addBulk: one Redis round trip per ~500 jobs instead of one
  // per job — a big world's restart used to serialize tens of thousands of
  // queue.add calls before boot finished.
  const CHUNK = 500;
  const scheduleChunked = async (jobs: Array<{ name: GameJobName; entityId: string; delayMs: number }>) => {
    for (let i = 0; i < jobs.length; i += CHUNK) {
      await scheduleGameJobs(jobs.slice(i, i + CHUNK));
    }
  };

  const futureBuilds = await prisma.buildQueueItem.findMany({
    where: { completesAt: { gt: nowDate } },
    select: { id: true, completesAt: true },
  });
  await scheduleChunked(
    futureBuilds.map((item) => ({
      name: "build.complete" as const,
      entityId: item.id,
      delayMs: msUntil(item.completesAt),
    })),
  );
  const futureTrains = await prisma.trainQueueItem.findMany({
    where: { completesAt: { gt: nowDate } },
    select: { id: true, completesAt: true },
  });
  await scheduleChunked(
    futureTrains.map((item) => ({
      name: "train.complete" as const,
      entityId: item.id,
      delayMs: msUntil(item.completesAt),
    })),
  );
  const futureCommands = await prisma.command.findMany({
    where: { status: "MARCHING", arrivesAt: { gt: nowDate } },
    select: { id: true, kind: true, arrivesAt: true },
  });
  await scheduleChunked(
    futureCommands.map((cmd) => ({
      name: (cmd.kind === "RETURN" ? "command.return" : "command.arrive") as GameJobName,
      entityId: cmd.id,
      delayMs: msUntil(cmd.arrivesAt),
    })),
  );
  const futureShipments = await prisma.tradeShipment.findMany({
    where: { status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { gt: nowDate } },
    select: { id: true, status: true, arrivesAt: true },
  });
  await scheduleChunked(
    futureShipments.map((s) => ({
      name: (s.status === "MARCHING" ? "trade.arrive" : "trade.return") as GameJobName,
      entityId: s.id,
      delayMs: msUntil(s.arrivesAt),
    })),
  );
  const futureEvents = await prisma.event.findMany({
    where: { status: { in: ["SCHEDULED", "ACTIVE"] } },
    select: { id: true, status: true, startsAt: true, endsAt: true },
  });
  await scheduleChunked(
    futureEvents.flatMap((e) => [
      ...(e.status === "SCHEDULED" && e.startsAt > nowDate
        ? [{ name: "event.start" as const, entityId: e.id, delayMs: msUntil(e.startsAt) }]
        : []),
      ...(e.endsAt > nowDate
        ? [{ name: "event.end" as const, entityId: e.id, delayMs: msUntil(e.endsAt) }]
        : []),
    ]),
  );

  if (total > 0) console.log(`reconciled ${total} overdue timer(s)`);
}
