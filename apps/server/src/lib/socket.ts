import type { Server as HttpServer } from "node:http";
import { Server as SocketServer } from "socket.io";
import { env } from "./env";
import { prisma } from "./prisma";
import { verifyAccessToken } from "./tokens";

let io: SocketServer | null = null;

export function initSocket(httpServer: HttpServer) {
  io = new SocketServer(httpServer, {
    cors: { origin: "*" },
  });

  io.use(async (socket, next) => {
    try {
      const token =
        (socket.handshake.auth?.token as string | undefined) ??
        (socket.handshake.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!token) return next(new Error("unauthorized"));
      const payload = verifyAccessToken(token);
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: { lastWorldId: true, bannedAt: true, accountKind: true },
      });
      if (!user || user.accountKind !== "HUMAN" || user.bannedAt) return next(new Error("unauthorized"));
      const players = await prisma.player.findMany({
        where: { userId: payload.sub },
        select: { id: true, allianceId: true, worldId: true },
      });
      const player =
        players.find((p) => p.worldId === user.lastWorldId) ?? players[0];
      if (!player) return next(new Error("no player"));
      socket.data.playerId = player.id;
      socket.data.allianceId = player.allianceId;
      socket.data.worldId = player.worldId;
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    socket.join(`player:${socket.data.playerId}`);
    if (socket.data.allianceId) socket.join(`alliance:${socket.data.allianceId}`);
    if (socket.data.worldId) socket.join(`world:${socket.data.worldId}`);
  });

  return io;
}

export const emitToPlayer = (playerId: string, event: string, payload: unknown) => {
  io?.to(`player:${playerId}`).emit(event, payload);
};

export const emitToAlliance = (allianceId: string, event: string, payload: unknown) => {
  io?.to(`alliance:${allianceId}`).emit(event, payload);
};

export const emitToWorld = (worldId: string, event: string, payload: unknown) => {
  io?.to(`world:${worldId}`).emit(event, payload);
};

/**
 * Keep a player's live sockets in the right alliance room when they join,
 * leave, or are kicked mid-session (otherwise chat/war-room events keep
 * flowing to the old room until they reconnect).
 */
export const refreshAllianceRoom = (
  playerId: string,
  oldAllianceId: string | null,
  newAllianceId: string | null,
) => {
  if (!io) return;
  const room = io.in(`player:${playerId}`);
  if (oldAllianceId) room.socketsLeave(`alliance:${oldAllianceId}`);
  if (newAllianceId) room.socketsJoin(`alliance:${newAllianceId}`);
};

/**
 * Force a player's live sockets to reconnect (world switch re-derives
 * playerId/world/alliance rooms in the handshake) or to go away entirely
 * (ban, account deletion — the handshake then rejects them).
 */
export const disconnectPlayerSockets = (playerId: string) => {
  io?.in(`player:${playerId}`).disconnectSockets(true);
};
