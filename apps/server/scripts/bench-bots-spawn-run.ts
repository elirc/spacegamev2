import "./require-isolation";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { BOT_BEHAVIOR_TEMPLATES, STARTING_BUILDINGS, BASELINE_BOT_MECHANICS, type BotConfig } from "@warband/shared";
import { prisma } from "../src/lib/prisma";
import { gameQueue } from "../src/lib/queues";
import { closeBotQueue } from "../src/lib/bot-queue";
import { redisConnection } from "../src/lib/redis";
import { buildApp } from "../src/app";
import { signAccessToken } from "../src/lib/tokens";

/** The real admin API creates every measured bot and its ordinary starting assets. */
export async function runBotSpawnBenchmark() {
  const count = Number(process.env.BOT_BENCH_SPAWN_COUNT ?? 50);
  if (!Number.isSafeInteger(count) || count < 1 || count > 500) throw new Error("BOT_BENCH_SPAWN_COUNT must be 1..500");
  const app = await buildApp({ logger: false });
  try {
    const world = await prisma.world.create({ data: { name: `spawn-bench-${randomUUID()}`, status: "CLOSED", size: 999,
      botSettings: { enabled: false, policy: { maxBots: 500 } } } });
    const admin = await prisma.user.create({ data: { email: `${randomUUID()}@bench.invalid`, passwordHash: "!BENCH_NO_LOGIN",
      accountKind: "HUMAN", role: "ADMIN", lastWorldId: world.id } });
    await prisma.player.create({ data: { userId: admin.id, worldId: world.id, name: "Spawn benchmark admin", protectionUntil: new Date() } });
    const headers = { authorization: `Bearer ${signAccessToken(admin.id, "ADMIN")}` };
    const warm = await app.inject({ url: "/admin/session", headers });
    if (warm.statusCode !== 200) throw new Error(`Admin authentication failed: ${warm.statusCode}`);
    const payload = { worldId: world.id, count, namePrefix: "BenchMix", seed: "42", activate: false,
      mix: Object.values(BOT_BEHAVIOR_TEMPLATES).map(behavior => ({ weight: 1, assignment: { config: { behavior } } })) };
    const previewStart = performance.now();
    const preview = await app.inject({ method: "POST", url: "/admin/bots/preview", headers, payload });
    const previewMs = performance.now() - previewStart;
    const previewControllers = await prisma.botController.count({ where: { worldId: world.id } });
    if (preview.statusCode !== 200 || previewControllers !== 0) throw new Error(`Spawn preview failed: ${preview.statusCode} ${preview.body}`);
    const spawnStart = performance.now();
    const spawn = await app.inject({ method: "POST", url: "/admin/bots/spawn", headers, payload });
    const spawnMs = performance.now() - spawnStart;
    const bots = await prisma.botController.findMany({ where: { worldId: world.id }, include: { player: { include: {
      user: { select: { accountKind: true } }, villages: { include: { buildings: true, units: true } },
    } } } });
    const distribution: Record<string, number> = {};
    let ordinaryAssets = 0, paused = 0, computerIdentities = 0;
    for (const bot of bots) {
      const config = bot.effectiveConfig as unknown as BotConfig;
      distribution[config.behavior.archetype] = (distribution[config.behavior.archetype] ?? 0) + 1;
      if (bot.status === "PAUSED") paused++;
      if (bot.player.user.accountKind === "COMPUTER") computerIdentities++;
      const village = bot.player.villages[0];
      const baseline = Object.entries(BASELINE_BOT_MECHANICS).every(([key, value]) => config.mechanics[key as keyof typeof BASELINE_BOT_MECHANICS] === value);
      if (config.mode === "human-equivalent" && baseline && bot.player.villages.length === 1 && village &&
        village.wood === 500 && village.clay === 500 && village.iron === 400 && village.units.length === 0 &&
        village.buildings.length === STARTING_BUILDINGS.length && STARTING_BUILDINGS.every(type => village.buildings.some(b => b.type === type && b.level === 1))) ordinaryAssets++;
    }
    const spawnAudits = await prisma.adminAuditLog.count({ where: { adminId: admin.id, action: "bot.spawn" } });
    const returnedIds: unknown = spawn.json().botIds;
    const returnedCount = Array.isArray(returnedIds) ? new Set(returnedIds).size : 0;
    const result = { scenario: "actual-admin-mixed-archetype-spawn", requestedCount: count, seed: "42", worldLimit: 500,
      activate: false, archetypeWeights: Object.fromEntries(Object.keys(BOT_BEHAVIOR_TEMPLATES).map(key => [key, 1])),
      preview: { statusCode: preview.statusCode, elapsedMs: previewMs, controllersCreated: previewControllers,
        count: preview.json().count, profiles: preview.json().profiles.length },
      spawn: { statusCode: spawn.statusCode, elapsedMs: spawnMs, returnedUniqueBotIds: returnedCount, createdControllers: bots.length,
        paused, computerIdentities, ordinaryAssets, spawnAudits, distribution,
        barbarianVillagesCreated: await prisma.village.count({ where: { worldId: world.id, playerId: null } }),
        error: spawn.statusCode === 201 ? null : spawn.json() },
      measuredAt: new Date().toISOString(), platform: `${process.platform}/${process.arch}`, node: process.version,
      limitations: "One trusted-admin HTTP-injected preview/spawn batch in a fresh disposable world. Includes actual per-empire transactions, ordinary village/barbarian creation and audit records. No scheduler or human probe; no mixed-archetype decision-throughput or sustained population-growth claim. Batch creation uses separate per-empire transactions, not one atomic batch." };
    console.log(JSON.stringify(result, null, 2));
    if (process.env.BOT_BENCH_OUTPUT) await writeFile(resolve(process.env.BOT_BENCH_OUTPUT), JSON.stringify(result, null, 2) + "\n");
    if (spawn.statusCode !== 201 || [bots.length, returnedCount, paused, computerIdentities, ordinaryAssets, spawnAudits].some(value => value !== count)) {
      throw new Error("Actual admin spawn did not create the complete ordinary paused population; see recorded result");
    }
  } finally { await app.close(); await gameQueue.close(); await closeBotQueue(); await redisConnection.quit(); await prisma.$disconnect(); }
}
