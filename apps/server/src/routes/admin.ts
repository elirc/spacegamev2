import type { FastifyInstance } from "fastify";
import {
  adminBanSchema,
  adminBroadcastSchema,
  adminCreateEventSchema,
  adminCreateWorldSchema,
  adminRenameSchema,
  adminResourceAdjustSchema,
} from "@warband/shared";
import { z } from "zod";
import { createEvent } from "../services/events";
import { gameTx, prisma } from "../lib/prisma";
import { disconnectPlayerSockets } from "../lib/socket";
import { authenticate, requireAdmin } from "../plugins/auth";
import { settleResources } from "../services/economy";
import { GameError } from "../services/economy";
import { parse, sendError } from "./helpers";
import { gameMetrics } from "../lib/operations";

/** Doc 05 §4 — the 5 admin endpoints. Ugly is fine; audited is mandatory. */
export function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);
  app.addHook("preHandler", requireAdmin);
  app.get("/admin/metrics", async (_req, reply) => {
    try { return reply.send(await gameMetrics()); } catch (err) { return sendError(reply, err); }
  });

  // Audit rows commit ATOMICALLY with the action ("audited is mandatory"):
  // writing them after the mutating statement/transaction meant a crash in
  // between left an applied-but-unaudited admin action (and a 500 for an
  // action that succeeded).
  const audit = (db: { adminAuditLog: typeof prisma.adminAuditLog }, adminId: string, action: string, details: object) =>
    db.adminAuditLog.create({ data: { adminId, action, details } });

  // 1. Ban player
  app.post("/admin/ban", async (req, reply) => {
    try {
      const body = parse(adminBanSchema, req.body);
      const players = await gameTx(async (tx) => {
        const player = await tx.player.findUnique({
          where: { id: body.playerId },
          select: { userId: true },
        });
        if (!player) throw new GameError("NOT_FOUND", "Player not found");
        await tx.user.update({
          where: { id: player.userId },
          data: { bannedAt: new Date(), banReason: body.reason },
        });
        // revoke all refresh tokens — bannedAt already blocks refresh, this is
        // belt-and-braces if the ban is later lifted by direct DB edit
        await tx.refreshToken.deleteMany({ where: { userId: player.userId } });
        await tx.session.deleteMany({ where: { userId: player.userId } });
        await audit(tx, req.userId, "ban", body);
        return tx.player.findMany({
          where: { userId: player.userId },
          select: { id: true },
        });
      });
      // handshake rejects banned users from now on; kill live sockets too
      for (const p of players) disconnectPlayerSockets(p.id);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 2. Rename village / player / alliance
  app.post("/admin/rename", async (req, reply) => {
    try {
      const body = parse(adminRenameSchema, req.body);
      await gameTx(async (tx) => {
        if (body.kind === "village") {
          await tx.village.update({ where: { id: body.id }, data: { name: body.name } });
        } else if (body.kind === "player") {
          await tx.player.update({ where: { id: body.id }, data: { name: body.name } });
        } else {
          await tx.alliance.update({ where: { id: body.id }, data: { name: body.name } });
        }
        await audit(tx, req.userId, "rename", body);
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 3. Inspect any village
  app.get<{ Params: { id: string } }>("/admin/villages/:id", async (req, reply) => {
    try {
      const village = await prisma.village.findUnique({
        where: { id: req.params.id },
        include: {
          buildings: true,
          units: true,
          buildQueue: true,
          trainQueue: true,
          commandsIn: { where: { status: "MARCHING" }, include: { units: true } },
          commandsOut: { where: { status: "MARCHING" }, include: { units: true } },
          player: { select: { id: true, name: true, userId: true } },
        },
      });
      if (!village) throw new GameError("NOT_FOUND", "Village not found");
      await audit(prisma, req.userId, "inspect", { villageId: req.params.id });
      return reply.send(village);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 4. Resource adjust (with audit log)
  app.post("/admin/adjust-resources", async (req, reply) => {
    try {
      const body = parse(adminResourceAdjustSchema, req.body);
      await gameTx(async (tx) => {
        const village = await settleResources(body.villageId, tx);
        await tx.village.update({
          where: { id: body.villageId },
          data: {
            wood: Math.max(0, village.wood + body.wood),
            clay: Math.max(0, village.clay + body.clay),
            iron: Math.max(0, village.iron + body.iron),
          },
        });
        await audit(tx, req.userId, "adjust-resources", body);
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Custom worlds: create with any speed/size, open/close registration
  app.post("/admin/worlds", async (req, reply) => {
    try {
      const body = parse(adminCreateWorldSchema, req.body);
      const world = await gameTx(async (tx) => {
        const world = await tx.world.create({ data: body });
        await audit(tx, req.userId, "create-world", body);
        return world;
      });
      return reply.code(201).send({ world });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/admin/worlds/:id", async (req, reply) => {
    try {
      const body = parse(
        z.object({ status: z.enum(["OPEN", "CLOSED", "ARCHIVED"]) }),
        req.body,
      );
      await gameTx(async (tx) => {
        await tx.world.update({ where: { id: req.params.id }, data: { status: body.status } });
        await audit(tx, req.userId, "world-status", { worldId: req.params.id, ...body });
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Schedule a custom public event in a world
  app.post<{ Params: { id: string } }>("/admin/worlds/:id/events", async (req, reply) => {
    try {
      const body = parse(adminCreateEventSchema, req.body);
      const event = await createEvent({
        worldId: req.params.id,
        type: body.type,
        startsInMinutes: body.startsInMinutes,
        durationHours: body.durationHours,
        prizeWood: body.prizeWood,
        prizeClay: body.prizeClay,
        prizeIron: body.prizeIron,
      });
      // createEvent commits its own writes + schedules Redis jobs, so this
      // audit can't share its transaction — logged immediately after instead
      await audit(prisma, req.userId, "create-event", { worldId: req.params.id, ...body });
      return reply.code(201).send({ event });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 5. Broadcast news card
  app.post("/admin/broadcast", async (req, reply) => {
    try {
      const body = parse(adminBroadcastSchema, req.body);
      const news = await gameTx(async (tx) => {
        const news = await tx.newsCard.create({ data: body });
        await audit(tx, req.userId, "broadcast", body);
        return news;
      });
      return reply.send({ news });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 6. Remove a world-chat message. WorldMessage.deletedAt existed and GET
  // filtered on it, but nothing ever set it — admins had no way to remove
  // abusive world-chat messages (alliance chat has officer deletion).
  app.delete<{ Params: { id: string } }>("/admin/world-messages/:id", async (req, reply) => {
    try {
      await gameTx(async (tx) => {
        const updated = await tx.worldMessage.updateMany({
          where: { id: req.params.id, deletedAt: null },
          data: { deletedAt: new Date() },
        });
        if (updated.count === 0) throw new GameError("NOT_FOUND", "Message not found");
        await audit(tx, req.userId, "delete-world-message", { messageId: req.params.id });
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
