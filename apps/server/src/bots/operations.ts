import { Prisma } from "@prisma/client";
import { z } from "zod";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { getBotQueue } from "../lib/bot-queue";
import { gameQueue } from "../lib/queues";
import { GameError } from "../services/economy";
import { auditBot } from "./lifecycle";

const DAY = 86_400_000;
export const BOT_RETENTION = { actionDays: 30, completedOutboxDays: 7, maxBatch: 500 } as const;
export const botCleanupSchema = z.object({
  worldId: z.string().uuid(), limit: z.number().int().min(1).max(BOT_RETENTION.maxBatch).default(100),
  includeGlobalOutbox: z.boolean().default(false),
}).strict();
type CleanupInput = z.infer<typeof botCleanupSchema>;
const age = (date: Date | null, now: Date) => date ? Math.max(0, now.getTime() - date.getTime()) : null;

async function requireWorld(tx: Tx, worldId: string) {
  if (!await tx.world.findUnique({ where: { id: worldId }, select: { id: true } })) {
    throw new GameError("NOT_FOUND", "World not found");
  }
}

async function queueCounts(queue: ReturnType<typeof getBotQueue> | typeof gameQueue) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const counts = await Promise.race([
      queue.getJobCounts("wait", "active", "delayed", "failed", "completed", "paused"),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Queue metrics timeout")), 1500); }),
    ]);
    return { available: true, counts };
  } catch { return { available: false, counts: null }; }
  finally { if (timer) clearTimeout(timer); }
}

/** Scalar aggregates and bounded metadata only; never export leases, payloads or error text. */
export async function readBotOperations(worldId: string, now = new Date()) {
  await requireWorld(prisma, worldId);
  const since = new Date(now.getTime() - DAY);
  const dueWhere = { worldId, status: "ACTIVE", nextDecisionAt: { lte: now } };
  const [statuses, due, failures, rejections, recentRejections, pending, outboxErrors, botQueue, games] = await Promise.all([
    prisma.botController.groupBy({ by: ["status"], where: { worldId }, _count: { _all: true } }),
    prisma.botController.aggregate({ where: dueWhere, _count: { _all: true }, _min: { nextDecisionAt: true } }),
    prisma.botController.aggregate({ where: { worldId, failureCount: { gt: 0 } }, _count: { _all: true }, _sum: { failureCount: true } }),
    prisma.botAction.count({ where: { bot: { worldId }, status: "REJECTED", createdAt: { gte: since } } }),
    prisma.botAction.findMany({ where: { bot: { worldId }, status: "REJECTED", createdAt: { gte: since } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 20,
      select: { id: true, botId: true, kind: true, createdAt: true } }),
    prisma.botOutbox.aggregate({ where: { status: "PENDING" }, _count: { _all: true }, _min: { availableAt: true } }),
    prisma.botOutbox.count({ where: { status: "PENDING", lastError: { not: null } } }),
    queueCounts(getBotQueue()), queueCounts(gameQueue),
  ]);
  return {
    observedAt: now, worldId,
    controllers: { byStatus: Object.fromEntries(statuses.map(row => [row.status, row._count._all])),
      due: due._count._all, oldestDueAt: due._min.nextDecisionAt, dueLagMs: age(due._min.nextDecisionAt, now),
      failingControllers: failures._count._all, consecutiveFailedDecisions: failures._sum.failureCount ?? 0 },
    rejections: { since, count: rejections, recent: recentRejections },
    infrastructure: { scope: "global", queues: { bot: botQueue, game: games }, outbox: {
      pending: pending._count._all, oldestAvailableAt: pending._min.availableAt,
      lagMs: age(pending._min.availableAt, now), pendingWithErrors: outboxErrors,
    } },
    retention: BOT_RETENTION,
  };
}

async function cleanupCandidates(tx: Tx, input: CleanupInput, now: Date, lock: boolean) {
  const actionBefore = new Date(now.getTime() - BOT_RETENTION.actionDays * DAY);
  const completedOutboxBefore = new Date(now.getTime() - BOT_RETENTION.completedOutboxDays * DAY);
  // Lock controllers as well as receipts. A worker cannot install/change a saved
  // plan between this predicate and deletion; busy controllers are skipped.
  // Malformed pending sequences are conservatively protected too.
  const actions = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT a.id FROM "BotController" b JOIN "BotAction" a ON a."botId" = b.id
    WHERE b."worldId" = ${input.worldId} AND a."createdAt" < ${actionBefore}
      AND b."decisionSequence" > a."decisionSequence"
      AND (b.state->'pendingDecision' IS NULL OR b.state->'pendingDecision' = 'null'::jsonb
        OR CASE WHEN (b.state->'pendingDecision'->>'sequence') ~ '^[0-9]+$'
          THEN (b.state->'pendingDecision'->>'sequence')::numeric <> a."decisionSequence" ELSE false END)
    ORDER BY a."createdAt", a.id LIMIT ${input.limit}
    ${lock ? Prisma.sql`FOR UPDATE OF b, a SKIP LOCKED` : Prisma.empty}
  `);
  const outbox = input.includeGlobalOutbox ? await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    SELECT id FROM "BotOutbox" WHERE status = 'DONE' AND "completedAt" < ${completedOutboxBefore}
    ORDER BY "completedAt", id LIMIT ${input.limit}
    ${lock ? Prisma.sql`FOR UPDATE SKIP LOCKED` : Prisma.empty}
  `) : [];
  return { actions, outbox, actionBefore, completedOutboxBefore };
}

/** Explicit operator batches only. No automatic deletion, no gameplay/history changes. */
export async function cleanupBotOperations(input: CleanupInput, adminId?: string, now = new Date()) {
  return gameTx(async tx => {
    await requireWorld(tx, input.worldId);
    const batch = await cleanupCandidates(tx, input, now, adminId !== undefined);
    if (adminId !== undefined) {
      await tx.botAction.deleteMany({ where: { id: { in: batch.actions.map(row => row.id) } } });
      await tx.botOutbox.deleteMany({ where: { id: { in: batch.outbox.map(row => row.id) } } });
    }
    const result = { mode: adminId === undefined ? "preview" : "apply", worldId: input.worldId,
      limitPerTable: input.limit, actionBefore: batch.actionBefore, completedOutboxBefore: batch.completedOutboxBefore,
      actionReceipts: batch.actions.length, completedOutbox: batch.outbox.length,
      outboxScope: input.includeGlobalOutbox ? "global" : "excluded",
      batchFull: batch.actions.length === input.limit || batch.outbox.length === input.limit };
    if (adminId !== undefined) await auditBot(tx, adminId, "bot.retention", result);
    return result;
  });
}
