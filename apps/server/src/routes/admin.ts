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

/** Doc 05 §4 — the 5 admin endpoints. Ugly is fine; audited is mandatory. */
export function adminRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);
  app.addHook("preHandler", requireAdmin);

  const audit = (adminId: string, action: string, details: object) =>
    prisma.adminAuditLog.create({ data: { adminId, action, details } });

  // 1. Ban player
  app.post("/admin/ban", async (req, reply) => {
    try {
      const body = parse(adminBanSchema, req.body);
      const player = await prisma.player.findUnique({
        where: { id: body.playerId },
        select: { userId: true },
      });
      if (!player) throw new GameError("NOT_FOUND", "Player not found");
      await prisma.user.update({
        where: { id: player.userId },
        data: { bannedAt: new Date(), banReason: body.reason },
      });
      // revoke all refresh tokens — bannedAt already blocks refresh, this is
      // belt-and-braces if the ban is later lifted by direct DB edit
      await prisma.refreshToken.deleteMany({ where: { userId: player.userId } });
      // handshake rejects banned users from now on; kill live sockets too
      const players = await prisma.player.findMany({
        where: { userId: player.userId },
        select: { id: true },
      });
      for (const p of players) disconnectPlayerSockets(p.id);
      await audit(req.userId, "ban", body);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 2. Rename village / player / alliance
  app.post("/admin/rename", async (req, reply) => {
    try {
      const body = parse(adminRenameSchema, req.body);
      if (body.kind === "village") {
        await prisma.village.update({ where: { id: body.id }, data: { name: body.name } });
      } else if (body.kind === "player") {
        await prisma.player.update({ where: { id: body.id }, data: { name: body.name } });
      } else {
        await prisma.alliance.update({ where: { id: body.id }, data: { name: body.name } });
      }
      await audit(req.userId, "rename", body);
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
      await audit(req.userId, "inspect", { villageId: req.params.id });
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
      });
      await audit(req.userId, "adjust-resources", body);
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Custom worlds: create with any speed/size, open/close registration
  app.post("/admin/worlds", async (req, reply) => {
    try {
      const body = parse(adminCreateWorldSchema, req.body);
      const world = await prisma.world.create({ data: body });
      await audit(req.userId, "create-world", body);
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
      await prisma.world.update({ where: { id: req.params.id }, data: { status: body.status } });
      await audit(req.userId, "world-status", { worldId: req.params.id, ...body });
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
      await audit(req.userId, "create-event", { worldId: req.params.id, ...body });
      return reply.code(201).send({ event });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // 5. Broadcast news card
  app.post("/admin/broadcast", async (req, reply) => {
    try {
      const body = parse(adminBroadcastSchema, req.body);
      const news = await prisma.newsCard.create({ data: body });
      await audit(req.userId, "broadcast", body);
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
      const updated = await prisma.worldMessage.updateMany({
        where: { id: req.params.id, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (updated.count === 0) throw new GameError("NOT_FOUND", "Message not found");
      await audit(req.userId, "delete-world-message", { messageId: req.params.id });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
