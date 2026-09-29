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
  }
}

/** Pick the player for the user's active world (lastWorldId), else any. */
export async function resolveActivePlayer(userId: string, lastWorldId: string | null) {
  const players = await prisma.player.findMany({
    where: { userId },
    select: { id: true, worldId: true },
    orderBy: { protectionUntil: "desc" }, // newest membership first as fallback
  });
  if (players.length === 0) return null;
  return players.find((p) => p.worldId === lastWorldId) ?? players[0];
}

/** preHandler: verify JWT, load the player, reject banned users. */
export async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  const header = req.headers.authorization ?? "";
  const token = header.replace(/^Bearer /, "");
  if (!token) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Missing token" });
  try {
    const payload = verifyAccessToken(token);
    const user = await prisma.user.findUnique({
      where: { id: payload.sub },
      select: { id: true, accountKind: true, role: true, bannedAt: true, premiumUntil: true, lastWorldId: true },
    });
    if (!user || user.accountKind !== "HUMAN") return reply.code(401).send({ code: "UNAUTHORIZED", message: "Unknown user" });
    if (user.bannedAt) return reply.code(403).send({ code: "BANNED", message: "Account banned" });
    const player = await resolveActivePlayer(user.id, user.lastWorldId);
    if (!player) return reply.code(401).send({ code: "NO_PLAYER", message: "No player in this world" });
    req.userId = user.id;
    req.userRole = user.role;
    req.playerId = player.id;
    req.worldId = player.worldId;
    req.premiumUntil = user.premiumUntil;
  } catch {
    return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid token" });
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
