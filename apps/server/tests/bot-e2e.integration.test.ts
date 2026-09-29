import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { BOT_BEHAVIOR_TEMPLATES, botRandom } from "@warband/shared";
import { prisma } from "../src/lib/prisma";
import { gameQueue } from "../src/lib/queues";
import { closeBotQueue } from "../src/lib/bot-queue";
import { redisConnection } from "../src/lib/redis";
import { spawnBots } from "../src/bots/lifecycle";
import { processBotDecision } from "../src/bots/worker";
import { handleBuildComplete, handleTrainComplete, handleCommandArrive, handleTradeArrive, handleTradeReturn } from "../src/workers/handlers";

afterAll(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await gameQueue.close(); await closeBotQueue(); await redisConnection.quit(); await prisma.$disconnect(); });

it.each(["engine-conquest-01", "engine-conquest-02", "engine-conquest-03"])("develops, scouts, conquers and manages a captured village through the actual engine: %s", async seed => {
  const world = await prisma.world.create({ data: { name: `progression-${randomUUID()}`, speed: 10, status: "CLOSED", botSettings: { enabled: true } } });
  const admin = await prisma.user.create({ data: { email: `${randomUUID()}@progression.test`, passwordHash: "disabled", role: "ADMIN" } });
  await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
  const spawned = await spawnBots({ worldId: world.id, count: 1, seed, activate: true, assignment: { config: {
    mode: "custom", behavior: BOT_BEHAVIOR_TEMPLATES.conqueror,
    mechanics: { production: 10, construction: 10, recruitment: 10 },
    randomness: { intensity: 0, personalityVariation: 0, scheduleJitter: 0 },
    activity: { intervalSeconds: 60 }, engagement: { alliances: false },
  } } }, admin.id);
  const botId = spawned.botIds[0];
  const initial = await prisma.botController.findUniqueOrThrow({ where: { id: botId } });
  const capital = await prisma.village.findFirstOrThrow({ where: { playerId: initial.playerId } });
  expect({ wood: capital.wood, clay: capital.clay, iron: capital.iron }).toEqual({ wood: 500, clay: 500, iron: 400 });
  expect(await prisma.villageUnit.count({ where: { villageId: capital.id } })).toBe(0);
  let time = Date.now(), randomIndex = 0, captured: string | undefined, managed = false;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(Math, "random").mockImplementation(() => botRandom(seed, "test-engine-luck", randomIndex++));
  try {
    for (let sequence = 1; sequence <= 3500 && !managed; sequence++) {
      vi.setSystemTime(time);
      const [builds, trains, commands, trades] = await Promise.all([
        prisma.buildQueueItem.findMany({ where: { village: { worldId: world.id } }, orderBy: { completesAt: "asc" } }),
        prisma.trainQueueItem.findMany({ where: { village: { worldId: world.id } }, orderBy: { completesAt: "asc" } }),
        prisma.command.findMany({ where: { ownerPlayerId: initial.playerId, status: "MARCHING" }, orderBy: { arrivesAt: "asc" } }),
        prisma.tradeShipment.findMany({ where: { fromVillage: { worldId: world.id }, status: { in: ["MARCHING", "RETURNING"] } } }),
      ]);
      const due = [
        ...builds.map(item => ({ at: item.completesAt, run: () => handleBuildComplete(item.id) })),
        ...trains.map(item => ({ at: item.completesAt, run: () => handleTrainComplete(item.id) })),
        ...commands.map(item => ({ at: item.arrivesAt, run: () => handleCommandArrive(item.id) })),
        ...trades.map(item => ({ at: item.arrivesAt,
          run: () => item.status === "RETURNING" ? handleTradeReturn(item.id) : handleTradeArrive(item.id) })),
      ].sort((a, b) => +a.at - +b.at);
      for (const event of due.filter(item => +item.at <= time)) await event.run();
      const leaseToken = randomUUID();
      await prisma.botController.update({ where: { id: botId }, data: { leaseToken, leaseUntil: new Date(time + 120000), decisionSequence: sequence } });
      await processBotDecision({ botId, leaseToken, decisionSequence: sequence });
      const current = await prisma.botController.findUniqueOrThrow({ where: { id: botId } });
      expect(current.lastError, `decision ${sequence}`).toBeNull();
      const villages = await prisma.village.findMany({ where: { playerId: initial.playerId }, select: { id: true } });
      captured ??= villages.find(v => v.id !== capital.id)?.id;
      if (captured) {
        const receipt = await prisma.botAction.findFirst({ where: { botId, decisionSequence: sequence, status: "SUCCEEDED" } });
        const payload = receipt?.payload as Record<string, unknown> | undefined;
        managed = !!payload && (payload.villageId === captured || payload.originVillageId === captured ||
          (payload.targetVillageId === captured && ["SEND_RESOURCES", "COMMAND"].includes(String(payload.kind))));
      }
      if (sequence % 200 === 0) console.log("engine progression", sequence, new Date(time).toISOString(), (current.state as any).lastDecision);
      // Jump between real events and at most five minutes of passive production.
      const future = due.find(item => +item.at > time)?.at;
      time = Math.min(time + 300000, future ? +future : Infinity);
    }
    expect(captured, "a legal noble campaign must capture a second village").toBeDefined();
    expect(managed, "the captured village must receive a subsequent legal management action").toBe(true);
    const actions = await prisma.botAction.findMany({ where: { botId, status: "SUCCEEDED" }, select: { kind: true, payload: true } });
    expect(actions.some(a => a.kind === "MINT")).toBe(true);
    expect(actions.some(a => (a.payload as any).unitType === "NOBLE")).toBe(true);
    expect(actions.some(a => (a.payload as any).commandKind === "SCOUT")).toBe(true);
    expect(actions.filter(a => (a.payload as any).commandKind === "ATTACK" && (a.payload as any).units?.NOBLE).length).toBeGreaterThanOrEqual(3);
  } finally { vi.useRealTimers(); vi.restoreAllMocks(); }
}, 240000);
