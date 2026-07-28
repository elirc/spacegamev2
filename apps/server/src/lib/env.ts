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
  NODE_ENV: process.env.NODE_ENV ?? "development",
};

// A production deployment running on the well-known dev secrets would allow
// anyone to forge tokens — refuse to boot instead.
if (env.NODE_ENV === "production") {
  if (
    env.JWT_SECRET === "dev-secret-change-me" ||
    env.JWT_REFRESH_SECRET === "dev-refresh-secret-change-me"
  ) {
    throw new Error(
      "JWT_SECRET / JWT_REFRESH_SECRET must be set to real values in production",
    );
  }
}
