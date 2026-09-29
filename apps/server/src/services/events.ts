import { EVENT_LABELS, EVENT_TYPES, type EventType } from "@warband/shared";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { addMs, now } from "../lib/time";
import { depositResources } from "./economy";
import { createReport } from "./reports";
import { enqueueOutbox } from "./outbox";
import { nextPendingTimer } from "./pending-timers";
import { resolveCommittedTimer } from "../workers/handlers";

/** Custom computer entrants need explicit world and individual permission. */
async function eligibleEventPlayers(worldId: string, tx: Tx, playerId?: string) {
  return tx.player.findMany({ where: { worldId, ...(playerId ? { id: playerId } : {}), OR: [
    { user: { accountKind: "HUMAN" } },
    { user: { accountKind: "COMPUTER" },
      botController: { effectiveConfig: { path: ["engagement", "events"], equals: true } },
      world: { botSettings: { path: ["policy", "allowEvents"], equals: true } } },
  ] }, select: { id: true, name: true, points: true } });
}

/** How event progress is earned, per type. */
export type ProgressKind = "LOOT" | "BARB_WIN" ;

const KIND_FOR_TYPE: Record<Exclude<EventType, "POINTS_SPRINT">, ProgressKind> = {
  LOOT_RACE: "LOOT",
  BARB_HUNT: "BARB_WIN",
};

/**
 * Record progress toward any ACTIVE incremental event in the world.
 * Called from the battle worker inside its transaction. A raised error
 * propagates and rolls back the battle tx (BullMQ retries it) — swallowing an
 * error here would leave the surrounding Postgres tx in an aborted state and
 * fail every later statement anyway.
 */
export async function recordEventProgress(
  worldId: string,
  playerId: string,
  kind: ProgressKind,
  amount: number,
  tx: Tx,
) {
  if (amount <= 0) return;
  const actor = await tx.player.findUnique({ where: { id: playerId },
    select: { user: { select: { accountKind: true } } } });
  if (actor?.user.accountKind === "COMPUTER") {
    const eligible = await eligibleEventPlayers(worldId, tx, playerId);
    if (!eligible.some(player => player.id === playerId)) return;
  }
  const at = now();
  const events = await tx.event.findMany({
    where: {
      worldId,
      status: "ACTIVE",
      startsAt: { lte: at },
      endsAt: { gt: at },
      type: { in: Object.entries(KIND_FOR_TYPE)
        .filter(([, k]) => k === kind)
        .map(([type]) => type) },
    },
    select: { id: true },
  });
  for (const event of events) {
    // Atomic upsert. Prisma's upsert is find-then-insert under the hood; a
    // concurrent first-score race would raise a unique violation and — because
    // we're inside the battle transaction — leave the tx aborted, killing the
    // whole battle resolution. ON CONFLICT is race-free.
    await tx.$executeRaw`
      INSERT INTO "EventScore" ("id", "eventId", "playerId", "score", "baseline")
      VALUES (gen_random_uuid()::text, ${event.id}, ${playerId}, ${amount}, 0)
      ON CONFLICT ("eventId", "playerId")
      DO UPDATE SET "score" = "EventScore"."score" + ${amount}`;
  }
}

/** event.start worker: activate + snapshot POINTS_SPRINT baselines. */
export async function completeEventStart(eventId: string) {
  return gameTx(async tx => {
  const claimed = await tx.event.updateMany({
    where: { id: eventId, status: "SCHEDULED", startsAt: { lte: now() } },
    data: { status: "ACTIVE" },
  });
  if (claimed.count === 0) return null; // idempotent
  const event = await tx.event.findUniqueOrThrow({ where: { id: eventId } });

  if (event.type === "POINTS_SPRINT") {
    const players = await eligibleEventPlayers(event.worldId, tx);
    await tx.eventScore.createMany({
      data: players.map((p) => ({ eventId, playerId: p.id, baseline: p.points })),
      skipDuplicates: true,
    });
  }
  return event;
  });
}

/** Live standings (top N + the asking player's own row). */
export async function eventStandings(eventId: string, limit = 10, db: Tx = prisma) {
  const event = await db.event.findUniqueOrThrow({ where: { id: eventId } });
  const eligible = await eligibleEventPlayers(event.worldId, db);
  const eligibleIds = eligible.map(player => player.id);
  if (event.type === "POINTS_SPRINT" && event.status !== "FINISHED") {
    const scores = await db.eventScore.findMany({
      where: { eventId, playerId: { in: eligibleIds } },
      select: { playerId: true, baseline: true },
    });
    const players = await db.player.findMany({
      where: { id: { in: scores.map((s) => s.playerId) } },
      select: { id: true, name: true, points: true },
    });
    const byId = new Map(players.map((p) => [p.id, p]));
    return scores
      .map((s) => ({
        playerId: s.playerId,
        name: byId.get(s.playerId)?.name ?? "?",
        score: Math.max(0, (byId.get(s.playerId)?.points ?? 0) - s.baseline),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
  const scores = await db.eventScore.findMany({
    where: { eventId, score: { gt: 0 }, playerId: { in: eligibleIds } },
    orderBy: { score: "desc" },
    take: limit,
  });
  const players = await db.player.findMany({
    where: { id: { in: scores.map((s) => s.playerId) } },
    select: { id: true, name: true },
  });
  const byId = new Map(players.map((p) => [p.id, p.name]));
  return scores.map((s) => ({
    playerId: s.playerId,
    name: byId.get(s.playerId) ?? "?",
    score: s.score,
  }));
}

/**
 * event.end worker: freeze standings, pay prizes (top 3, split 50/30/20 into
 * the winner's first village), grant a permanent badge to the winner, report
 * to every ranked participant.
 */
export async function completeEventEnd(eventId: string) {
  const result = await gameTx(async tx => {
  const claimed = await tx.event.updateMany({
    where: { id: eventId, status: "ACTIVE", endsAt: { lte: now() } },
    data: { status: "FINISHED" },
  });
  if (claimed.count === 0) return null;
  const event = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
  if (event.type === "POINTS_SPRINT") {
    await tx.$executeRaw`UPDATE "EventScore" AS s SET "score" = GREATEST(0, p."points" - s."baseline")
      FROM "Player" AS p WHERE s."eventId" = ${eventId} AND s."playerId" = p.id`;
  }
  const standings = await eventStandings(eventId, 3, tx);

  const shares = [0.5, 0.3, 0.2];
  for (let i = 0; i < standings.length; i++) {
    const row = standings[i];
    if (row.score <= 0) continue;
    const share = shares[i] ?? 0;
    const prize = {
      wood: Math.floor(event.prizeWood * share),
      clay: Math.floor(event.prizeClay * share),
      iron: Math.floor(event.prizeIron * share),
    };
    const report = await (async () => {
      const village = await tx.village.findFirst({
        where: { playerId: row.playerId },
        select: { id: true },
      });
      if (village && prize.wood + prize.clay + prize.iron > 0) {
        await depositResources(village.id, prize, tx);
      }
      if (i === 0) {
        await tx.playerBadge.create({
          data: {
            playerId: row.playerId,
            kind: `event:${event.type}`,
            label: `🏆 ${event.title} winner`,
          },
        });
      }
      return createReport(row.playerId, "SYSTEM", {
        kind: "event-result",
        title: `${event.title} — you placed #${i + 1}!`,
        body: `Final score: ${Math.floor(row.score)}. Prize delivered: 🪵${prize.wood} 🧱${prize.clay} ⛏️${prize.iron}${i === 0 ? " — and a permanent winner badge!" : ""}`,
        eventId,
        place: i + 1,
      }, tx);
    })();
    await enqueueOutbox(tx, "REPORT_NOTIFICATION", { playerId: row.playerId, report, notification: {
      title: "Event finished!",
      body: `${event.title}: you placed #${i + 1}`,
    } });
  }
  return event;
  });
  return result;
}

/** Queue delivery can be early, duplicated, or out of order. Replay the world's
 * committed timers through the event boundary before snapshotting or paying. */
async function resolveEventBoundary(eventId: string, boundary: "start" | "end") {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.status === "FINISHED" || (boundary === "start" && event.status !== "SCHEDULED")) return null;
  const at = boundary === "start" ? event.startsAt : event.endsAt;
  if (at.getTime() > Date.now()) return null;
  let result = null;
  for (;;) {
    const timer = await nextPendingTimer(at, undefined, event.worldId);
    if (!timer) return result;
    const completed = await resolveCommittedTimer(timer);
    if (timer.id === eventId && timer.name === `event.${boundary}`) result = completed ?? null;
  }
}

export const handleEventStart = (eventId: string) => resolveEventBoundary(eventId, "start");
export const handleEventEnd = (eventId: string) => resolveEventBoundary(eventId, "end");

/**
 * Public events cadence: keep one event scheduled or active per open world at
 * all times, rotating through the event types. Runs at boot and from the
 * periodic sweep. A world row lock serializes cadence creation across nodes;
 * event and schedule outbox records commit together.
 */
export async function ensureUpcomingEvents() {
  const worlds = await prisma.world.findMany({ where: { status: "OPEN" }, select: { id: true } });
  for (const world of worlds) {
    await gameTx(async tx => {
    await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${world.id} FOR UPDATE`;
    if ((await tx.world.findUnique({ where: { id: world.id } }))?.status !== "OPEN") return;
    const existing = await tx.event.findFirst({
      where: { worldId: world.id, status: { in: ["SCHEDULED", "ACTIVE"] } },
    });
    if (existing) return;
    const count = await tx.event.count({ where: { worldId: world.id } });
    const type = EVENT_TYPES[count % EVENT_TYPES.length];
    await createEventInTx(tx, {
      worldId: world.id,
      type,
      startsInMinutes: 60,
      durationHours: 48,
      prizeWood: 20000,
      prizeClay: 20000,
      prizeIron: 20000,
    });
    });
  }
}

type CreateEventParams = {
  worldId: string;
  type: EventType;
  startsInMinutes: number;
  durationHours: number;
  prizeWood: number;
  prizeClay: number;
  prizeIron: number;
};

export async function createEvent(params: CreateEventParams) {
  return gameTx(tx => createEventInTx(tx, params));
}

async function createEventInTx(tx: Tx, params: CreateEventParams) {
  const startsAt = addMs(now(), params.startsInMinutes * 60_000);
  const endsAt = addMs(startsAt, params.durationHours * 3_600_000);
  const event = await tx.event.create({
    data: {
      worldId: params.worldId,
      type: params.type,
      title: EVENT_LABELS[params.type].title,
      startsAt,
      endsAt,
      prizeWood: params.prizeWood,
      prizeClay: params.prizeClay,
      prizeIron: params.prizeIron,
    },
  });
  await enqueueOutbox(tx, "SCHEDULE_JOB", { name: "event.start", entityId: event.id, dueAt: startsAt.toISOString() });
  await enqueueOutbox(tx, "SCHEDULE_JOB", { name: "event.end", entityId: event.id, dueAt: endsAt.toISOString() });
  return event;
}
