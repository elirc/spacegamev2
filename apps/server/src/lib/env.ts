import "dotenv/config";

const req = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
};

export const env = {
  DATABASE_URL: req("DATABASE_URL", "postgresql://warband:warband@localhost:5432/warband"),
  REDIS_URL: req("REDIS_URL", "redis://localhost:6379"),
  JWT_SECRET: req("JWT_SECRET", "dev-secret-change-me"),
  JWT_REFRESH_SECRET: req("JWT_REFRESH_SECRET", "dev-refresh-secret-change-me"),
  PORT: parseInt(req("PORT", "3000"), 10),
  HOST: req("HOST", "0.0.0.0"),
  WORLD_NAME: req("WORLD_NAME", "World 1"),
  WORLD_SPEED: parseFloat(req("WORLD_SPEED", "1.0")),
  WORLD_SIZE: parseInt(req("WORLD_SIZE", "500"), 10),
  // Game-timer worker parallelism. Per-village ordering is enforced by the
  // due-list + atomic claims + row locks (see workers/handlers.ts), so values
  // > 1 are safe; raise the Prisma pool (?connection_limit=) alongside it.
  WORKER_CONCURRENCY: Math.max(1, parseInt(req("WORKER_CONCURRENCY", "4"), 10) || 1),
  // Set to "true" only when running behind a reverse proxy / load balancer so
  // per-IP rate limits key on the real client IP (X-Forwarded-For). Leave off
  // when directly exposed — trusting the header there lets clients spoof IPs.
  TRUST_PROXY: req("TRUST_PROXY", "false") === "true",
  // Comma-separated allowed origins for REST + socket CORS. Unset = permissive
  // (native mobile clients send no Origin header; tighten when a web client
  // ships).
  CORS_ORIGINS: process.env.CORS_ORIGINS?.split(",").map((s) => s.trim()).filter(Boolean),
  NODE_ENV: process.env.NODE_ENV ?? "development",
};

// A deployment running on the well-known dev secrets would allow anyone to
// forge tokens — refuse to boot instead. The old guard only fired on exactly
// NODE_ENV=production, so a staging box (or a prod deploy that forgot to set
// NODE_ENV) sailed through. Now: dev secrets are only tolerated when NODE_ENV
// is development/test AND the database is local — a non-localhost DATABASE_URL
// is treated as a real deployment regardless of NODE_ENV.
{
  const usingDevSecrets =
    env.JWT_SECRET === "dev-secret-change-me" ||
    env.JWT_REFRESH_SECRET === "dev-refresh-secret-change-me";
  const devLikeEnv = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  const dbHost = (() => {
    try {
      return new URL(env.DATABASE_URL).hostname;
    } catch {
      return "";
    }
  })();
  const localDb = dbHost === "localhost" || dbHost === "127.0.0.1" || dbHost === "::1";
  if (usingDevSecrets && (!devLikeEnv || !localDb)) {
    throw new Error(
      "JWT_SECRET / JWT_REFRESH_SECRET are still the well-known dev defaults. " +
        "Set real secrets (required outside NODE_ENV=development/test or when DATABASE_URL is not localhost).",
    );
  }
}
