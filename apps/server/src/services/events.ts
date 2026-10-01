import { EVENT_LABELS, EVENT_TYPES, type EventType } from "@warband/shared";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { scheduleGameJob } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import { depositResources } from "./economy";
import { createReport, notifyReport } from "./reports";
import { emitToWorld } from "../lib/socket";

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
    orderBy: { id: "asc" },
  });
  for (const event of events) {
    // Finalization locks this same row. Recheck after acquiring it so an
    // in-flight battle cannot change an already frozen result.
    await tx.$queryRaw`SELECT id FROM "Event" WHERE id = ${event.id} FOR UPDATE`;
    const active = await tx.event.findFirst({ where: { id: event.id, status: "ACTIVE", endsAt: { gt: now() } }, select: { id: true } });
    if (!active) continue;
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
  // Claim and baseline snapshot commit in ONE transaction (same reasoning as
  // handleEventEnd): a crash between them would leave the event ACTIVE with no
  // baseline rows, so a sprint would run with no participants — and the
  // idempotency check would block the retry from repairing it.
  return gameTx(async (tx) => {
    const claimed = await tx.event.updateMany({
      where: { id: eventId, status: "SCHEDULED" },
      data: { status: "ACTIVE" },
    });
    if (claimed.count === 0) return null; // idempotent
    const event = await tx.event.findUniqueOrThrow({ where: { id: eventId } });

    if (event.type === "POINTS_SPRINT") {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`points:${event.worldId}`}, 0))`;
      await tx.$executeRaw`
        INSERT INTO "EventScore" (id, "eventId", "playerId", baseline, score)
        SELECT gen_random_uuid()::text, ${eventId}, p.id,
          p.points - COALESCE((SELECT SUM(c.delta) FROM "PointChange" c WHERE c."playerId" = p.id AND c."occurredAt" >= ${event.startsAt}), 0), 0
        FROM "Player" p WHERE p."worldId" = ${event.worldId}
        ON CONFLICT ("eventId", "playerId") DO NOTHING`;
    }
    return event;
  });
}

/**
 * Baseline rows for a player created AFTER a sprint started (register/join
 * mid-event) — without one the standings join skips them and they can never
 * score. Runs inside the caller's player-creation tx.
 */
export async function seedSprintBaselines(tx: Tx, worldId: string, playerId: string) {
  const at = now();
  const events = await tx.event.findMany({
    where: { worldId, type: "POINTS_SPRINT", status: { in: ["ACTIVE", "SCHEDULED"] }, startsAt: { lte: at }, endsAt: { gt: at } },
    select: { id: true },
  });
  if (events.length === 0) return;
  const player = await tx.player.findUniqueOrThrow({
    where: { id: playerId },
    select: { points: true },
  });
  await tx.eventScore.createMany({
    data: events.map((e) => ({ eventId: e.id, playerId, baseline: player.points })),
    skipDuplicates: true,
  });
}

/** Live standings (top N). Accepts a tx so event.end can read inside its own. */
export async function eventStandings(eventId: string, limit = 10, db: Tx | typeof prisma = prisma) {
  const event = await db.event.findUniqueOrThrow({ where: { id: eventId } });
  if (event.status === "FINISHED") {
    const scores = await db.eventScore.findMany({ where: { eventId, finalRank: { not: null } }, orderBy: { finalRank: "asc" }, take: limit });
    return scores.map((s) => ({ playerId: s.playerId, name: s.finalName ?? "Former player", score: s.score }));
  }
  if (event.type === "POINTS_SPRINT") {
    // DB-side join + sort + limit. The previous implementation loaded EVERY
    // EventScore row and EVERY matching player into JS per request — on a
    // populated world that was thousands of rows for a top-10 view, and
    // GET /events made it the cheapest DB-amplification DoS in the app.
    const rows = await db.$queryRaw<
      { playerId: string; name: string; score: number }[]
    >`
      SELECT es."playerId",
             p."name",
             GREATEST(0, p."points" - es."baseline" - COALESCE((SELECT SUM(c.delta) FROM "PointChange" c WHERE c."playerId" = p.id AND c."occurredAt" >= ${event.endsAt}), 0))::int AS score
      FROM "EventScore" es
      JOIN "Player" p ON p."id" = es."playerId"
      WHERE es."eventId" = ${eventId}
      ORDER BY score DESC, es."playerId"
      LIMIT ${limit}`;
    return rows.map((r) => ({ playerId: r.playerId, name: r.name, score: r.score }));
  }
  const scores = await db.eventScore.findMany({
    where: { eventId, score: { gt: 0 } },
    orderBy: [{ score: "desc" }, { playerId: "asc" }],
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
export async function handleEventEnd(eventId: string) {
  // The FINISHED claim, prize deposits, badge, and reports all commit in ONE
  // transaction. Claiming outside it (the previous shape) meant a crash after
  // the claim permanently lost the payouts — the idempotency check would see
  // FINISHED on retry and do nothing.
  const result = await gameTx(async (tx) => {
    const claimed = await tx.event.updateMany({
      where: { id: eventId, status: "ACTIVE" },
      data: { status: "FINISHED" },
    });
    if (claimed.count === 0) return null;
    const event = await tx.event.findUniqueOrThrow({ where: { id: eventId } });
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`points:${event.worldId}`}, 0))`;
    if (event.type === "POINTS_SPRINT") {
      await tx.$executeRaw`
        UPDATE "EventScore" es SET score = GREATEST(0, p.points - es.baseline -
          COALESCE((SELECT SUM(c.delta) FROM "PointChange" c WHERE c."playerId" = p.id AND c."occurredAt" >= ${event.endsAt}), 0))
        FROM "Player" p WHERE es."playerId" = p.id AND es."eventId" = ${eventId}`;
    }
    await tx.$executeRaw`
      UPDATE "EventScore" es SET "finalRank" = ranked.rank, "finalName" = ranked.name
      FROM (SELECT s.id, p.name, ROW_NUMBER() OVER (ORDER BY s.score DESC, s."playerId")::int AS rank
        FROM "EventScore" s JOIN "Player" p ON p.id = s."playerId" WHERE s."eventId" = ${eventId}) ranked
      WHERE es.id = ranked.id`;
    const standings = await eventStandings(eventId, 3, tx);

    const shares = [0.5, 0.3, 0.2];
    const notifications: { playerId: string; report: Awaited<ReturnType<typeof createReport>>; place: number }[] = [];
    for (let i = 0; i < standings.length; i++) {
      const row = standings[i];
      if (row.score <= 0) continue;
      const share = shares[i] ?? 0;
      const prize = {
        wood: Math.floor(event.prizeWood * share),
        clay: Math.floor(event.prizeClay * share),
        iron: Math.floor(event.prizeIron * share),
      };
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
      const report = await createReport(row.playerId, "SYSTEM", {
        kind: "event-result",
        title: `${event.title} — you placed #${i + 1}!`,
        body: `Final score: ${Math.floor(row.score)}. Prize delivered: 🪵${prize.wood} 🧱${prize.clay} ⛏️${prize.iron}${i === 0 ? " — and a permanent winner badge!" : ""}`,
        eventId,
        place: i + 1,
      }, tx);
      notifications.push({ playerId: row.playerId, report, place: i + 1 });
    }
    return { event, notifications };
  });
  if (!result) return null;
  emitToWorld(result.event.worldId, "event:changed", { eventId });
  // side effects only after commit
  for (const n of result.notifications) {
    notifyReport(n.playerId, n.report, {
      title: "Event finished!",
      body: `${result.event.title}: you placed #${n.place}`,
    });
  }
  return result.event;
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
  await Promise.allSettled([
    scheduleGameJob("event.start", event.id, msUntil(startsAt)),
    scheduleGameJob("event.end", event.id, msUntil(endsAt)),
  ]);
  return event;
}
