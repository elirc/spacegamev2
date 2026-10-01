// Local HTTP + Socket.IO + BullMQ smoke. Run after the integration suite.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { buildApp } from "../../apps/server/src/app";
import { prisma } from "../../apps/server/src/lib/prisma";
import { gameQueue } from "../../apps/server/src/lib/queues";
import { redisConnection, rateLimitRedis, producerRedis } from "../../apps/server/src/lib/redis";
import { initSocket } from "../../apps/server/src/lib/socket";
import { startWorkers } from "../../apps/server/src/workers";
const requireMobile = createRequire(resolve(__dirname, "../../apps/mobile/package.json"));
const { io } = requireMobile("socket.io-client");

async function main() {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || db.port !== "55432" || db.pathname !== "/warband_smoke") throw new Error("Isolated review DB only");
  const app = await buildApp({ logger: false });
  await app.listen({ host: "127.0.0.1", port: 53000 });
  const sockets = initSocket(app.server);
  const worker = startWorkers();
  let client: ReturnType<typeof io>;
  try {
    const world = await prisma.world.create({ data: { name: "Review HTTP smoke", speed: 10, size: 100 } });
    const base = "http://127.0.0.1:53000";
    const health = await fetch(`${base}/health`);
    const registration = await fetch(`${base}/auth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `smoke-${Date.now()}@review.invalid`, password: "review-local-test-only", playerName: "ReviewSmoke", worldId: world.id }) });
    const account = await registration.json() as any;
    if (registration.status !== 201) throw new Error(`Register: ${registration.status} ${JSON.stringify(account)}`);
    const headers = { authorization: `Bearer ${account.accessToken}`, "content-type": "application/json" };
    const villageResponse = await fetch(`${base}/villages`, { headers });
    const { villages } = await villageResponse.json() as any;
    const village = villages[0];
    const events: string[] = [];
    client = io(base, { auth: { token: account.accessToken }, transports: ["websocket"], reconnection: false });
    client.on("build:completed", () => events.push("build:completed"));
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("Socket connection timed out")), 10000);
      client.on("connect", () => { clearTimeout(deadline); resolve(); });
      client.on("connect_error", (e: Error) => { clearTimeout(deadline); reject(e); });
    });
    const build = await fetch(`${base}/villages/${village.id}/build`, { method: "POST", headers, body: JSON.stringify({ type: "TIMBER" }) });
    const built = await build.json() as any;
    if (build.status !== 201) throw new Error(`Build: ${JSON.stringify(built)}`);
    const delay = Math.max(0, new Date(built.item.completesAt).getTime() - Date.now()) + 2500;
    if (delay > 90000) throw new Error("Unexpected smoke timer duration");
    console.log(`Waiting ${Math.ceil(delay / 1000)}s for the real build timer`);
    let remaining = delay;
    while (remaining > 0) {
      const interval = Math.min(20000, remaining);
      await new Promise((resolve) => setTimeout(resolve, interval));
      remaining -= interval;
    }
    const after = await (await fetch(`${base}/villages/${village.id}`, { headers })).json() as any;
    const output = { health: health.status, register: registration.status, villages: villageResponse.status, socketConnected: client.connected, build: build.status, timberLevelBefore: village.buildings.TIMBER, timberLevelAfter: after.buildings.TIMBER, buildCompletedEvent: events.includes("build:completed"), remainingQueueItems: after.buildQueue.length };
    writeFileSync(resolve(__dirname, "upgrade-live-smoke-results.json"), JSON.stringify(output, null, 2) + "\n");
    console.log(JSON.stringify(output));
    if (output.timberLevelAfter !== 2 || !output.buildCompletedEvent) throw new Error("Worker/socket smoke did not complete");
  } finally {
    client?.disconnect();
    await worker.close();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await app.close();
    await gameQueue.close();
    redisConnection.disconnect();
    rateLimitRedis.disconnect(); producerRedis.disconnect();
    await prisma.$disconnect();
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
