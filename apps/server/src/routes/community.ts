import type { FastifyInstance } from "fastify";
import {
  acceptOfferSchema,
  createOfferSchema,
  cursorQuerySchema,
  joinWorldSchema,
  MERCHANT_CARRY,
  merchantsForLevel,
  sendResourcesSchema,
  worldMessageSchema,
} from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { scheduleGameJob } from "../lib/queues";
import { disconnectPlayerSockets, emitToWorld } from "../lib/socket";
import { isClean, makeRateLimiter } from "../lib/moderation";
import { now } from "../lib/time";
import { authenticate } from "../plugins/auth";
import { GameError, peekVillage } from "../services/economy";
import {
  acceptOffer,
  availableMerchants,
  cancelOffer,
  createOffer,
  sendResources,
} from "../services/market";
import { eventStandings, seedSprintBaselines } from "../services/events";
import { spawnPlayerVillage } from "../services/worldgen";
import { recomputePoints } from "../services/construction";
import { parse, sendError } from "./helpers";

const worldChatAllowed = makeRateLimiter(5, 10_000);

export function communityRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // ── Worlds ─────────────────────────────────────────────────────────────────

  app.get("/worlds", async (req, reply) => {
    try {
      const worlds = await prisma.world.findMany({
        orderBy: { startedAt: "desc" },
        select: {
          id: true, name: true, speed: true, size: true, status: true, startedAt: true,
          _count: { select: { players: true } },
        },
      });
      const mine = await prisma.player.findMany({
        where: { userId: req.userId },
        select: { worldId: true },
      });
      const myWorlds = new Set(mine.map((p) => p.worldId));
      return reply.send({
        worlds: worlds.map((w) => ({
          id: w.id,
          name: w.name,
          speed: w.speed,
          size: w.size,
          status: w.status,
          startedAt: w.startedAt,
          players: w._count.players,
          joined: myWorlds.has(w.id),
          active: w.id === req.worldId,
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Join another world: fresh player + village there, becomes the active world.
  // Rate-limited: each join spawns a village plus barbarian back-fill — one of
  // the most expensive writes in the app.
  app.post<{ Params: { id: string } }>("/worlds/:id/join", {
    config: { rateLimit: { max: 3, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    try {
      const body = parse(joinWorldSchema, req.body);
      const world = await prisma.world.findUnique({ where: { id: req.params.id } });
      if (!world || world.status !== "OPEN") {
        throw new GameError("WORLD_CLOSED", "This world is not open for registration");
      }
      const existing = await prisma.player.findFirst({
        where: { userId: req.userId, worldId: world.id },
      });
      if (existing) throw new GameError("ALREADY_JOINED", "You already play in this world");
      // case-insensitive: "bob" may not visually impersonate "Bob"
      const nameTaken = await prisma.player.findFirst({
        where: { worldId: world.id, name: { equals: body.playerName, mode: "insensitive" } },
      });
      if (nameTaken) throw new GameError("NAME_TAKEN", "Player name already taken in that world");

      const join = () =>
        gameTx(async (tx) => {
          const player = await tx.player.create({
            data: {
              userId: req.userId,
              worldId: world.id,
              name: body.playerName,
              protectionUntil: new Date(),
            },
          });
          const village = await spawnPlayerVillage(tx, {
            worldId: world.id,
            playerId: player.id,
            playerName: player.name,
          });
          await recomputePoints(village.id, tx);
          // a sprint that is already running must include the newcomer
          await seedSprintBaselines(tx, world.id, player.id);
          return player;
        });
      // spawn-tile collisions re-roll; deterministic uniques map to GameErrors
      let player: Awaited<ReturnType<typeof join>>;
      for (let attempt = 0; ; attempt++) {
        try {
          player = await join();
          break;
        } catch (err) {
          const e = err as { code?: string; meta?: { target?: unknown } };
          if (e.code === "P2002") {
            const target = Array.isArray(e.meta?.target) ? e.meta.target.join(",") : String(e.meta?.target ?? "");
            if (target.includes("userId")) throw new GameError("ALREADY_JOINED", "You already play in this world");
            if (target.includes("name")) throw new GameError("NAME_TAKEN", "Player name already taken in that world");
            if (attempt < 2) continue;
          }
          throw err;
        }
      }
      await prisma.user.update({ where: { id: req.userId }, data: { lastWorldId: world.id } });
      // live sockets still carry the old world's rooms/identity
      if (!req.headers["x-world-id"]) disconnectPlayerSockets(req.playerId);
      return reply.code(201).send({ player: { id: player.id, name: player.name, worldId: world.id } });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Switch active world context (must already be a member)
  app.post<{ Params: { id: string } }>("/worlds/:id/switch", async (req, reply) => {
    try {
      const member = await prisma.player.findFirst({
        where: { userId: req.userId, worldId: req.params.id },
      });
      if (!member) throw new GameError("NOT_FOUND", "You don't play in that world");
      await prisma.user.update({ where: { id: req.userId }, data: { lastWorldId: req.params.id } });
      // Force live sockets to reconnect: the handshake re-derives
      // playerId/world/alliance rooms from lastWorldId, otherwise the client
      // keeps receiving the old world's events until the next reconnect.
      if (!req.headers["x-world-id"]) disconnectPlayerSockets(req.playerId);
      return reply.send({ ok: true, player: { id: member.id, worldId: member.worldId } });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ── Market / trading ───────────────────────────────────────────────────────

  app.get<{ Params: { id: string } }>("/villages/:id/market", async (req, reply) => {
    try {
      // read-only view: no lock, no writes (see villageView)
      const village = await peekVillage(req.params.id, prisma);
      if (village.playerId !== req.playerId) throw new GameError("FORBIDDEN", "Not your village");
      const free = await availableMerchants(village.id, village.buildings.MARKET, prisma);
      const view = { village, free };
      const [myOffers, shipmentsOut, shipmentsIn] = await Promise.all([
        prisma.tradeOffer.findMany({
          where: { villageId: req.params.id, status: "OPEN" },
          orderBy: { createdAt: "desc" },
        }),
        prisma.tradeShipment.findMany({
          where: { homeVillageId: req.params.id, status: { not: "DONE" } },
          include: { toVillage: { select: { name: true, x: true, y: true } } },
        }),
        prisma.tradeShipment.findMany({
          where: { toVillageId: req.params.id, status: "MARCHING" },
          include: { fromVillage: { select: { name: true, x: true, y: true } } },
        }),
      ]);
      return reply.send({
        marketLevel: view.village.buildings.MARKET,
        merchantsFree: view.free,
        merchantsTotal: merchantsForLevel(view.village.buildings.MARKET),
        merchantCarry: MERCHANT_CARRY,
        myOffers,
        shipmentsOut,
        shipmentsIn,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/market/offers", async (req, reply) => {
    try {
      const body = parse(createOfferSchema, req.body);
      const offer = await gameTx((tx) =>
        createOffer(tx, {
          playerId: req.playerId,
          villageId: req.params.id,
          offer: body.offer,
          ask: body.ask,
        }),
      );
      emitToWorld(req.worldId, "market:changed", {});
      return reply.code(201).send({ offer });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/market/send", async (req, reply) => {
    try {
      const body = parse(sendResourcesSchema, req.body);
      const result = await gameTx((tx) =>
        sendResources(tx, {
          playerId: req.playerId,
          originVillageId: req.params.id,
          targetVillageId: body.targetVillageId,
          wood: body.wood,
          clay: body.clay,
          iron: body.iron,
        }),
      );
      // Post-commit: a Redis hiccup here must not surface as a 500 for a trade
      // that already happened — the 60s reconcile sweep re-schedules it.
      await scheduleGameJob("trade.arrive", result.shipment.id, result.delayMs).catch((err) =>
        req.log.error({ err }, "trade.arrive scheduling failed; reconcile will recover"),
      );
      return reply.code(201).send({ shipment: { id: result.shipment.id, arrivesAt: result.shipment.arrivesAt } });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Open offers in my world (newest first)
  app.get("/market/offers", async (req, reply) => {
    try {
      const query = parse(cursorQuerySchema, req.query);
      const offers = await prisma.tradeOffer.findMany({
        where: { worldId: req.worldId, status: "OPEN" },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        include: {
          village: {
            select: { id: true, name: true, x: true, y: true, player: { select: { id: true, name: true } } },
          },
        },
      });
      const hasMore = offers.length > query.limit;
      const page = hasMore ? offers.slice(0, query.limit) : offers;
      return reply.send({
        offers: page.map((o) => ({
          id: o.id,
          offer: { wood: o.offerWood, clay: o.offerClay, iron: o.offerIron },
          ask: { wood: o.askWood, clay: o.askClay, iron: o.askIron },
          village: { id: o.village.id, name: o.village.name, x: o.village.x, y: o.village.y },
          ownerName: o.village.player?.name ?? "?",
          mine: o.village.player?.id === req.playerId,
          createdAt: o.createdAt,
        })),
        nextCursor: hasMore ? page[page.length - 1].id : null,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { offerId: string } }>("/market/offers/:offerId", async (req, reply) => {
    try {
      await gameTx((tx) => cancelOffer(tx, req.params.offerId, req.playerId));
      emitToWorld(req.worldId, "market:changed", {});
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { offerId: string } }>("/market/offers/:offerId/accept", async (req, reply) => {
    try {
      const body = parse(acceptOfferSchema, req.body);
      const result = await gameTx((tx) =>
        acceptOffer(tx, { playerId: req.playerId, offerId: req.params.offerId, villageId: body.villageId }),
      );
      // Post-commit: scheduling failures are recovered by the reconcile sweep
      emitToWorld(req.worldId, "market:changed", {});
      await Promise.all([
        scheduleGameJob("trade.arrive", result.payment.shipment.id, result.payment.delayMs),
        scheduleGameJob("trade.arrive", result.goods.shipment.id, result.goods.delayMs),
      ]).catch((err) =>
        req.log.error({ err }, "trade.arrive scheduling failed; reconcile will recover"),
      );
      return reply.send({
        ok: true,
        goodsArriveAt: result.goods.shipment.arrivesAt,
        paymentArrivesAt: result.payment.shipment.arrivesAt,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ── Events & competitions ──────────────────────────────────────────────────

  app.get("/events", async (req, reply) => {
    try {
      const at = now();
      const [current, recent] = await Promise.all([
        prisma.event.findMany({
          where: { worldId: req.worldId, status: { in: ["SCHEDULED", "ACTIVE"] } },
          orderBy: { startsAt: "asc" },
        }),
        prisma.event.findMany({
          where: { worldId: req.worldId, status: "FINISHED" },
          orderBy: { endsAt: "desc" },
          take: 3,
        }),
      ]);
      // standings are DB-bounded top-10 queries now; run the (≤4) events in
      // parallel instead of serially
      const me = await prisma.player.findUnique({
        where: { id: req.playerId },
        select: { points: true },
      });
      const withStandings = await Promise.all(
        [...current, ...recent].map(async (event) => {
          const standings = await eventStandings(event.id, 10);
          const myRow = standings.find((s) => s.playerId === req.playerId);
          let myScore = myRow?.score ?? 0;
          if (!myRow && event.status !== "SCHEDULED") {
            const own = await prisma.eventScore.findUnique({
              where: { eventId_playerId: { eventId: event.id, playerId: req.playerId } },
            });
            if (own) {
              myScore =
                event.type === "POINTS_SPRINT" && event.status !== "FINISHED"
                  ? Math.max(0, (me?.points ?? 0) - own.baseline - ((await prisma.pointChange.aggregate({ where: { playerId: req.playerId, occurredAt: { gte: event.endsAt } }, _sum: { delta: true } }))._sum.delta ?? 0))
                  : own.score;
            }
          }
          return { ...event, standings, myScore };
        }),
      );
      return reply.send({ events: withStandings, now: at.toISOString() });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/events/:id/standings", async (req, reply) => {
    try {
      // world-scoped like every other read — no cross-world enumeration
      const event = await prisma.event.findUnique({
        where: { id: req.params.id },
        select: { worldId: true },
      });
      if (!event || event.worldId !== req.worldId) {
        throw new GameError("NOT_FOUND", "Event not found");
      }
      const standings = await eventStandings(req.params.id, 25);
      return reply.send({ standings });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ── World (public) chat ────────────────────────────────────────────────────

  app.get("/world-chat", async (req, reply) => {
    try {
      const query = parse(cursorQuerySchema, req.query);
      const messages = await prisma.worldMessage.findMany({
        where: { worldId: req.worldId, deletedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });
      const names = await prisma.player.findMany({
        where: { id: { in: [...new Set(messages.map((m) => m.playerId))] } },
        select: { id: true, name: true },
      });
      const byId = new Map(names.map((n) => [n.id, n.name]));
      const hasMore = messages.length > query.limit;
      const page = hasMore ? messages.slice(0, query.limit) : messages;
      return reply.send({
        messages: page.map((m) => ({
          id: m.id,
          body: m.body,
          createdAt: m.createdAt,
          player: { id: m.playerId, name: byId.get(m.playerId) ?? "?" },
        })),
        nextCursor: hasMore ? page[page.length - 1].id : null,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/world-chat", async (req, reply) => {
    try {
      const body = parse(worldMessageSchema, req.body);
      if (!worldChatAllowed(req.playerId)) {
        return reply.code(429).send({ code: "RATE_LIMITED", message: "Slow down (5 messages / 10s)" });
      }
      if (!isClean(body.body)) {
        return reply.code(400).send({ code: "PROFANITY", message: "Keep it civil" });
      }
      const player = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { name: true },
      });
      const message = await prisma.worldMessage.create({
        data: { worldId: req.worldId, playerId: req.playerId, body: body.body },
      });
      emitToWorld(req.worldId, "world:message", {
        id: message.id,
        body: message.body,
        createdAt: message.createdAt,
        player: { id: req.playerId, name: player.name },
      });
      return reply.code(201).send({ message });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ── Public player profiles ─────────────────────────────────────────────────

  app.get<{ Params: { id: string } }>("/players/:id", async (req, reply) => {
    try {
      const player = await prisma.player.findUnique({
        where: { id: req.params.id },
        select: {
          id: true, name: true, points: true, rimmedCount: true, worldId: true,
          alliance: { select: { id: true, tag: true, name: true } },
          _count: { select: { villages: true } },
        },
      });
      if (!player) throw new GameError("NOT_FOUND", "Player not found");
      const badges = await prisma.playerBadge.findMany({
        where: { playerId: player.id },
        orderBy: { createdAt: "desc" },
      });
      return reply.send({
        id: player.id,
        name: player.name,
        points: player.points,
        villages: player._count.villages,
        alliance: player.alliance,
        rimmedCount: player.rimmedCount,
        badges: badges.map((b) => ({ kind: b.kind, label: b.label, earnedAt: b.createdAt })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
