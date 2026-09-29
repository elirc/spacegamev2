/**
 * Attack-wave load benchmark: seeds an isolated bench world, fires WAVE_SIZE
 * simultaneous attacks spread over TARGETS villages, and measures how long
 * the worker takes to drain the wave.
 *
 *   WAVE_SIZE=1000 TARGETS=200 WORKER_CONCURRENCY=4 pnpm bench:wave
 *
 * Imported only after the isolated-infrastructure guard in bench-wave.ts.
 * Removes only jobs/entities belonging to its benchmark world.
 */
import "./require-isolation";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { prisma } from "../src/lib/prisma";
import { gameQueue, removeGameJob, scheduleGameJobs } from "../src/lib/queues";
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
  const jobs = await prisma.command.findMany({
    where: { originVillage: { worldId } }, select: { jobId: true },
  });
  for (const { jobId } of jobs) await removeGameJob(jobId);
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

export async function runWaveBenchmark() {
  if (env.NODE_ENV === "production") {
    throw new Error("bench-wave seeds and deletes data — refusing to run in production");
  }
  console.log(
    `wave=${WAVE_SIZE} targets=${TARGETS} worker concurrency=${env.WORKER_CONCURRENCY}`,
  );

  if (!Number.isSafeInteger(WAVE_SIZE) || WAVE_SIZE < 1 || WAVE_SIZE > 100_000 ||
      !Number.isSafeInteger(TARGETS) || TARGETS < 1 || TARGETS > 1000) {
    throw new Error("WAVE_SIZE must be 1-100000 and TARGETS must be 1-1000");
  }
  const { world, attacker, defender, attackerUser, defenderUser, defenders, origins } =
    await seed();

  let worker: ReturnType<typeof startWorkers> | undefined;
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

    worker = startWorkers();
    const commandIds = commandRows.map((c) => c.id);
    const t0 = arrivesAt.getTime();
    process.stdout.write("waiting for wave to land");
    for (;;) {
      if (Date.now() - t0 > 120_000) throw new Error("Wave benchmark exceeded its 120 second drain deadline");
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
    const result = { scenario: "simultaneous-real-engine-attack-wave", waveSize: WAVE_SIZE, targets: TARGETS,
      concurrency: env.WORKER_CONCURRENCY, drainMs, battlesPerSecond: WAVE_SIZE / (drainMs / 1000),
      measuredAt: new Date().toISOString(), platform: `${process.platform}/${process.arch}`, node: process.version,
      limitations: "Single disposable local Docker wave using real command workers; 250 ms completion polling; no concurrent human HTTP probe or bot scheduler; no sustained capacity claim." };
    if (process.env.WAVE_BENCH_OUTPUT) await writeFile(resolve(process.env.WAVE_BENCH_OUTPUT), JSON.stringify(result, null, 2) + "\n");
  } finally {
    if (worker) await worker.close();
    await cleanup(world.id, [attackerUser.id, defenderUser.id], [attacker.id, defender.id]);
    await gameQueue.close();
    redisConnection.disconnect();
    await prisma.$disconnect();
  }
}
