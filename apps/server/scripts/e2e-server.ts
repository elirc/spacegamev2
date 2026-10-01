// Runs only against an explicitly designated test database. No test endpoints
// are added to the app; browser/device tests use the normal public API.
import { buildApp } from "../src/app";
import { prisma } from "../src/lib/prisma";
import { initSocket } from "../src/lib/socket";
import { startWorkers } from "../src/workers";
import { gameQueue } from "../src/lib/queues";
import { producerRedis, redisConnection, rateLimitRedis } from "../src/lib/redis";
import { startReconcileSweep } from "../src/reconcile";

async function main() {
  if (process.env.NODE_ENV !== "test" || process.env.E2E_ALLOW_TEST_DATABASE !== "1") throw new Error("Set NODE_ENV=test and E2E_ALLOW_TEST_DATABASE=1 for the disposable E2E database");
  await prisma.world.create({ data: { name: `E2E ${Date.now()}`, speed: 10, size: 100 } });
  const app = await buildApp({ logger: false });
  const worker = startWorkers();
  const sweep = startReconcileSweep();
  await app.listen({ port: Number(process.env.E2E_API_PORT ?? 3301), host: "127.0.0.1" });
  initSocket(app.server);
  const shutdown = async () => {
    clearInterval(sweep);
    await worker.close(); await app.close(); await gameQueue.close();
    producerRedis.disconnect(); redisConnection.disconnect(); rateLimitRedis.disconnect();
    await prisma.$disconnect(); process.exit(0);
  };
  process.on("SIGINT", () => void shutdown()); process.on("SIGTERM", () => void shutdown());
}
main().catch((err) => { console.error(err); process.exit(1); });
