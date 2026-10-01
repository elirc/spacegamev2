import { buildApp } from "../../apps/server/src/app";
import { prisma } from "../../apps/server/src/lib/prisma";
import { gameQueue } from "../../apps/server/src/lib/queues";
import { redisConnection, rateLimitRedis, producerRedis } from "../../apps/server/src/lib/redis";
import { signAccessToken, signRefreshToken } from "../../apps/server/src/lib/tokens";

async function main() {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || db.port !== "55433") throw new Error("Use unused review DB port");
  const app = await buildApp({ logger: false });
  try {
    const access = await app.inject({ method: "GET", url: "/me", headers: { authorization: `Bearer ${signAccessToken("review-user", "USER")}` } });
    const refresh = await app.inject({ method: "POST", url: "/auth/refresh", payload: { refreshToken: signRefreshToken("review-user", "review-session") } });
    console.log(JSON.stringify({ databaseUnavailable: true, accessStatus: access.statusCode, refreshStatus: refresh.statusCode, accessBody: access.json(), refreshBody: refresh.json() }));
  } finally {
    await app.close();
    await gameQueue.close();
    redisConnection.disconnect();
    rateLimitRedis.disconnect(); producerRedis.disconnect();
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
