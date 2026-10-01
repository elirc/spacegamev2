import argon2 from "argon2";
import { z } from "zod";
import type { FastifyInstance } from "fastify";
import { loginSchema, logoutSchema, refreshSchema, registerSchema } from "@warband/shared";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { resolveActivePlayer } from "../plugins/auth";
import { disconnectSessionSockets } from "../lib/socket";
import {
  REFRESH_TOKEN_TTL_MS,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../lib/tokens";
import { GameError } from "../services/economy";
import { ensureWorld, spawnPlayerVillage } from "../services/worldgen";
import { recomputePoints } from "../services/construction";
import { seedSprintBaselines } from "../services/events";
import { parse, sendError } from "./helpers";
import { recoveryConfigured, requestRecovery, resetPassword } from "../services/recovery";

/** Issue an access/refresh pair, persisting the refresh token's jti. */
const tokenPair = async (userId: string, role: string, tx?: Tx, sessionId?: string): Promise<{ accessToken: string; refreshToken: string }> => {
  if (!tx) return gameTx((db) => tokenPair(userId, role, db, sessionId));
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_MS);
  const session = sessionId
    ? await tx.session.update({ where: { id: sessionId }, data: { expiresAt } })
    : await tx.session.create({ data: { userId, expiresAt } });
  const row = await tx.refreshToken.create({
    data: { userId, sessionId: session.id, expiresAt },
  });
  return {
    accessToken: signAccessToken(userId, role, session.id),
    refreshToken: signRefreshToken(userId, row.id, session.id),
  };
};

// verified against on unknown-email logins so response time doesn't reveal
// whether an email exists
const dummyHash = argon2.hash("dummy-password-for-constant-time");

export function authRoutes(app: FastifyInstance) {
  app.post("/auth/forgot-password", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (req, reply) => {
    try {
      const { email } = parse(z.object({ email: z.string().email().max(254) }), req.body);
      if (!recoveryConfigured()) return reply.code(503).send({ code: "RECOVERY_UNAVAILABLE", message: "Account recovery is not configured on this server. Contact the server operator." });
      await requestRecovery(email);
      return reply.send({ ok: true, message: "If this address is eligible, a recovery code will arrive by email. Check your spam folder too." });
    } catch (err) { return sendError(reply, err); }
  });
  app.post("/auth/reset-password", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    try {
      const body = parse(z.object({ code: z.string().regex(/^[a-f0-9]{64}$/), password: z.string().min(8).max(128) }), req.body);
      const ok = await resetPassword(body.code, body.password);
      if (!ok) return reply.code(400).send({ code: "INVALID_RECOVERY", message: "This recovery code is invalid or expired. Request a new code." });
      return reply.send({ ok: true });
    } catch (err) { return sendError(reply, err); }
  });
  // Register → create account, spawn village, return JWT pair (Doc 01 §7.1)
  app.post("/auth/register", {
    config: { rateLimit: { max: 5, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    try {
      const body = parse(registerSchema, req.body);
      const existing = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
      if (existing) throw new GameError("EMAIL_TAKEN", "Email already registered");

      // explicit world choice, else newest open world (created if none exist)
      let world;
      if (body.worldId) {
        world = await prisma.world.findUnique({ where: { id: body.worldId } });
        if (!world || world.status !== "OPEN") {
          throw new GameError("WORLD_CLOSED", "That world is not open for registration");
        }
      } else {
        world =
          (await prisma.world.findFirst({
            where: { status: "OPEN" },
            orderBy: { startedAt: "desc" },
          })) ?? (await ensureWorld());
      }
      // case-insensitive: "bob" may not visually impersonate "Bob"
      const nameTaken = await prisma.player.findFirst({
        where: { worldId: world.id, name: { equals: body.playerName, mode: "insensitive" } },
      });
      if (nameTaken) throw new GameError("NAME_TAKEN", "Player name already taken");

      const passwordHash = await argon2.hash(body.password);
      const register = () =>
        gameTx(async (tx) => {
          const user = await tx.user.create({
            data: { email: body.email.toLowerCase(), passwordHash },
          });
          const player = await tx.player.create({
            data: {
              userId: user.id,
              worldId: world.id,
              name: body.playerName,
              protectionUntil: new Date(), // set properly by spawnPlayerVillage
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
          return { user, player, village };
        });
      // two simultaneous registrations can race for the same spawn tile
      // (@@unique([worldId, x, y])) — retry with a fresh roll. P2002 on the
      // email/name uniques is deterministic: map it instead of re-rolling.
      let result: Awaited<ReturnType<typeof register>>;
      for (let attempt = 0; ; attempt++) {
        try {
          result = await register();
          break;
        } catch (err) {
          const e = err as { code?: string; meta?: { target?: unknown } };
          if (e.code === "P2002") {
            const target = Array.isArray(e.meta?.target) ? e.meta.target.join(",") : String(e.meta?.target ?? "");
            if (target.includes("email")) throw new GameError("EMAIL_TAKEN", "Email already registered");
            if (target.includes("name")) throw new GameError("NAME_TAKEN", "Player name already taken");
            if (attempt < 2) continue; // spawn-tile collision
          }
          throw err;
        }
      }

      await prisma.user.update({
        where: { id: result.user.id },
        data: { lastWorldId: world.id },
      });
      return reply.code(201).send({
        ...(await tokenPair(result.user.id, result.user.role)),
        player: {
          id: result.player.id,
          name: result.player.name,
          worldId: world.id,
        },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/auth/login", {
    config: { rateLimit: { max: 15, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    try {
      const body = parse(loginSchema, req.body);
      const user = await prisma.user.findUnique({ where: { email: body.email.toLowerCase() } });
      if (!user) {
        await argon2.verify(await dummyHash, body.password).catch(() => undefined);
        return reply.code(401).send({ code: "BAD_CREDENTIALS", message: "Invalid email or password" });
      }
      // .catch(false): deleted accounts store a non-PHC sentinel hash which
      // makes argon2.verify throw — treat any unverifiable hash as a mismatch
      // instead of a 500 (ban status is still only revealed after a correct
      // password, preserving the no-enumeration property).
      const passwordOk = await argon2
        .verify(user.passwordHash, body.password)
        .catch(() => false);
      if (!passwordOk) {
        return reply.code(401).send({ code: "BAD_CREDENTIALS", message: "Invalid email or password" });
      }
      if (user.bannedAt) {
        return reply.code(403).send({ code: "BANNED", message: user.banReason ?? "Account banned" });
      }
      return reply.send({ ...(await tokenPair(user.id, user.role)), player: await resolveActivePlayer(user.id, user.lastWorldId) });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/auth/refresh", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    try {
      const body = parse(refreshSchema, req.body);
      let payload;
      try { payload = verifyRefreshToken(body.refreshToken); }
      catch { return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid refresh token" }); }
      const pair = await gameTx(async (tx) => {
        const user = await tx.user.findUnique({ where: { id: payload.sub } });
        if (!user || user.bannedAt) return null;
        // Consume and replace in one transaction: storage failure cannot lose
        // the only usable credential. Stable sessions also own push devices.
        const row = await tx.refreshToken.findUnique({ where: { id: payload.jti } });
        if (!row || row.userId !== user.id || row.expiresAt <= new Date()) return null;
        const redeemed = await tx.refreshToken.deleteMany({ where: { id: row.id } });
        if (!redeemed.count) return null;
        return tokenPair(user.id, user.role, tx, row.sessionId ?? undefined);
      });
      if (!pair) return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid refresh token" });
      return reply.send(pair);
    } catch (err) {
      if (err instanceof GameError) return sendError(reply, err);
      req.log.error({ err }, "Refresh storage unavailable");
      return reply.code(503).send({ code: "SERVICE_UNAVAILABLE", message: "Service temporarily unavailable. Please try again." });
    }
  });

  // Revoke a refresh token (single session) or all of the user's sessions.
  // Session-bound access tokens and device registrations are revoked too.
  app.post("/auth/logout", async (req, reply) => {
    try {
      const body = parse(logoutSchema, req.body);
      let payload;
      try { payload = verifyRefreshToken(body.refreshToken); }
      catch { return reply.code(204).send(); }
      const sessions = await gameTx(async (tx) => {
        const active = await tx.refreshToken.findFirst({ where: { id: payload.jti, userId: payload.sub, expiresAt: { gt: new Date() } } });
        // An old rotated token may still close its own session (logout races
        // refresh), but cannot revoke another device through "everywhere".
        const where = body.everywhere && active ? { userId: payload.sub } : { userId: payload.sub, id: payload.sid ?? active?.sessionId ?? "" };
        const sessions = await tx.session.findMany({ where, select: { id: true } });
        await tx.session.deleteMany({ where });
        await tx.refreshToken.deleteMany({ where: body.everywhere && active ? { userId: payload.sub } : { id: payload.jti, userId: payload.sub } });
        await tx.user.updateMany({ where: { id: payload.sub }, data: { expoPushToken: null } });
        return sessions;
      });
      for (const session of sessions) disconnectSessionSockets(session.id);
      return reply.code(204).send();
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
