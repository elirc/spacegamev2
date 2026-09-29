import "./require-isolation";
import { randomUUID } from "node:crypto";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DEFAULT_BOT_CONFIG, STARTING_BUILDINGS, buildingPoints, type BuildingType } from "@warband/shared";
import { prisma } from "../src/lib/prisma";
import { gameQueue } from "../src/lib/queues";
import { closeBotQueue, getBotQueue } from "../src/lib/bot-queue";
import { redisConnection } from "../src/lib/redis";
import { processBotDecision, startBotWorkers } from "../src/bots/worker";
import { claimDueBots, startBotScheduler } from "../src/bots/scheduler";
import { buildApp } from "../src/app";
import { signAccessToken } from "../src/lib/tokens";
import { jsonValue } from "../src/bots/config";
import { processBotOutbox } from "../src/services/outbox";

const percentile = (values: number[], fraction: number) => values.length ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * fraction) - 1)] : 0;
const bounded = (name: string, fallback: number, min: number, max: number) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${name} must be ${min}..${max}`);
  return value;
};

/** A seeded database fixture measures actual observation, planning and action transactions.
 * It is a one-sweep microbenchmark, not evidence of sustained production capacity. */
export async function runBotBenchmark() {
  const count = bounded("BOT_BENCH_COUNT", 500, 10, 2000);
  const villagesPerBot = bounded("BOT_BENCH_VILLAGES", 3, 1, 10);
  const development = bounded("BOT_BENCH_DEVELOPMENT", 1, 1, 10);
  const concurrency = bounded("BOT_BENCH_CONCURRENCY", 2, 1, 8);
  const schedulerMode = process.env.BOT_BENCH_SCHEDULER === "1";
  const stamp = randomUUID();
  const app = await buildApp({ logger: false });
  const lag = monitorEventLoopDelay({ resolution: 20 });
  const worldIds: string[] = [];
  try {
    const seedStart = performance.now();
    for (let i = 0; i < Math.ceil(count / 500); i++) {
      worldIds.push((await prisma.world.create({ data: { name: `bot-bench-${stamp}-${i}`, status: "CLOSED",
        size: 999, botSettings: { enabled: true, policy: { maxBots: 500 } } } })).id);
    }
    const config = structuredClone(DEFAULT_BOT_CONFIG);
    if (development !== 1) { config.mode = "custom"; config.mechanics.production = development; config.mechanics.construction = development; config.mechanics.recruitment = development; }
    config.engagement.alliances = false;
    const expectedObservedVillages = Math.min(villagesPerBot, config.activity.planningVillageLimit);
    let verifiedObservationCount = 0;
    const verifyObservation = (state: unknown) => {
      const roles = (state as { villageRoles?: Record<string, unknown> } | null)?.villageRoles;
      const observed = roles && typeof roles === "object" && !Array.isArray(roles) ? Object.keys(roles).length : 0;
      if (observed !== expectedObservedVillages) throw new Error(`Observation coverage: expected ${expectedObservedVillages} villages, got ${observed}`);
      verifiedObservationCount++;
    };
    const users = Array.from({ length: count + 1 }, (_, index) => ({ id: randomUUID(), email: `${stamp}-${index}@bench.invalid`, passwordHash: "!BENCH_NO_LOGIN",
      accountKind: index === count ? "HUMAN" : "COMPUTER", lastWorldId: worldIds[Math.floor(Math.min(index, count - 1) / 500)] }));
    await prisma.user.createMany({ data: users });
    const points = STARTING_BUILDINGS.reduce((sum, type) => sum + buildingPoints(type, 1), 0);
    const players = users.map((user, index) => ({ id: randomUUID(), userId: user.id, worldId: user.lastWorldId!, name: `Bench ${index}`,
      points: points * villagesPerBot, protectionUntil: new Date(Date.now() + 72 * 3600000) }));
    await prisma.player.createMany({ data: players });
    const villages = players.flatMap((player, index) => Array.from({ length: index === count ? 1 : villagesPerBot }, (_, villageIndex) => ({
      id: randomUUID(), playerId: player.id, worldId: player.worldId, name: `Settlement ${index}-${villageIndex}`,
      x: (index % 20) * 15 + villageIndex * 3, y: Math.floor((index % 500) / 20) * 15 + (index === count ? 500 : 0),
      wood: 500, clay: 500, iron: 400, points,
    })));
    await prisma.village.createMany({ data: villages });
    await prisma.building.createMany({ data: villages.flatMap(village => STARTING_BUILDINGS.map(type => ({ villageId: village.id, type: type as BuildingType, level: 1 }))) });
    let dueAt = new Date();
    await prisma.botController.createMany({ data: players.slice(0, count).map((player, index) => ({ id: randomUUID(), playerId: player.id,
      worldId: player.worldId, status: "ACTIVE", seed: `benchmark:${index}`, config: {}, effectiveConfig: jsonValue({ ...config, randomness: { ...config.randomness, seed: `benchmark:${index}` } }), nextDecisionAt: dueAt })) });
    await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
    const seedMs = performance.now() - seedStart;
    const human = players[count], token = signAccessToken(human.userId, "USER");
    const headers = { authorization: `Bearer ${token}` };
    const humanBaseline: number[] = [], humanConcurrent: number[] = [], decisions: number[] = [], dueLag: number[] = [], claimMs: number[] = [];
    let coldHumanMs = 0;
    for (let i = 0; i < 105; i++) {
      const start = performance.now(); const response = await app.inject({ url: "/me", headers });
      if (response.statusCode !== 200) throw new Error(`Human baseline failed: ${response.statusCode}`);
      const elapsed = performance.now() - start;
      if (i === 0) coldHumanMs = elapsed;
      if (i >= 5) humanBaseline.push(elapsed);
    }
    let stopProbe = false;
    const probe = async () => { while (!stopProbe) {
      const start = performance.now(); const response = await app.inject({ url: "/me", headers });
      if (response.statusCode !== 200) throw new Error(`Human concurrent probe failed: ${response.statusCode}`);
      humanConcurrent.push(performance.now() - start);
      await new Promise(resolve => setTimeout(resolve, 25));
    } };
    dueAt = new Date();
    await prisma.botController.updateMany({ where: { worldId: { in: worldIds } }, data: { nextDecisionAt: dueAt } });
    const cpuStart = process.cpuUsage(), started = performance.now();
    lag.enable();
    const probeTask = probe();
    let processed = 0;
    try {
      if (schedulerMode) {
        const completions = new Set<Promise<void>>(), errors: unknown[] = [];
        const worker = startBotWorkers({ concurrency });
        worker.on("failed", (_job, error) => errors.push(error));
        worker.on("error", error => errors.push(error));
        worker.on("completed", job => {
          // BullMQ's local active event omits jobs fetched by the completion-chain
          // optimization. Durable job timestamps cover every completed job.
          if (!Number.isFinite(job.processedOn) || !Number.isFinite(job.finishedOn)) {
            errors.push(new Error("Completed job is missing processing timestamps"));
            return;
          }
          decisions.push(job.finishedOn! - job.processedOn!);
          dueLag.push(job.processedOn! - dueAt.getTime());
          const pending = (async () => {
            const bot = await prisma.botController.findUniqueOrThrow({ where: { id: job.data.botId } });
            if (bot.lastError || !bot.lastDecisionAt || bot.leaseToken) throw new Error(`Decision incomplete: ${bot.lastError ?? "lease not cleared"}`);
            verifyObservation(bot.state);
            await prisma.botController.update({ where: { id: bot.id }, data: { status: "PAUSED" } });
            processed++;
            if (processed % 100 === 0) console.log(`scheduler benchmark: ${processed}/${count}`);
          })().catch(error => { errors.push(error); }).finally(() => { completions.delete(pending); });
          completions.add(pending);
        });
        const scheduler = startBotScheduler({ onError: error => errors.push(error) });
        try {
          while (processed < count) {
            if (errors.length) throw errors[0];
            if (performance.now() - started > count * 1000 + 30_000) throw new Error("Scheduler sweep timed out");
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        } finally { await scheduler.close(); await worker.close(); await Promise.all(completions); }
        while (await processBotOutbox(1000)) { /* Drain all ready fixture effects. */ }
      } else {
        for (const worldId of worldIds) {
          // Disable each processed fixture controller after its first decision: one sweep only.
          while (await prisma.botController.count({ where: { worldId, status: "ACTIVE" } })) {
            const claimStart = performance.now();
            const claims = await claimDueBots(worldId, 32);
            claimMs.push(performance.now() - claimStart);
            if (!claims.length) throw new Error("Due controllers were not claimable");
            for (let offset = 0; offset < claims.length; offset += concurrency) {
              await Promise.all(claims.slice(offset, offset + concurrency).map(async job => {
                const start = performance.now(); dueLag.push(Date.now() - dueAt.getTime());
                await processBotDecision(job); decisions.push(performance.now() - start); processed++;
                const bot = await prisma.botController.findUniqueOrThrow({ where: { id: job.botId } });
                if (bot.lastError || !bot.lastDecisionAt || bot.leaseToken) throw new Error(`Decision incomplete: ${bot.lastError ?? "lease not cleared"}`);
                verifyObservation(bot.state);
                await prisma.botController.update({ where: { id: job.botId }, data: { status: "PAUSED" } });
              }));
            }
            await processBotOutbox(1000);
            console.log(`bot benchmark: ${processed}/${count}`);
          }
        }
      }
    } finally { stopProbe = true; await probeTask; lag.disable(); }
    const durationMs = performance.now() - started, cpu = process.cpuUsage(cpuStart);
    const actions = await prisma.botAction.groupBy({ by: ["status"], _count: true, where: { bot: { worldId: { in: worldIds } } } });
    const processMemory = process.memoryUsage(), queues = await gameQueue.getJobCounts();
    let adminWorldConfig: unknown = null;
    if (process.env.BOT_BENCH_ADMIN === "1") {
      await prisma.user.update({ where: { id: human.userId }, data: { role: "ADMIN" } });
      const url = `/admin/worlds/${worldIds[0]}/bots`;
      const current = await app.inject({ url, headers });
      if (current.statusCode !== 200) throw new Error(`Admin settings read failed: ${current.statusCode}`);
      const { settings, revision } = current.json();
      const multiplier = development === 10 ? 9 : 2;
      settings.defaults = { mode: "custom", mechanics: { production: multiplier, construction: multiplier, recruitment: multiplier } };
      const payload = { settings, expectedRevision: revision };
      const adminTimings = [];
      for (const preview of [true, false]) {
        const start = performance.now();
        const response = await app.inject({ method: preview ? "POST" : "PATCH", url: url + (preview ? "/preview" : ""), headers, payload });
        const elapsedMs = performance.now() - start;
        const body = response.json();
        const changedControllers = await prisma.botController.count({ where: { worldId: worldIds[0], configVersion: { gt: 1 } } });
        adminTimings.push({ operation: preview ? "preview" : "apply", elapsedMs, statusCode: response.statusCode,
          affectedCount: body.affectedCount ?? null, changedControllers, error: response.statusCode === 200 ? null : body });
        console.log(`admin ${preview ? "preview" : "apply"}: ${response.statusCode}, ${elapsedMs.toFixed(1)} ms, changed=${changedControllers}`);
      }
      adminWorldConfig = { bots: Math.min(count, 500), villagesPerBot, operations: adminTimings };
    }
    const result = { scenario: "one-sweep-standard-assets", dispatch: schedulerMode ? "default-scheduler-bullmq" : "manual-claims-direct-worker",
      count, worldCount: worldIds.length, villagesPerBot, development, concurrency, seedMs, durationMs,
      observationCoverage: { expectedVillagesPerDecision: expectedObservedVillages, verifiedDecisions: verifiedObservationCount },
      decisionsPerSecond: count / (durationMs / 1000),
      decisionMs: { samples: decisions.length, p50: percentile(decisions, .5), p95: percentile(decisions, .95), p99: percentile(decisions, .99) },
      dueLagMs: { samples: dueLag.length, p50: percentile(dueLag, .5), p95: percentile(dueLag, .95), max: Math.max(...dueLag) },
      humanGetMeMs: { coldFirst: coldHumanMs, warmupExcluded: 5, baselineSamples: humanBaseline.length,
        baselineP95: percentile(humanBaseline, .95), concurrentP95: percentile(humanConcurrent, .95), samples: humanConcurrent.length },
      manualClaims: { batchLimit: 32, calls: claimMs.length, totalMs: claimMs.reduce((a, b) => a + b, 0), p95Ms: percentile(claimMs, .95) },
      eventLoopMs: { p95: lag.percentile(95) / 1e6, max: lag.max / 1e6 },
      processMemory, processCpuMs: { user: cpu.user / 1000, system: cpu.system / 1000 },
      actions, queues, botQueues: await getBotQueue().getJobCounts(), adminWorldConfig,
      measuredAt: new Date().toISOString(), platform: `${process.platform}/${process.arch}`, node: process.version,
      limitations: `Synthetic standard-asset multi-village fixture; single sweep in disposable local Docker; HTTP inject; ${schedulerMode ? "real default scheduler and BullMQ decision workers; timings use durable BullMQ job timestamps" : "manual 32-row claims and direct worker calls bypass scheduler/decision queue"} (default scheduler admits 8/world/second); no game completion workers, sustained capacity, external network, DB CPU or lock-wait claim. Admin timing, when enabled, occurs after sweep. Percentiles use nearest rank; 5 warmup HTTP requests excluded.` };
    console.log(JSON.stringify(result, null, 2));
    if (process.env.BOT_BENCH_OUTPUT) await writeFile(resolve(process.env.BOT_BENCH_OUTPUT), JSON.stringify(result, null, 2) + "\n");
  } finally { await app.close(); await gameQueue.close(); await closeBotQueue(); await redisConnection.quit(); await prisma.$disconnect(); }
}
