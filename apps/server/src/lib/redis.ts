import IORedis from "ioredis";
import { env } from "./env";

/** BullMQ requires maxRetriesPerRequest: null. */
export const redisConnection = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  lazyConnect: false,
});

// Without a listener every hiccup during a Redis outage surfaces as an
// unhandled-error warning spam; ioredis reconnects on its own regardless.
redisConnection.on("error", (err) => {
  console.error("[redis] connection error:", err.message);
});

/** Producers must reject during outages; only workers use unlimited retries. */
export const producerRedis = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  enableReadyCheck: false,
  connectTimeout: 2_000,
  commandTimeout: 2_000,
});
producerRedis.on("error", (err) => console.error("[redis:producer]", err.message));

/**
 * Separate connection for the HTTP rate limiter. The BullMQ connection's
 * required maxRetriesPerRequest: null makes every command queue FOREVER while
 * Redis is down — sharing it meant the limiter's onRequest await never
 * settled, turning a Redis outage into a total API outage (every route,
 * including /health, hung). This connection fails fast instead, and the
 * limiter is configured to let requests through on Redis errors.
 */
export const rateLimitRedis = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false,
  enableReadyCheck: false,
  connectTimeout: 2_000,
  lazyConnect: false,
});
rateLimitRedis.on("error", (err) => {
  console.error("[redis:ratelimit] connection error:", err.message);
});
