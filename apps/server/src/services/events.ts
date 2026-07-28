import { EVENT_LABELS, EVENT_TYPES, type EventType } from "@warband/shared";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { scheduleGameJob } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import { depositResources } from "./economy";
import { createReport, notifyReport } from "./reports";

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
export async function handleEventStart(eventId: string) {
  const claimed = await prisma.event.updateMany({
    where: { id: eventId, status: "SCHEDULED" },
    data: { status: "ACTIVE" },
  });
  if (claimed.count === 0) return null; // idempotent
  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });

  if (event.type === "POINTS_SPRINT") {
    const players = await prisma.player.findMany({
      where: { worldId: event.worldId },
      select: { id: true, points: true },
    });
    await prisma.eventScore.createMany({
      data: players.map((p) => ({ eventId, playerId: p.id, baseline: p.points })),
      skipDuplicates: true,
    });
  }
  return event;
}

/** Live standings (top N + the asking player's own row). */
export async function eventStandings(eventId: string, limit = 10) {
  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
  if (event.type === "POINTS_SPRINT") {
    const scores = await prisma.eventScore.findMany({
      where: { eventId },
      select: { playerId: true, baseline: true },
    });
    const players = await prisma.player.findMany({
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
  const scores = await prisma.eventScore.findMany({
    where: { eventId, score: { gt: 0 } },
    orderBy: { score: "desc" },
    take: limit,
  });
  const players = await prisma.player.findMany({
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
export async function handleEventEnd(eventId: string) {
  const claimed = await prisma.event.updateMany({
    where: { id: eventId, status: "ACTIVE" },
    data: { status: "FINISHED" },
  });
  if (claimed.count === 0) return null;
  const event = await prisma.event.findUniqueOrThrow({ where: { id: eventId } });
  const standings = await eventStandings(eventId, 3);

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
    const report = await gameTx(async (tx) => {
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
    });
    notifyReport(row.playerId, report, {
      title: "Event finished!",
      body: `${event.title}: you placed #${i + 1}`,
    });
  }
  return event;
}

/**
 * Public events cadence: keep one event scheduled or active per open world at
 * all times, rotating through the event types. Runs at boot and from the
 * periodic sweep — idempotent. The in-flight flag stops an overdue-backlog
 * sweep from overlapping the boot call and double-creating events (this is
 * per-process; the check-then-create below still assumes a single scheduler
 * process).
 */
let ensuringEvents = false;
export async function ensureUpcomingEvents() {
  if (ensuringEvents) return;
  ensuringEvents = true;
  try {
    await ensureUpcomingEventsInner();
  } finally {
    ensuringEvents = false;
  }
}

async function ensureUpcomingEventsInner() {
  const worlds = await prisma.world.findMany({ where: { status: "OPEN" }, select: { id: true } });
  for (const world of worlds) {
    const existing = await prisma.event.findFirst({
      where: { worldId: world.id, status: { in: ["SCHEDULED", "ACTIVE"] } },
    });
    if (existing) continue;
    const count = await prisma.event.count({ where: { worldId: world.id } });
    const type = EVENT_TYPES[count % EVENT_TYPES.length];
    await createEvent({
      worldId: world.id,
      type,
      startsInMinutes: 60,
      durationHours: 48,
      prizeWood: 20000,
      prizeClay: 20000,
      prizeIron: 20000,
    });
  }
}

export async function createEvent(params: {
  worldId: string;
  type: EventType;
  startsInMinutes: number;
  durationHours: number;
  prizeWood: number;
  prizeClay: number;
  prizeIron: number;
}) {
  const startsAt = addMs(now(), params.startsInMinutes * 60_000);
  const endsAt = addMs(startsAt, params.durationHours * 3_600_000);
  const event = await prisma.event.create({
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
  await scheduleGameJob("event.start", event.id, msUntil(startsAt));
  await scheduleGameJob("event.end", event.id, msUntil(endsAt));
  return event;
}
