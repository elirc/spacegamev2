import argon2 from "argon2";
import type { FastifyInstance } from "fastify";
import { loginSchema, logoutSchema, refreshSchema, registerSchema } from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import {
  REFRESH_TOKEN_TTL_MS,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from "../lib/tokens";
import { GameError } from "../services/economy";
import { ensureWorld, spawnPlayerVillage } from "../services/worldgen";
import { recomputePoints } from "../services/construction";
import { parse, sendError } from "./helpers";

/** Issue an access/refresh pair, persisting the refresh token's jti. */
const tokenPair = async (userId: string, role: string) => {
  const row = await prisma.refreshToken.create({
    data: { userId, expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS) },
  });
  return {
    accessToken: signAccessToken(userId, role),
    refreshToken: signRefreshToken(userId, row.id),
  };
};

// verified against on unknown-email logins so response time doesn't reveal
// whether an email exists
const dummyHash = argon2.hash("dummy-password-for-constant-time");

export function authRoutes(app: FastifyInstance) {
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
      return reply.send(await tokenPair(user.id, user.role));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/auth/refresh", {
    config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    try {
      const body = parse(refreshSchema, req.body);
      const payload = verifyRefreshToken(body.refreshToken);
      const user = await prisma.user.findUnique({ where: { id: payload.sub } });
      if (!user || user.bannedAt) {
        return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid refresh token" });
      }
      // Rotation: the jti must still exist and is deleted on use, so a token
      // can only be redeemed once — a stolen refresh token dies as soon as
      // either party refreshes. deleteMany's count doubles as the existence
      // check (atomic under concurrent redemption of the same token).
      const redeemed = await prisma.refreshToken.deleteMany({
        where: { id: payload.jti, userId: user.id, expiresAt: { gt: new Date() } },
      });
      if (redeemed.count === 0) {
        return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid refresh token" });
      }
      // opportunistic cleanup of this user's expired rows
      await prisma.refreshToken.deleteMany({
        where: { userId: user.id, expiresAt: { lt: new Date() } },
      });
      return reply.send(await tokenPair(user.id, user.role));
    } catch (err) {
      if (err instanceof GameError) return sendError(reply, err);
      return reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid refresh token" });
    }
  });

  // Revoke a refresh token (single session) or all of the user's sessions.
  // Access tokens stay valid ≤15 min; this kills the long-lived credential.
  app.post("/auth/logout", async (req, reply) => {
    try {
      const body = parse(logoutSchema, req.body);
      const payload = verifyRefreshToken(body.refreshToken);
      if (body.everywhere) {
        await prisma.refreshToken.deleteMany({ where: { userId: payload.sub } });
      } else {
        await prisma.refreshToken.deleteMany({ where: { id: payload.jti, userId: payload.sub } });
      }
      return reply.code(204).send();
    } catch {
      // invalid/expired token → nothing to revoke; don't leak validity
      return reply.code(204).send();
    }
  });
}
