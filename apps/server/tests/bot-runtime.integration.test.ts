import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_CONFIG } from "@warband/shared";
import { Prisma } from "@prisma/client";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { closeBotQueue, getBotQueue } from "../src/lib/bot-queue";
import { createVillage } from "../src/services/worldgen";
import * as actions from "../src/services/actions";
import { jsonValue } from "../src/bots/config";
import { claimDueBots, startBotScheduler, wakeBot } from "../src/bots/scheduler";
import { processBotDecision } from "../src/bots/worker";
import type { BotDecisionJob, BotIntent } from "../src/bots/types";

let worldId: string;
const worlds: string[] = [];
async function fixture() {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@runtime.test`, passwordHash: "disabled", accountKind: "COMPUTER" } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
  const x = await prisma.village.count({ where: { worldId } });
  const village = await gameTx(tx => createVillage(tx, { playerId: player.id, worldId, x, y: 1, name: "Runtime" }));
  const config = structuredClone(DEFAULT_BOT_CONFIG);
  config.randomness.scheduleJitter = 0;
  config.activity.intervalSeconds = 60;
  const bot = await prisma.botController.create({ data: { playerId: player.id, worldId, status: "ACTIVE", seed: "runtime",
    effectiveConfig: jsonValue(config), nextDecisionAt: new Date(0) } });
  return { bot, village };
}
async function savePlan(job: BotDecisionJob, intents: BotIntent[]) {
  await prisma.botController.update({ where: { id: job.botId }, data: { state: jsonValue({
    pendingDecision: { sequence: job.decisionSequence, configVersion: 1, intents, nextState: { replayed: true } },
  }) } });
}
async function wakeMarker(botId: string) {
  const [row] = await prisma.$queryRaw<{ wakeRequestedAt: Date | null }[]>(Prisma.sql`
    SELECT "wakeRequestedAt" FROM "BotController" WHERE id = ${botId}
  `);
  return row.wakeRequestedAt;
}
beforeEach(async () => {
  await prisma.world.updateMany({ where: { id: { in: worlds } }, data: { botSettings: { enabled: false } } });
  worldId = (await prisma.world.create({ data: { name: `runtime-${randomUUID()}`, botSettings: { enabled: true } } })).id;
  worlds.push(worldId);
  await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => { await gameQueue.close(); await closeBotQueue(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("durable bot runtime", () => {
  it("partitions concurrent claims and recovers the same sequence with a fresh lease", async () => {
    for (let i = 0; i < 6; i++) await fixture();
    const claims = (await Promise.all([claimDueBots(worldId, 3), claimDueBots(worldId, 3)])).flat();
    expect(claims).toHaveLength(6);
    expect(new Set(claims.map(job => job.botId)).size).toBe(6);
    expect(await claimDueBots(worldId, 10)).toEqual([]);
    const previous = claims[0];
    await prisma.botController.update({ where: { id: previous.botId }, data: { leaseUntil: new Date(0) } });
    const [resumed] = await claimDueBots(worldId, 1);
    expect(resumed.botId).toBe(previous.botId);
    expect(resumed.decisionSequence).toBe(previous.decisionSequence);
    expect(resumed.leaseToken).not.toBe(previous.leaseToken);
    await processBotDecision(previous);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: previous.botId } })).leaseToken).toBe(resumed.leaseToken);
  });

  it("resumes a saved plan after action commit before acknowledgement without spending twice", async () => {
    const f = await fixture();
    const [first] = await claimDueBots(worldId, 1);
    const intent: BotIntent = { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" };
    await savePlan(first, [intent]);
    await actions.executeBotAction({ ...first, actionIndex: 0, configVersion: 1, intent });
    const afterCommit = await prisma.village.findUniqueOrThrow({ where: { id: f.village.id } });
    // The process disappears with its pending plan and committed receipt intact.
    await prisma.botController.update({ where: { id: f.bot.id }, data: { leaseUntil: new Date(0) } });
    const [restarted] = await claimDueBots(worldId, 1);
    await processBotDecision(restarted);
    await processBotDecision(restarted); // Queue redelivery after final commit is harmless.
    expect(await prisma.buildQueueItem.count({ where: { villageId: f.village.id } })).toBe(1);
    expect(await prisma.botAction.count({ where: { botId: f.bot.id } })).toBe(1);
    const finalVillage = await prisma.village.findUniqueOrThrow({ where: { id: f.village.id } });
    expect([finalVillage.wood, finalVillage.clay, finalVillage.iron]).toEqual([afterCommit.wood, afterCommit.clay, afterCommit.iron]);
    const final = await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } });
    expect(final.state).toEqual({ replayed: true });
    expect(final.leaseToken).toBeNull();
    expect(final.lastDecisionAt).not.toBeNull();
    expect(final.nextDecisionAt.getTime()).toBeGreaterThan(Date.now() + 50_000);
  });

  it("coalesces a wake during execution and consumes it once at decision commit", async () => {
    const f = await fixture();
    const [job] = await claimDueBots(worldId, 1);
    await savePlan(job, [{ kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" }]);
    const execute = actions.executeBotAction;
    let release!: () => void;
    let committed!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { committed = resolve; });
    vi.spyOn(actions, "executeBotAction").mockImplementationOnce(async input => {
      const result = await execute(input);
      committed();
      await hold;
      return result;
    });
    const running = processBotDecision(job);
    try {
      await ready;
      await wakeBot(f.bot.id, 2);
      const firstWake = await wakeMarker(f.bot.id);
      await wakeBot(f.bot.id, 60);
      expect(await wakeMarker(f.bot.id)).toEqual(firstWake);
      expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).leaseToken).toBe(job.leaseToken);
    } finally { release(); }
    await running;
    const final = await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } });
    expect(final.nextDecisionAt.getTime()).toBeLessThan(Date.now() + 5000);
    expect(await wakeMarker(f.bot.id)).toBeNull();
    // Once consumed, the next ordinary decision returns to the normal idle cadence.
    await prisma.botController.update({ where: { id: f.bot.id }, data: { nextDecisionAt: new Date(0) } });
    const [next] = await claimDueBots(worldId, 1);
    await savePlan(next, []);
    await processBotDecision(next);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).nextDecisionAt.getTime()).toBeGreaterThan(Date.now() + 100_000);
  });

  it("retains an event wake across lease expiry and receipt replay", async () => {
    const f = await fixture();
    const [job] = await claimDueBots(worldId, 1);
    await savePlan(job, []);
    await wakeBot(f.bot.id, 2);
    await prisma.botController.update({ where: { id: f.bot.id }, data: { leaseUntil: new Date(0) } });
    const [resumed] = await claimDueBots(worldId, 1);
    await processBotDecision(resumed);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).nextDecisionAt.getTime()).toBeLessThan(Date.now() + 5000);
    expect(await wakeMarker(f.bot.id)).toBeNull();
  });

  it("enforces global, world and controller gates during claims", async () => {
    const f = await fixture();
    await prisma.botGlobalSettings.update({ where: { id: "global" }, data: { enabled: false } });
    expect(await claimDueBots(worldId, 1)).toEqual([]);
    await prisma.botGlobalSettings.update({ where: { id: "global" }, data: { enabled: true } });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: {} } });
    expect(await claimDueBots(worldId, 1)).toEqual([]);
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { enabled: true }, status: "ARCHIVED" } });
    expect(await claimDueBots(worldId, 1)).toEqual([]);
    await prisma.world.update({ where: { id: worldId }, data: { status: "OPEN", botSettings: { enabled: true, policy: { enabled: false } } } });
    expect(await claimDueBots(worldId, 1)).toEqual([]);
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { enabled: true } } });
    await prisma.world.update({ where: { id: worldId }, data: { status: "OPEN" } });
    await prisma.botController.update({ where: { id: f.bot.id }, data: { status: "PAUSED" } });
    await wakeBot(f.bot.id);
    expect(await claimDueBots(worldId, 1)).toEqual([]);
    expect(await wakeMarker(f.bot.id)).toBeNull();
  });

  it("defers a claimed decision when execution is disabled without dropping its plan", async () => {
    const f = await fixture();
    const [job] = await claimDueBots(worldId, 1);
    await savePlan(job, [{ kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" }]);
    await prisma.botGlobalSettings.update({ where: { id: "global" }, data: { enabled: false } });
    await processBotDecision(job);
    const final = await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } });
    expect(final.leaseToken).toBe(job.leaseToken);
    expect(final.leaseUntil).toBeNull();
    expect(final.state).toHaveProperty("pendingDecision");
    expect(await prisma.botAction.count({ where: { botId: f.bot.id } })).toBe(0);
  });

  it("bounds real Redis backlog before claiming another database lease", async () => {
    const f = await fixture();
    const queue = getBotQueue();
    await queue.addBulk(Array.from({ length: 256 }, (_, index) => ({ name: "bot.decide",
      data: { botId: `backlog-${index}`, leaseToken: randomUUID(), decisionSequence: 1 } })));
    const counts = vi.spyOn(queue, "getJobCounts");
    const errors: unknown[] = [];
    const scheduler = startBotScheduler({ pollMs: 60_000, onError: error => errors.push(error) });
    await vi.waitFor(() => expect(counts).toHaveBeenCalled());
    await scheduler.close();
    expect(errors).toEqual([]);
    expect((await prisma.botController.findUniqueOrThrow({ where: { id: f.bot.id } })).leaseToken).toBeNull();
    await queue.drain();
  });

  it("rotates capped sweeps across worlds even while the first world remains busy", async () => {
    const ids = [worldId];
    for (let i = 0; i < 2; i++) {
      const world = await prisma.world.create({ data: { name: `fairness-${randomUUID()}`, botSettings: { enabled: true } } });
      ids.push(world.id);
      worlds.push(world.id);
    }
    for (const id of ids) {
      worldId = id;
      await fixture();
      await fixture();
    }
    // Other integration files share this disposable database and may leave their
    // worlds enabled. Scope only the discovery query to this fairness fixture;
    // retain the real cursor/filter/order/limit and real SQL lease claims.
    const findWorlds = prisma.world.findMany.bind(prisma.world);
    vi.spyOn(prisma.world, "findMany").mockImplementation(args => findWorlds({
      ...args, where: { AND: [args?.where ?? {}, { id: { in: ids } }] },
    }));
    const queue = getBotQueue();
    const errors: unknown[] = [];
    const scheduler = startBotScheduler({ pollMs: 60_000, maxClaimsPerSweep: 1, onError: error => errors.push(error) });
    try {
      for (let count = 1; count <= 3; count++) {
        await vi.waitFor(async () => expect(await queue.getWaitingCount()).toBe(count));
        // A completed enqueue is the end of the sweep; allow its finally to settle.
        await new Promise(resolve => setImmediate(resolve));
        if (count < 3) scheduler.tick();
      }
    } finally { await scheduler.close(); }
    expect(errors).toEqual([]);
    const claimed = await prisma.botController.findMany({ where: { worldId: { in: ids }, leaseToken: { not: null } } });
    expect(new Set(claimed.map(bot => bot.worldId)).size).toBe(3);
    await queue.drain();
  });
});
