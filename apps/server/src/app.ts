import Fastify from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { env } from "./lib/env";
import { authRoutes } from "./routes/auth";
import { villageRoutes } from "./routes/villages";
import { commandRoutes } from "./routes/commands";
import { miscRoutes } from "./routes/misc";
import { allianceRoutes } from "./routes/alliances";
import { communityRoutes } from "./routes/community";
import { adminRoutes } from "./routes/admin";
import { prisma } from "./lib/prisma";
import { readiness } from "./lib/operations";

/** Build the Fastify app (no listen, no workers) — shared by boot and tests. */
export async function buildApp(options: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: options.logger ?? (env.NODE_ENV !== "test" ? { redact: ["req.headers.authorization", "req.headers.cookie"] } : false),
    // Behind a proxy/LB every client shares the proxy IP, so "per-IP" limits
    // either lock everyone out together or do nothing. Opt-in via env because
    // trusting X-Forwarded-For while directly exposed lets clients spoof IPs.
    // Trust EXACTLY ONE hop (the LB), not `true`: boolean true trusts every
    // hop, which resolves request.ip to the LEFTMOST — client-supplied —
    // XFF entry, letting an attacker mint a fresh IP per request to bypass
    // the HTTP rate limits (the same spoof the socket handshake limiter
    // guards against by taking the rightmost hop).
    trustProxy: env.TRUST_PROXY ? 1 : false,
  });
  await app.register(cors, { origin: env.CORS_ORIGINS ?? true });
  // Per-IP limits: a modest global ceiling on every route (Redis-backed so it
  // survives restarts and holds across instances), plus stricter per-route
  // overrides via config.rateLimit (auth endpoints: argon2 burns real CPU and
  // register/world-join spawn villages — the cheapest DoS in the app).
  // Skipped under test so the integration suite can hammer freely.
  if (env.NODE_ENV !== "test") {
    // Dedicated fail-fast connection — NOT the BullMQ one, whose required
    // maxRetriesPerRequest: null queues commands forever during an outage and
    // hung every HTTP request behind the limiter's await (see lib/redis.ts).
    const { rateLimitRedis } = await import("./lib/redis");
    await app.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: "1 minute",
      redis: rateLimitRedis,
      // availability over strictness: if Redis is down, serve unthrottled
      // rather than 500/hang every request
      skipOnError: true,
    });
  }

  app.get("/health", async () => ({ ok: true, now: new Date().toISOString() }));
  app.get("/ready", async (_req, reply) => {
    const dependencies = await readiness();
    const ok = dependencies.database && dependencies.scheduler;
    return reply.code(ok ? 200 : 503).send({ ok, dependencies });
  });
  app.addHook("onResponse", async (req, reply) => {
    if (req.userId && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      // Record outcome/route, never credentials, chat text, or request bodies.
      await prisma.actionAudit.create({ data: { userId: req.userId, playerId: req.playerId, worldId: req.worldId,
        action: `${req.method} ${req.routeOptions.url}`, status: reply.statusCode, requestId: req.id } })
        .catch((err) => req.log.error({ err }, "Action audit unavailable"));
    }
  });

  authRoutes(app); // public
  await app.register(async (scope) => villageRoutes(scope));
  await app.register(async (scope) => commandRoutes(scope));
  await app.register(async (scope) => miscRoutes(scope));
  await app.register(async (scope) => allianceRoutes(scope));
  await app.register(async (scope) => communityRoutes(scope));
  await app.register(async (scope) => adminRoutes(scope));

  return app;
}
