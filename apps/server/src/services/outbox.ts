import type { Prisma } from "@prisma/client";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { gameQueue, scheduleGameJob, type GameJobName } from "../lib/queues";
import { emitToAlliance, emitToPlayer, refreshAllianceRoom } from "../lib/socket";
import { pushToPlayer } from "../lib/push";
import { notifyReport } from "./reports";
import { botConfigSchema } from "@warband/shared";
import { wakeBot } from "../bots/scheduler";

export type OutboxKind = "SCHEDULE_JOB" | "REMOVE_JOB" | "INCOMING_ATTACK" | "ALLIANCE_JOINED" | "REPORT_NOTIFICATION" | "BOT_DEFEATED" | "BOT_WAKE" | "SOCKET_EVENT" | "PUSH_NOTIFICATION";

async function wakePlayer(playerId: string) {
  const bot = await prisma.botController.findUnique({ where: { playerId }, select: { id: true, effectiveConfig: true } });
  if (!bot) return;
  const config = botConfigSchema.safeParse(bot.effectiveConfig);
  if (!config.success) return;
  await wakeBot(bot.id, config.data.activity.urgentDebounceSeconds);
}
export async function enqueueOutbox(tx: Tx, kind: OutboxKind, payload: unknown) {
  return tx.botOutbox.create({ data: { kind, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
}

async function deliver(kind: string, payload: Prisma.JsonValue) {
  const p = payload as Record<string, any>;
  switch (kind) {
    case "SOCKET_EVENT":
      if (p.playerId) emitToPlayer(p.playerId, p.event, p.payload);
      if (p.allianceId) emitToAlliance(p.allianceId, p.event, p.payload);
      return;
    case "PUSH_NOTIFICATION":
      await pushToPlayer(p.playerId, p.title, p.body, p.data);
      return;
    case "BOT_WAKE":
      await wakePlayer(p.playerId);
      return;
    case "BOT_DEFEATED":
      if (await prisma.village.count({ where: { playerId: p.playerId } }) === 0) {
        await prisma.botController.updateMany({ where: { playerId: p.playerId, status: { notIn: ["RETIRED", "REMOVED"] } }, data: { status: "DEFEATED", leaseToken: null, leaseUntil: null, lastError: "All villages lost" } });
      }
      return;
    case "REPORT_NOTIFICATION":
      notifyReport(p.playerId, p.report, p.notification);
      return;
    case "ALLIANCE_JOINED":
      refreshAllianceRoom(p.playerId, null, p.allianceId);
      emitToAlliance(p.allianceId, "alliance:member-joined", { playerId: p.playerId, name: p.name });
      emitToPlayer(p.playerId, "alliance:joined", { allianceId: p.allianceId });
      return;
    case "SCHEDULE_JOB":
      // A reschedule is one durable operation: removal always precedes insertion.
      if (p.replaceJobId) {
        const previous = await gameQueue.getJob(p.replaceJobId);
        if (previous) await previous.remove();
      }
      await scheduleGameJob(p.name as GameJobName, p.entityId, new Date(p.dueAt).getTime() - Date.now());
      return;
    case "REMOVE_JOB": {
      const job = await gameQueue.getJob(p.jobId);
      if (job) await job.remove();
      return;
    }
    case "INCOMING_ATTACK":
      await wakePlayer(p.playerId);
      emitToPlayer(p.playerId, "command:incoming", p.notification);
      await pushToPlayer(p.playerId, "⚔️ Incoming attack!",
        `An attack arrives at ${new Date(p.notification.arrivesAt).toUTCString()}`,
        { screen: "village", villageId: p.notification.targetVillageId });
      if (p.allianceId) emitToAlliance(p.allianceId, "alliance:incoming-attack", p.notification);
      return;
    default: throw new Error(`Unknown outbox kind ${kind}`);
  }
}

/** At-least-once delivery, with row locks preventing concurrent consumers. Queue IDs dedupe retries.
 * Notifications carry commandId so clients can dedupe the crash-after-send case. */
export async function processBotOutbox(limit = 100, ids?: string[]): Promise<number> {
  const cutoff = new Date();
  const pending = await prisma.botOutbox.findMany({
    where: { status: "PENDING", availableAt: { lte: cutoff }, ...(ids ? { id: { in: ids } } : {}) },
    orderBy: [{ availableAt: "asc" }, { id: "asc" }], take: Math.max(1, Math.min(1000, limit)), select: { id: true },
  });
  let completed = 0;
  for (const row of pending) {
    const delivered = await gameTx(async tx => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "BotOutbox" WHERE id = ${row.id} AND status = 'PENDING' AND "availableAt" <= ${cutoff} FOR UPDATE SKIP LOCKED`;
      if (!locked.length) return false;
      const current = await tx.botOutbox.findUniqueOrThrow({ where: { id: row.id } });
      try {
        await deliver(current.kind, current.payload);
        await tx.botOutbox.update({ where: { id: row.id }, data: { status: "DONE", completedAt: new Date(), attempts: { increment: 1 }, lastError: null } });
        return true;
      } catch (error) {
        await tx.botOutbox.update({ where: { id: row.id }, data: {
          attempts: { increment: 1 }, lastError: String(error).slice(0, 1000),
          availableAt: new Date(Date.now() + Math.min(300_000, 1000 * 2 ** Math.min(current.attempts, 8))),
        } });
        return false;
      }
    });
    if (delivered) completed++;
  }
  return completed;
}
