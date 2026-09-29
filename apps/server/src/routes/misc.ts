import type { FastifyInstance } from "fastify";
import {
  cursorQuerySchema,
  mapQuerySchema,
  rankingsQuerySchema,
  shareAttacksSchema,
} from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { disconnectPlayerSockets } from "../lib/socket";
import { authenticate } from "../plugins/auth";
import { countLivingNobles } from "../services/conquest";
import { isProtected } from "../services/worldgen";
import { TUTORIAL_STEPS } from "../services/tutorial";
import { GameError } from "../services/economy";
import { parse, sendError } from "./helpers";
import { z } from "zod";
import { jsonValue, parseWorldBotSettings } from "../bots/config";

export function miscRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // GET /me — profile, points, alliance, conquest stats (Doc 01 §7.1, Doc 03 §8)
  app.get("/me", async (req, reply) => {
    try {
      const player = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        include: {
          user: { select: { accountKind: true } },
          alliance: { select: { id: true, tag: true, name: true } },
          world: { select: { id: true, name: true, speed: true, size: true, botSettings: true } },
          villages: { select: { id: true, name: true, x: true, y: true, points: true } },
        },
      });
      const livingNobles = await gameTx((tx) => countLivingNobles(player.id, tx));
      return reply.send({
        id: player.id,
        name: player.name,
        isBot: player.user.accountKind === "COMPUTER",
        points: player.points,
        role: player.role,
        alliance: player.alliance,
        world: { id: player.world.id, name: player.world.name, speed: player.world.speed, size: player.world.size },
        botEngagementOptIn: parseWorldBotSettings(player.world.botSettings).humanOptInPlayerIds.includes(player.id),
        villages: player.villages,
        coinsMinted: player.coinsMinted,
        livingNobles,
        rimmedCount: player.rimmedCount,
        protectionUntil: player.protectionUntil,
        isProtected: isProtected(player),
        shareIncomingAttacks: player.shareIncomingAttacks,
        tutorial: {
          step: player.tutorialStep,
          steps: TUTORIAL_STEPS,
        },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/me/share-attacks", async (req, reply) => {
    try {
      const body = parse(shareAttacksSchema, req.body);
      await prisma.player.update({
        where: { id: req.playerId },
        data: { shareIncomingAttacks: body.shareIncomingAttacks },
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch("/me/bot-engagement", async (req, reply) => {
    try {
      const body = parse(z.object({ optIn: z.boolean() }).strict(), req.body);
      await gameTx(async tx => {
        await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${req.worldId} FOR UPDATE`;
        const world = await tx.world.findUniqueOrThrow({ where: { id: req.worldId }, select: { botSettings: true } });
        const settings = parseWorldBotSettings(world.botSettings);
        const ids = new Set(settings.humanOptInPlayerIds);
        if (body.optIn) ids.add(req.playerId); else ids.delete(req.playerId);
        if (ids.size > 10000) throw new GameError("LIMIT", "World participation limit reached");
        settings.humanOptInPlayerIds = [...ids];
        await tx.world.update({ where: { id: req.worldId }, data: { botSettings: jsonValue(settings) } });
      });
      return reply.send({ optIn: body.optIn });
    } catch (error) { return sendError(reply, error); }
  });

  // Map chunk (Doc 01 §7.1): villages in viewport
  app.get("/map", async (req, reply) => {
    try {
      const query = parse(mapQuerySchema, req.query);
      const me = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { worldId: true, allianceId: true },
      });
      const villages = await prisma.village.findMany({
        where: {
          worldId: me.worldId,
          x: { gte: query.x - query.radius, lte: query.x + query.radius },
          y: { gte: query.y - query.radius, lte: query.y + query.radius },
        },
        select: {
          id: true, name: true, x: true, y: true, points: true, playerId: true,
          player: {
            select: { id: true, name: true, allianceId: true, user: { select: { accountKind: true } }, alliance: { select: { tag: true } } },
          },
        },
      });
      return reply.send({
        villages: villages.map((v) => ({
          id: v.id,
          name: v.name,
          x: v.x,
          y: v.y,
          points: v.points,
          ownerId: v.player?.id ?? null,
          ownerName: v.player?.name ?? null,
          isBot: v.player?.user.accountKind === "COMPUTER",
          allianceTag: v.player?.alliance?.tag ?? null,
          relation: v.playerId === null
            ? "barbarian"
            : v.playerId === req.playerId
              ? "self"
              : me.allianceId && v.player?.allianceId === me.allianceId
                ? "alliance"
                : "enemy",
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Reports (cursor pagination by createdAt desc, id as tiebreaker)
  app.get("/reports", async (req, reply) => {
    try {
      const query = parse(cursorQuerySchema, req.query);
      const reports = await prisma.report.findMany({
        where: { playerId: req.playerId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      });
      const hasMore = reports.length > query.limit;
      const page = hasMore ? reports.slice(0, query.limit) : reports;
      return reply.send({
        reports: page,
        nextCursor: hasMore ? page[page.length - 1].id : null,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/reports/:id", async (req, reply) => {
    try {
      const report = await prisma.report.findFirst({
        where: { id: req.params.id, playerId: req.playerId },
      });
      if (!report) throw new GameError("NOT_FOUND", "Report not found");
      return reply.send(report);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/reports/:id", async (req, reply) => {
    try {
      const updated = await prisma.report.updateMany({
        where: { id: req.params.id, playerId: req.playerId },
        data: { read: true },
      });
      if (updated.count === 0) throw new GameError("NOT_FOUND", "Report not found");
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Rankings (Doc 01 §7.1)
  app.get("/rankings", async (req, reply) => {
    try {
      const query = parse(rankingsQuerySchema, req.query);
      const me = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { worldId: true },
      });
      const offset = Math.max(0, query.cursor ? parseInt(query.cursor, 10) || 0 : 0);
      if (query.type === "players") {
        const players = await prisma.player.findMany({
          where: { worldId: me.worldId },
          orderBy: [{ points: "desc" }, { name: "asc" }],
          skip: offset,
          take: query.limit + 1,
          select: {
            id: true, name: true, points: true, rimmedCount: true,
            user: { select: { accountKind: true } },
            alliance: { select: { tag: true } },
            _count: { select: { villages: true } },
          },
        });
        const hasMore = players.length > query.limit;
        const page = hasMore ? players.slice(0, query.limit) : players;
        return reply.send({
          rankings: page.map((p, i) => ({
            rank: offset + i + 1,
            id: p.id,
            name: p.name,
            isBot: p.user.accountKind === "COMPUTER",
            points: p.points,
            allianceTag: p.alliance?.tag ?? null,
            villages: p._count.villages,
          })),
          nextCursor: hasMore ? String(offset + query.limit) : null,
        });
      }
      const alliances = await prisma.alliance.findMany({
        where: { worldId: me.worldId },
        select: {
          id: true, tag: true, name: true,
          members: { select: { points: true } },
        },
      });
      const ranked = alliances
        .map((a) => ({
          id: a.id,
          tag: a.tag,
          name: a.name,
          members: a.members.length,
          points: a.members.reduce((s, m) => s + m.points, 0),
        }))
        .sort((a, b) => b.points - a.points)
        .slice(offset, offset + query.limit + 1);
      const hasMore = ranked.length > query.limit;
      const page = hasMore ? ranked.slice(0, query.limit) : ranked;
      return reply.send({
        rankings: page.map((a, i) => ({ rank: offset + i + 1, ...a })),
        nextCursor: hasMore ? String(offset + query.limit) : null,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // News cards (Doc 05 §3/§4)
  app.get("/news", async (_req, reply) => {
    const news = await prisma.newsCard.findMany({
      orderBy: { createdAt: "desc" },
      take: 10,
    });
    return reply.send({ news });
  });

  // Account deletion (store requirement, Doc 05 §7; villages → barbarian per Doc 03 §5)
  app.delete("/account", async (req, reply) => {
    try {
      await gameTx(async (tx) => {
        await tx.village.updateMany({
          where: { playerId: req.playerId },
          data: { playerId: null },
        });
        await tx.player.update({
          where: { id: req.playerId },
          data: { allianceId: null, points: 0 },
        });
        await tx.user.update({
          where: { id: req.userId },
          data: {
            email: `deleted-${req.userId}@deleted.invalid`,
            expoPushToken: null,
            passwordHash: "deleted",
            bannedAt: new Date(),
            banReason: "Account deleted by user",
          },
        });
      });
      // the handshake now rejects this user — drop any live sockets too
      disconnectPlayerSockets(req.playerId);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
