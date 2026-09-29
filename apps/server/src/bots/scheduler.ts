import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { getBotQueue, scheduleBotDecision } from "../lib/bot-queue";
import { BOT_LEASE_MS, rotateWorldCursor } from "./bot-runtime";
import type { BotDecisionJob } from "./types";

export interface BotSchedulerOptions {
  pollMs?: number;
  worldsPerSweep?: number;
  perWorldLimit?: number;
  maxClaimsPerSweep?: number;
  onError?: (error: unknown) => void;
}

/** Atomic indexed claims. An expired lease resumes its durable decision sequence. */
export async function claimDueBots(worldId: string, limit: number): Promise<BotDecisionJob[]> {
  const token = randomUUID();
  return prisma.$queryRaw<BotDecisionJob[]>(Prisma.sql`
    WITH due AS (
      SELECT b.id FROM "BotController" b
      JOIN "World" w ON w.id = b."worldId"
      WHERE b."worldId" = ${worldId} AND b.status = 'ACTIVE'
        AND b."nextDecisionAt" <= CURRENT_TIMESTAMP
        AND (b."leaseUntil" IS NULL OR b."leaseUntil" <= CURRENT_TIMESTAMP)
        AND w.status <> 'ARCHIVED' AND w."botSettings"->>'enabled' = 'true'
        AND COALESCE(w."botSettings"->'policy'->>'enabled', 'true') = 'true'
        AND EXISTS (SELECT 1 FROM "BotGlobalSettings" g WHERE g.id = 'global' AND g.enabled)
      ORDER BY b."nextDecisionAt", b.id
      LIMIT ${Math.min(32, Math.max(1, Math.floor(limit)))}
      FOR UPDATE OF b SKIP LOCKED
    )
    UPDATE "BotController" b SET
      "decisionSequence" = b."decisionSequence" + CASE WHEN b."leaseToken" IS NULL THEN 1 ELSE 0 END,
      "leaseToken" = ${token},
      "leaseUntil" = CURRENT_TIMESTAMP + ${BOT_LEASE_MS} * INTERVAL '1 millisecond',
      "updatedAt" = CURRENT_TIMESTAMP
    FROM due WHERE b.id = due.id
    RETURNING b.id AS "botId", b."leaseToken", b."decisionSequence"
  `);
}

export function startBotScheduler(options: BotSchedulerOptions = {}) {
  const pollMs = Math.max(250, options.pollMs ?? 1000);
  const worldsPerSweep = Math.max(1, Math.min(64, options.worldsPerSweep ?? 16));
  const perWorldLimit = Math.max(1, Math.min(32, options.perWorldLimit ?? 8));
  const maxClaims = Math.max(1, Math.min(256, options.maxClaimsPerSweep ?? 64));
  const onError = options.onError ?? ((error: unknown) => console.error("bot scheduler failed", error));
  let cursor: string | undefined;
  let closed = false;
  let pending: Promise<void> | undefined;
  const sweep = async () => {
    const global = await prisma.botGlobalSettings.findUnique({ where: { id: "global" } });
    if (!global?.enabled || closed) return;
    const counts = await getBotQueue().getJobCounts("wait", "active", "delayed", "paused");
    const backlog = Object.values(counts).reduce((total, count) => total + count, 0);
    // At the default two workers and 20s decision budget, ten admitted jobs fit
    // inside the 120s claim lease even during a slow sweep (100s worst case).
    if (backlog >= 10) return;
    const worlds = await prisma.world.findMany({
      where: { status: { not: "ARCHIVED" }, botSettings: { path: ["enabled"], equals: true },
        ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true }, orderBy: { id: "asc" }, take: worldsPerSweep,
    });
    cursor = rotateWorldCursor(worlds.map(w => w.id), worldsPerSweep);
    let remaining = Math.min(maxClaims, 10 - backlog);
    for (const world of worlds) {
      if (closed || remaining <= 0) break;
      let claims: BotDecisionJob[];
      try {
        claims = await claimDueBots(world.id, Math.min(perWorldLimit, remaining));
      } catch (error) {
        onError(error);
        continue;
      }
      remaining -= claims.length;
      // A Redis outage cannot lose a decision: Postgres leases expire and are reclaimed.
      const results = await Promise.allSettled(claims.map(scheduleBotDecision));
      results.forEach(result => { if (result.status === "rejected") onError(result.reason); });
      // Resume after the last visited world if the global batch cap cut a page short.
      if (remaining <= 0) cursor = world.id;
    }
  };
  const tick = () => {
    if (closed || pending) return;
    pending = sweep().catch(onError).finally(() => { pending = undefined; });
  };
  const timer = setInterval(tick, pollMs);
  timer.unref();
  tick();
  return {
    async close() { closed = true; clearInterval(timer); await pending; },
    /** Useful for an operator-triggered wake without overlapping a sweep. */
    tick,
  };
}

/** Coalesced wakeup; an event never creates a second lease or bypasses activity gates. */
export async function wakeBot(botId: string, debounceSeconds = 10): Promise<void> {
  const due = new Date(Date.now() + Math.max(2, Math.min(60, Number.isFinite(debounceSeconds) ? debounceSeconds : 10)) * 1000);
  // While leased, nextDecisionAt still holds the original overdue time. A separate
  // marker coalesces events without losing them when the worker saves its next due time.
  await prisma.$executeRaw(Prisma.sql`
    UPDATE "BotController" SET
      "nextDecisionAt" = CASE WHEN "leaseToken" IS NULL THEN LEAST("nextDecisionAt", ${due}) ELSE "nextDecisionAt" END,
      "wakeRequestedAt" = CASE WHEN "leaseToken" IS NOT NULL THEN LEAST("wakeRequestedAt", ${due}) ELSE NULL END,
      "updatedAt" = CURRENT_TIMESTAMP
    WHERE id = ${botId} AND status = 'ACTIVE'
  `);
}
