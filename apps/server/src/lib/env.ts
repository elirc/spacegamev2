import "dotenv/config";

const req = (name: string, fallback?: string): string => {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env var ${name}`);
  return v;
};

// Fail fast at boot on malformed numbers — a NaN here otherwise flows into
// world speed / production / travel formulas and surfaces as 500s far from
// the actual cause (one bad env var).
const reqNum = (name: string, fallback: string, parse: (s: string) => number): number => {
  const value = req(name, fallback);
  const n = parse(value);
  if (!value.trim() || !Number.isFinite(n) || n !== Number(value) || n <= 0) throw new Error(`Env var ${name} must be a positive number`);
  return n;
};

export const env = {
  DATABASE_URL: req("DATABASE_URL", "postgresql://warband:warband@localhost:5432/warband"),
  REDIS_URL: req("REDIS_URL", "redis://localhost:6379"),
  JWT_SECRET: req("JWT_SECRET", "dev-secret-change-me"),
  JWT_REFRESH_SECRET: req("JWT_REFRESH_SECRET", "dev-refresh-secret-change-me"),
  PORT: reqNum("PORT", "3000", (s) => parseInt(s, 10)),
  HOST: req("HOST", "0.0.0.0"),
  WORLD_NAME: req("WORLD_NAME", "World 1"),
  WORLD_SPEED: reqNum("WORLD_SPEED", "1.0", parseFloat),
  WORLD_SIZE: reqNum("WORLD_SIZE", "500", (s) => parseInt(s, 10)),
  // Game-timer worker parallelism. Per-village ordering is enforced by the
  // due-list + atomic claims + row locks (see workers/handlers.ts), so values
  // > 1 are safe; raise the Prisma pool (?connection_limit=) alongside it.
  WORKER_CONCURRENCY: reqNum("WORKER_CONCURRENCY", "4", (s) => parseInt(s, 10)),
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
  const weak = (secret: string) => secret.length < 32 || /change.?me|example|placeholder|dev.secret/i.test(secret) || new Set(secret).size < 12;
  const usingDevSecrets = weak(env.JWT_SECRET) || weak(env.JWT_REFRESH_SECRET) || env.JWT_SECRET === env.JWT_REFRESH_SECRET;
  const devLikeEnv = env.NODE_ENV === "development" || env.NODE_ENV === "test";
  const dbHost = (() => {
    try {
      return new URL(env.DATABASE_URL).hostname;
    } catch {
      return "";
    }
  })();
  const localDb = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(dbHost);
  if (usingDevSecrets && (!devLikeEnv || !localDb)) {
    throw new Error(
      "JWT_SECRET / JWT_REFRESH_SECRET must be distinct, random secrets of at least 32 characters. " +
        "Generate each with: node -e \"console.log(require('node:crypto').randomBytes(48).toString('base64url'))\"",
    );
  }
}
