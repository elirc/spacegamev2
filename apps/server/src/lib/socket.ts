import type { Server as HttpServer } from "node:http";
import { Server as SocketServer } from "socket.io";
import { env } from "./env";
import { makeRateLimiter } from "./moderation";
import { prisma } from "./prisma";
import { verifyAccessToken } from "./tokens";

let io: SocketServer | null = null;

// Each accepted handshake costs 2 DB queries — cap churn per IP, and cap
// concurrent sockets per player so one leaked token can't hold the server's
// file descriptors hostage.
const handshakeAllowed = makeRateLimiter(20, 10_000);
const MAX_SOCKETS_PER_PLAYER = 5;

export function initSocket(httpServer: HttpServer) {
  io = new SocketServer(httpServer, {
    cors: { origin: env.CORS_ORIGINS ?? "*" },
  });

  io.use(async (socket, next) => {
    try {
      // Engine.IO's handshake.address is the raw TCP peer — behind a proxy/LB
      // that is the proxy's IP, collapsing every player into ONE rate-limit
      // bucket (a 20-connect reconnect storm would lock out the whole world).
      // Honor X-Forwarded-For only when TRUST_PROXY is set — and take the
      // RIGHTMOST entry: standard proxies (nginx, ALB) APPEND the peer they
      // saw to a client-supplied header, so the leftmost value is
      // attacker-chosen (spoof a fresh IP per connect to bypass the limit, or
      // a victim's IP to consume their bucket); only the last hop, added by
      // the proxy we trust, is trustworthy.
      const forwarded = socket.handshake.headers["x-forwarded-for"];
      const forwardedStr = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded;
      const clientIp =
        env.TRUST_PROXY && forwardedStr
          ? (forwardedStr.split(",").at(-1)?.trim() ?? socket.handshake.address)
          : socket.handshake.address;
      if (!handshakeAllowed(clientIp ?? "unknown")) {
        return next(new Error("rate limited"));
      }
      const token =
        (socket.handshake.auth?.token as string | undefined) ??
        (socket.handshake.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!token) return next(new Error("unauthorized"));
      const payload = verifyAccessToken(token);
      if (payload.sid && !await prisma.session.findFirst({ where: { id: payload.sid, userId: payload.sub, expiresAt: { gt: new Date() } } })) return next(new Error("unauthorized"));
      // Same ordering as REST auth (plugins/auth.ts pickActivePlayer) — an
      // unordered fallback could put sockets in a different world's rooms than
      // the API is serving when lastWorldId is null/stale. One query for
      // user + players, same as the REST preHandler.
      const user = await prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          lastWorldId: true,
          bannedAt: true,
          players: {
            select: { id: true, allianceId: true, worldId: true },
            orderBy: { protectionUntil: "desc" },
          },
        },
      });
      if (!user || user.bannedAt) return next(new Error("unauthorized"));
      const worldId = socket.handshake.auth?.worldId;
      const player = worldId
        ? user.players.find((p) => p.worldId === worldId)
        : user.players.find((p) => p.worldId === user.lastWorldId) ?? user.players[0];
      if (!player) return next(new Error("no player"));
      socket.data.playerId = player.id;
      socket.data.allianceId = player.allianceId;
      socket.data.worldId = player.worldId;
      socket.data.sessionId = payload.sid;
      next();
    } catch {
      next(new Error("unauthorized"));
    }
  });

  io.on("connection", (socket) => {
    const room = io?.sockets.adapter.rooms.get(`player:${socket.data.playerId}`);
    if (room && room.size >= MAX_SOCKETS_PER_PLAYER) {
      socket.disconnect(true);
      return;
    }
    socket.join(`player:${socket.data.playerId}`);
    if (socket.data.sessionId) socket.join(`session:${socket.data.sessionId}`);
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

export const disconnectSessionSockets = (sessionId: string) => {
  io?.in(`session:${sessionId}`).disconnectSockets(true);
};
