import { prisma } from "../lib/prisma";
import type { GameJobName } from "../lib/queues";

export interface PendingTimer { id: string; name: GameJobName; at: Date; startedAt: Date; rank: number }

/** One head per stream is enough to select the next committed event. Re-query
 * after each event because arrivals can create returns earlier than old heads. */
export async function nextPendingTimer(cutoff: Date, villageId?: string, worldId?: string): Promise<PendingTimer | undefined> {
  const eventWorldId = worldId ?? (villageId ? (await prisma.village.findUnique({ where: { id: villageId }, select: { worldId: true } }))?.worldId : undefined);
  const villageWorld = worldId ? { worldId } : {};
  const eventWorld = eventWorldId ? { worldId: eventWorldId } : {};
  const [build, train, command, shipment, start, end] = await Promise.all([
    prisma.buildQueueItem.findFirst({ where: { ...(villageId ? { villageId } : {}), ...(worldId ? { village: villageWorld } : {}), completesAt: { lte: cutoff } }, orderBy: [{ completesAt: "asc" }, { startsAt: "asc" }, { id: "asc" }] }),
    prisma.trainQueueItem.findFirst({ where: { ...(villageId ? { villageId } : {}), ...(worldId ? { village: villageWorld } : {}), completesAt: { lte: cutoff } }, orderBy: [{ completesAt: "asc" }, { startsAt: "asc" }, { id: "asc" }] }),
    prisma.command.findFirst({ where: { ...(villageId ? { targetVillageId: villageId } : {}), ...(worldId ? { targetVillage: villageWorld } : {}), status: "MARCHING", arrivesAt: { lte: cutoff } }, orderBy: [{ arrivesAt: "asc" }, { departedAt: "asc" }, { id: "asc" }] }),
    prisma.tradeShipment.findFirst({ where: { ...(villageId ? { toVillageId: villageId } : {}), ...(worldId ? { toVillage: villageWorld } : {}), status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { lte: cutoff } }, orderBy: [{ arrivesAt: "asc" }, { departedAt: "asc" }, { id: "asc" }] }),
    prisma.event.findFirst({ where: { ...eventWorld, status: "SCHEDULED", startsAt: { lte: cutoff } }, orderBy: [{ startsAt: "asc" }, { id: "asc" }] }),
    prisma.event.findFirst({ where: { ...eventWorld, status: "ACTIVE", endsAt: { lte: cutoff } }, orderBy: [{ endsAt: "asc" }, { id: "asc" }] }),
  ]);
  const timers: PendingTimer[] = [];
  if (build) timers.push({ id: build.id, name: "build.complete", at: build.completesAt, startedAt: build.startsAt, rank: 0 });
  if (train) timers.push({ id: train.id, name: "train.complete", at: train.completesAt, startedAt: train.startsAt, rank: 1 });
  if (command) timers.push({ id: command.id, name: command.kind === "RETURN" ? "command.return" : "command.arrive", at: command.arrivesAt, startedAt: command.departedAt, rank: 2 });
  if (shipment) timers.push({ id: shipment.id, name: shipment.status === "RETURNING" ? "trade.return" : "trade.arrive", at: shipment.arrivesAt, startedAt: shipment.departedAt, rank: 3 });
  if (start) timers.push({ id: start.id, name: "event.start", at: start.startsAt, startedAt: start.startsAt, rank: -1 });
  if (end) timers.push({ id: end.id, name: "event.end", at: end.endsAt, startedAt: end.startsAt, rank: 4 });
  return timers.sort((a, b) => a.at.getTime() - b.at.getTime() || a.rank - b.rank || a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id))[0];
}
