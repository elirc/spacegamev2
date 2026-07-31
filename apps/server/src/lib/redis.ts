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
