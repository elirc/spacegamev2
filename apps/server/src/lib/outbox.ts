import type { Prisma } from "@prisma/client";
import { gameTx, type Tx } from "./prisma";
import { scheduleGameJobs, removeGameJob, type GameJobName } from "./queues";
import { emitToAlliance, emitToPlayer } from "./socket";
import { pushToPlayer } from "./push";

export interface Effects {
  jobs: Array<{ name: GameJobName; entityId: string; delayMs: number }>;
  removeJobs: string[];
  emits: Array<{ playerId?: string; allianceId?: string; event: string; payload: unknown }>;
  pushes: Array<{ playerId: string; title: string; body: string; data?: Record<string, unknown> }>;
}
type StoredEffects = Omit<Effects, "jobs"> & { jobs: Array<{ name: GameJobName; entityId: string; dueAt: number }> };

/** A new effect buffer for EACH transaction attempt, persisted with game state. */
export async function effectsTx<T>(fn: (tx: Tx, fx: Effects) => Promise<T>): Promise<T> {
  const result = await gameTx(async (tx) => {
    const fx: Effects = { jobs: [], removeJobs: [], emits: [], pushes: [] };
    const value = await fn(tx, fx);
    if (fx.jobs.length + fx.removeJobs.length + fx.emits.length + fx.pushes.length) {
      const payload = { ...fx, jobs: fx.jobs.map(({ delayMs, ...job }) => ({ ...job, dueAt: Date.now() + delayMs })) };
      await tx.gameOutbox.create({ data: { payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue } });
    }
    return value;
  });
  // A failed delivery leaves the row for the sweeper. Never fail a committed action.
  await flushOutbox();
  return result;
}

let flushing = false;
export async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (let i = 0; i < 100; i++) {
      const delivered = await gameTx(async (tx) => {
        const [row] = await tx.$queryRaw<Array<{ id: string; payload: StoredEffects }>>`
          SELECT id, payload FROM "GameOutbox" ORDER BY "createdAt", id LIMIT 1 FOR UPDATE SKIP LOCKED`;
        if (!row) return false;
        const fx = row.payload;
        // Realtime updates are independent of Redis scheduling. Duplicate
        // invalidations on retry are harmless; reports remain the durable inbox.
        for (const e of fx.emits) {
          if (e.playerId) emitToPlayer(e.playerId, e.event, e.payload);
          if (e.allianceId) emitToAlliance(e.allianceId, e.event, e.payload);
        }
        for (const p of fx.pushes) await pushToPlayer(p.playerId, p.title, p.body, p.data);
        await Promise.all(fx.removeJobs.map(removeGameJob));
        await scheduleGameJobs(fx.jobs.map(({ dueAt, ...job }) => ({ ...job, delayMs: dueAt - Date.now() })));
        await tx.gameOutbox.delete({ where: { id: row.id } });
        return true;
      });
      if (!delivered) break;
    }
  } catch (err) {
    console.error("outbox delivery deferred", err);
  } finally {
    flushing = false;
  }
}
