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
import { lockAllianceWorld } from "../services/allianceLock";

export function miscRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // GET /me — profile, points, alliance, conquest stats (Doc 01 §7.1, Doc 03 §8)
  app.get("/me", async (req, reply) => {
    try {
      const player = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        include: {
          alliance: { select: { id: true, tag: true, name: true } },
          world: { select: { id: true, name: true, speed: true, size: true } },
          villages: { select: { id: true, name: true, x: true, y: true, points: true } },
        },
      });
      // snapshot read — no transaction; gameTx here pinned a pool connection
      // (BEGIN/COMMIT + interactive-tx slot) on a polled endpoint
      const livingNobles = await countLivingNobles(player.id, prisma);
      return reply.send({
        id: player.id,
        name: player.name,
        points: player.points,
        role: player.role,
        alliance: player.alliance,
        world: player.world,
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
            select: { id: true, name: true, allianceId: true, alliance: { select: { tag: true } } },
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
            points: p.points,
            allianceTag: p.alliance?.tag ?? null,
            villages: p._count.villages,
          })),
          nextCursor: hasMore ? String(offset + query.limit) : null,
        });
      }
      // Aggregate + sort + paginate in the DB — the previous version loaded
      // every alliance with every member's points and ranked in JS, so `limit`
      // never bounded the query work.
      const ranked = await prisma.$queryRaw<
        { id: string; tag: string; name: string; members: number; points: number }[]
      >`
        SELECT a."id", a."tag", a."name",
               COUNT(p."id")::int AS members,
               COALESCE(SUM(p."points"), 0)::int AS points
        FROM "Alliance" a
        LEFT JOIN "Player" p ON p."allianceId" = a."id"
        WHERE a."worldId" = ${me.worldId}
        GROUP BY a."id"
        ORDER BY points DESC, a."tag" ASC
        OFFSET ${offset} LIMIT ${query.limit + 1}`;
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
    try {
      const news = await prisma.newsCard.findMany({
        orderBy: { createdAt: "desc" },
        take: 10,
      });
      return reply.send({ news });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Account deletion (store requirement, Doc 05 §7; villages → barbarian per Doc 03 §5)
  app.delete("/account", async (req, reply) => {
    try {
      const players = await gameTx(async (tx) => {
        const worlds = await tx.player.findMany({ where: { userId: req.userId }, select: { worldId: true }, orderBy: { worldId: "asc" } });
        for (const p of worlds) await lockAllianceWorld(tx, p.worldId);
        // Deletion covers EVERY world the user plays in, not just the active
        // one, and anonymizes the public-facing player rows too (profiles and
        // rankings would otherwise keep showing the old name/points forever).
        const players = await tx.player.findMany({
          where: { userId: req.userId },
          select: { id: true, allianceId: true, role: true },
        });
        for (const p of players) {
          // Support stationed in other villages vanishes with the account.
          // MUST run BEFORE the villages are barbarianized: ownership of a
          // support stack is derived via supportFromVillage.playerId, so once
          // playerId is null this filter matches nothing and the stacks would
          // sit in allies' villages forever as unrecallable ghost defense.
          await tx.villageUnit.deleteMany({ where: { supportFromVillage: { playerId: p.id } } });
          // in-flight SUPPORT would recreate such stacks on arrival — cancel;
          // attacks/returns resolve then disband at the barbarian home village
          const marchingSupport = await tx.command.findMany({
            where: { ownerPlayerId: p.id, kind: "SUPPORT", status: "MARCHING" },
            select: { id: true },
          });
          if (marchingSupport.length > 0) {
            await tx.command.updateMany({
              where: { id: { in: marchingSupport.map((c) => c.id) } },
              data: { status: "CANCELLED" },
            });
          }
          await tx.village.updateMany({
            where: { playerId: p.id },
            data: { playerId: null },
          });
          await tx.player.update({
            where: { id: p.id },
            data: {
              allianceId: null,
              role: "MEMBER",
              points: 0,
              name: `Deleted-${p.id.slice(0, 8)}`,
              shareIncomingAttacks: false,
            },
          });
          // pending invites must not dangle at a deleted player
          await tx.allianceInvite.deleteMany({ where: { playerId: p.id } });
          // alliance bookkeeping mirrors the leave route: sole member → disband;
          // departing leader → promote a successor so the alliance is never
          // permanently leaderless
          if (p.allianceId) {
            const others = await tx.player.findMany({
              where: { allianceId: p.allianceId },
              select: { id: true, role: true, points: true },
            });
            if (others.length === 0) {
              await tx.allianceInvite.deleteMany({ where: { allianceId: p.allianceId } });
              await tx.allianceMessage.deleteMany({ where: { allianceId: p.allianceId } });
              await tx.alliance.delete({ where: { id: p.allianceId } });
            } else if (p.role === "LEADER") {
              const successor = [...others].sort(
                (a, b) =>
                  (a.role === "OFFICER" ? 0 : 1) - (b.role === "OFFICER" ? 0 : 1) ||
                  b.points - a.points ||
                  a.id.localeCompare(b.id),
              )[0];
              await tx.player.update({ where: { id: successor.id }, data: { role: "LEADER" } });
            }
          }
        }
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
        await tx.refreshToken.deleteMany({ where: { userId: req.userId } });
        await tx.session.deleteMany({ where: { userId: req.userId } });
        await tx.passwordReset.deleteMany({ where: { userId: req.userId } });
        return players;
      });
      // the handshake now rejects this user — drop live sockets in EVERY world
      for (const p of players) disconnectPlayerSockets(p.id);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
