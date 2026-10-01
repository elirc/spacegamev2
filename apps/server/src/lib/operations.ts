import { prisma } from "./prisma";
import { producerRedis } from "./redis";
import { withDeadline } from "./deadline";

export async function readiness() {
  const results = await Promise.allSettled([
    withDeadline(prisma.$queryRaw`SELECT 1`), withDeadline(producerRedis.ping()),
  ]);
  return { database: results[0].status === "fulfilled", scheduler: results[1].status === "fulfilled" };
}

export async function gameMetrics() {
  const [timers] = await prisma.$queryRaw<Array<{ overdue: number; oldestDueAt: Date | null }>>`
    SELECT COUNT(*)::int AS overdue, MIN(due) AS "oldestDueAt" FROM (
      SELECT "completesAt" AS due FROM "BuildQueueItem" UNION ALL
      SELECT "completesAt" FROM "TrainQueueItem" UNION ALL
      SELECT "arrivesAt" FROM "Command" WHERE status = 'MARCHING' UNION ALL
      SELECT "arrivesAt" FROM "TradeShipment" WHERE status IN ('MARCHING', 'RETURNING') UNION ALL
      SELECT "endsAt" FROM "Event" WHERE status = 'ACTIVE'
    ) pending WHERE due < CURRENT_TIMESTAMP`;
  const [outbox, oldestOutbox, invalidEconomy] = await Promise.all([
    prisma.gameOutbox.count(), prisma.gameOutbox.findFirst({ orderBy: { createdAt: "asc" }, select: { createdAt: true } }),
    prisma.village.count({ where: { OR: [{ wood: { lt: 0 } }, { clay: { lt: 0 } }, { iron: { lt: 0 } }, { loyalty: { lt: 0 } }, { loyalty: { gt: 100 } }] } }),
  ]);
  return { overdueTimers: timers.overdue, timerLagMs: timers.oldestDueAt ? Date.now() - timers.oldestDueAt.getTime() : 0,
    outboxPending: outbox, outboxLagMs: oldestOutbox ? Date.now() - oldestOutbox.createdAt.getTime() : 0, invalidEconomyVillages: invalidEconomy };
}

/** Bounded hourly cleanup; retain audit/chat/offers for 90 days. */
export async function pruneOperationalHistory() {
  const cutoff = new Date(Date.now() - 90 * 86400_000);
  await prisma.$executeRaw`DELETE FROM "Session" WHERE id IN (SELECT id FROM "Session" WHERE "expiresAt" < CURRENT_TIMESTAMP LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "PasswordReset" WHERE id IN (SELECT id FROM "PasswordReset" WHERE "expiresAt" < CURRENT_TIMESTAMP LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "ActionAudit" WHERE id IN (SELECT id FROM "ActionAudit" WHERE "createdAt" < ${cutoff} LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "TradeOffer" WHERE id IN (SELECT id FROM "TradeOffer" WHERE status IN ('ACCEPTED', 'CANCELLED') AND "createdAt" < ${cutoff} LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "AllianceMessage" WHERE id IN (SELECT id FROM "AllianceMessage" WHERE "createdAt" < ${cutoff} LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "WorldMessage" WHERE id IN (SELECT id FROM "WorldMessage" WHERE "createdAt" < ${cutoff} LIMIT 5000)`;
  await prisma.$executeRaw`DELETE FROM "PointChange" WHERE id IN (SELECT c.id FROM "PointChange" c WHERE c."occurredAt" < ${cutoff}
    AND NOT EXISTS (SELECT 1 FROM "Event" e WHERE e."worldId" = c."worldId" AND e.type = 'POINTS_SPRINT' AND e.status <> 'FINISHED' AND e."startsAt" <= c."occurredAt") LIMIT 5000)`;
}
