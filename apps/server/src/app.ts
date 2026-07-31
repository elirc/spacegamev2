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

/** Build the Fastify app (no listen, no workers) — shared by boot and tests. */
export async function buildApp(options: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: options.logger ?? env.NODE_ENV === "development",
    // Behind a proxy/LB every client shares the proxy IP, so "per-IP" limits
    // either lock everyone out together or do nothing. Opt-in via env because
    // trusting X-Forwarded-For while directly exposed lets clients spoof IPs.
    trustProxy: env.TRUST_PROXY,
  });
  await app.register(cors, { origin: env.CORS_ORIGINS ?? true });
  // Per-IP limits: a modest global ceiling on every route (Redis-backed so it
  // survives restarts and holds across instances), plus stricter per-route
  // overrides via config.rateLimit (auth endpoints: argon2 burns real CPU and
  // register/world-join spawn villages — the cheapest DoS in the app).
  // Skipped under test so the integration suite can hammer freely.
  if (env.NODE_ENV !== "test") {
    const { redisConnection } = await import("./lib/redis");
    await app.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: "1 minute",
      redis: redisConnection,
    });
  }

  app.get("/health", async () => ({ ok: true, now: new Date().toISOString() }));

  authRoutes(app); // public
  await app.register(async (scope) => villageRoutes(scope));
  await app.register(async (scope) => commandRoutes(scope));
  await app.register(async (scope) => miscRoutes(scope));
  await app.register(async (scope) => allianceRoutes(scope));
  await app.register(async (scope) => communityRoutes(scope));
  await app.register(async (scope) => adminRoutes(scope));

  return app;
}
