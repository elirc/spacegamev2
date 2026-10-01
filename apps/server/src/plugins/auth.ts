import type { FastifyReply, FastifyRequest } from "fastify";
import { isPremium } from "@warband/shared";
import { prisma } from "../lib/prisma";
import { verifyAccessToken } from "../lib/tokens";

declare module "fastify" {
  interface FastifyRequest {
    userId: string;
    userRole: string;
    playerId: string;
    worldId: string;
    premiumUntil: Date | null;
    sessionId?: string;
  }
}

/** Pick the player for the user's active world (lastWorldId), else any. */
export function pickActivePlayer<T extends { worldId: string }>(
  players: T[],
  lastWorldId: string | null,
): T | null {
  if (players.length === 0) return null;
  return players.find((p) => p.worldId === lastWorldId) ?? players[0];
}

export async function resolveActivePlayer(userId: string, lastWorldId: string | null) {
  const players = await prisma.player.findMany({
    where: { userId },
    select: { id: true, worldId: true },
    orderBy: { protectionUntil: "desc" }, // newest membership first as fallback
  });
  return pickActivePlayer(players, lastWorldId);
}

/** preHandler: verify JWT, load the player, reject banned users. */
export async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization ?? "";
  const token = header.replace(/^Bearer /, "");
  if (!token) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Missing token" });
  let payload;
  try { payload = verifyAccessToken(token); }
  catch { return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid token" }); }
  try {
    // ONE query for user + players — this runs on every authenticated request,
    // so a second round trip here doubles the fixed DB cost of the whole API
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        role: true,
        bannedAt: true,
        premiumUntil: true,
        lastWorldId: true,
        players: {
          select: { id: true, worldId: true },
          orderBy: { protectionUntil: "desc" }, // newest membership first as fallback
        },
      },
    });
    if (!user) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Unknown user" });
    if (user.bannedAt) return reply.code(403).send({ code: "BANNED", message: "Account banned" });
    if (payload.sid) {
      const session = await prisma.session.findFirst({ where: { id: payload.sid, userId: user.id, expiresAt: { gt: new Date() } } });
      if (!session) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Session ended" });
      req.sessionId = session.id;
    }
    const worldHeader = req.headers["x-world-id"];
    if (worldHeader !== undefined && (typeof worldHeader !== "string" || !user.players.some((p) => p.worldId === worldHeader))) {
      return reply.code(403).send({ code: "WORLD_NOT_JOINED", message: "Join this world before opening it" });
    }
    const player = pickActivePlayer(user.players, worldHeader as string | undefined ?? user.lastWorldId);
    if (!player) return reply.code(401).send({ code: "NO_PLAYER", message: "No player in this world" });
    req.userId = user.id;
    req.userRole = user.role;
    req.playerId = player.id;
    req.worldId = player.worldId;
    req.premiumUntil = user.premiumUntil;
  } catch (err) {
    req.log.error({ err }, "Authentication storage unavailable");
    return reply.code(503).send({ code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable. Please try again." });
  }
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  if (req.userRole !== "ADMIN") {
    return reply.code(403).send({ code: "FORBIDDEN", message: "Admin only" });
  }
}

/** Doc 05 §1 — entitlement stub. Nothing uses it yet, but it exists. */
export async function requirePremium(req: FastifyRequest, reply: FastifyReply) {
  if (!isPremium({ premiumUntil: req.premiumUntil })) {
    return reply.code(402).send({ code: "PREMIUM_REQUIRED", message: "Premium subscription required" });
  }
}
