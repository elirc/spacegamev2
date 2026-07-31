/**
 * Attack-wave load benchmark: seeds an isolated bench world, fires WAVE_SIZE
 * simultaneous attacks spread over TARGETS villages, and measures how long
 * the worker takes to drain the wave.
 *
 *   WAVE_SIZE=1000 TARGETS=200 WORKER_CONCURRENCY=4 pnpm bench:wave
 *
 * Needs Postgres + Redis (docker compose up -d). Obliterates the BullMQ queue
 * before/after and deletes everything it created — dev/staging only.
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { prisma } from "../src/lib/prisma";
import { gameQueue, scheduleGameJobs } from "../src/lib/queues";
import { redisConnection } from "../src/lib/redis";
import { startWorkers } from "../src/workers";
import { env } from "../src/lib/env";

const WAVE_SIZE = parseInt(process.env.WAVE_SIZE ?? "1000", 10);
const TARGETS = Math.min(parseInt(process.env.TARGETS ?? "200", 10), WAVE_SIZE);
const LEAD_MS = 3_000; // all attacks arrive this far in the future, together

const STARTING_LEVELS = ["HQ", "TIMBER", "CLAY", "IRON", "FARM", "WAREHOUSE", "BARRACKS"];

async function seed() {
  const world = await prisma.world.create({
    data: { name: `bench-${Date.now()}`, speed: 1, size: 999, status: "CLOSED" },
  });
  const stamp = Date.now();
  const attackerUser = await prisma.user.create({
    data: { email: `bench-att-${stamp}@bench.invalid`, passwordHash: "bench" },
  });
  const defenderUser = await prisma.user.create({
    data: { email: `bench-def-${stamp}@bench.invalid`, passwordHash: "bench" },
  });
  const attacker = await prisma.player.create({
    data: { userId: attackerUser.id, worldId: world.id, name: "BenchAttacker", protectionUntil: new Date(0) },
  });
  const defender = await prisma.player.create({
    data: { userId: defenderUser.id, worldId: world.id, name: "BenchDefender", protectionUntil: new Date(0) },
  });

  // TARGETS defender villages + TARGETS attacker origins on a 2-row grid
  const villageRows = [];
  for (let i = 0; i < TARGETS; i++) {
    villageRows.push(
      { id: randomUUID(), worldId: world.id, playerId: defender.id, name: `def-${i}`, x: i, y: 0 },
      { id: randomUUID(), worldId: world.id, playerId: attacker.id, name: `att-${i}`, x: i, y: 10 },
    );
  }
  await prisma.village.createMany({ data: villageRows });
  await prisma.building.createMany({
    data: villageRows.flatMap((v) =>
      STARTING_LEVELS.map((type) => ({ villageId: v.id, type, level: 1 })),
    ),
  });
  const defenders = villageRows.filter((v) => v.name.startsWith("def-"));
  const origins = villageRows.filter((v) => v.name.startsWith("att-"));
  // garrisons so battles do real math
  await prisma.villageUnit.createMany({
    data: defenders.map((v) => ({ villageId: v.id, unitType: "SPEAR", count: 40 })),
  });
  return { world, attacker, defender, attackerUser, defenderUser, defenders, origins };
}

async function cleanup(worldId: string, userIds: string[], playerIds: string[]) {
  await prisma.commandUnit.deleteMany({ where: { command: { originVillage: { worldId } } } });
  await prisma.command.deleteMany({ where: { originVillage: { worldId } } });
  await prisma.report.deleteMany({ where: { playerId: { in: playerIds } } });
  await prisma.villageUnit.deleteMany({ where: { village: { worldId } } });
  await prisma.building.deleteMany({ where: { village: { worldId } } });
  await prisma.trainQueueItem.deleteMany({ where: { village: { worldId } } });
  await prisma.buildQueueItem.deleteMany({ where: { village: { worldId } } });
  await prisma.village.deleteMany({ where: { worldId } });
  await prisma.player.deleteMany({ where: { id: { in: playerIds } } });
  await prisma.world.delete({ where: { id: worldId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

async function main() {
  if (env.NODE_ENV === "production") {
    throw new Error("bench-wave seeds and deletes data — refusing to run in production");
  }
  // NODE_ENV defaults to "development", so that guard alone lets a shell
  // pointed at a real DATABASE_URL sail through. This script OBLITERATES the
  // shared game queue (a live dev server's timers included) and seeds/deletes
  // rows — require an explicit opt-in and a local database.
  if (process.env.BENCH !== "1") {
    throw new Error(
      "bench-wave wipes the game queue and writes to the DB — set BENCH=1 to confirm",
    );
  }
  const dbHost = new URL(env.DATABASE_URL).hostname;
  if (dbHost !== "localhost" && dbHost !== "127.0.0.1" && dbHost !== "::1") {
    throw new Error(`bench-wave refuses non-localhost DATABASE_URL (host=${dbHost})`);
  }
  console.log(
    `wave=${WAVE_SIZE} targets=${TARGETS} worker concurrency=${env.WORKER_CONCURRENCY}`,
  );

  await gameQueue.obliterate({ force: true });
  const { world, attacker, defender, attackerUser, defenderUser, defenders, origins } =
    await seed();

  try {
    const departedAt = new Date();
    const arrivesAt = new Date(Date.now() + LEAD_MS);
    const commandRows = Array.from({ length: WAVE_SIZE }, (_, i) => {
      const id = randomUUID();
      return {
        id,
        kind: "ATTACK",
        originVillageId: origins[i % TARGETS].id,
        targetVillageId: defenders[i % TARGETS].id,
        ownerPlayerId: attacker.id,
        departedAt,
        arrivesAt,
        status: "MARCHING",
        jobId: `command.arrive_${id}`,
      };
    });
    await prisma.command.createMany({ data: commandRows });
    await prisma.commandUnit.createMany({
      data: commandRows.map((c) => ({ commandId: c.id, unitType: "AXE", count: 50 })),
    });
    await scheduleGameJobs(
      commandRows.map((c) => ({
        name: "command.arrive" as const,
        entityId: c.id,
        delayMs: arrivesAt.getTime() - Date.now(),
      })),
    );

    const worker = startWorkers();
    const commandIds = commandRows.map((c) => c.id);
    const t0 = arrivesAt.getTime();
    process.stdout.write("waiting for wave to land");
    for (;;) {
      const remaining = await prisma.command.count({
        where: { id: { in: commandIds }, status: "MARCHING" },
      });
      if (remaining === 0) break;
      process.stdout.write(` ${remaining}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    const drainMs = Date.now() - t0;
    console.log(
      `\nresolved ${WAVE_SIZE} simultaneous attacks in ${(drainMs / 1000).toFixed(2)}s ` +
        `→ ${(WAVE_SIZE / (drainMs / 1000)).toFixed(0)} battles/sec ` +
        `(concurrency ${env.WORKER_CONCURRENCY})`,
    );
    await worker.close();
  } finally {
    await gameQueue.obliterate({ force: true }).catch(() => undefined);
    await cleanup(world.id, [attackerUser.id, defenderUser.id], [attacker.id, defender.id]);
    await gameQueue.close();
    redisConnection.disconnect();
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
