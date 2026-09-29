import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_BOT_CONFIG } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { createVillage } from "../src/services/worldgen";
import { executeBotAction, type ExecuteBotActionInput } from "../src/services/actions";
import { processBotOutbox } from "../src/services/outbox";
import type { BotIntent } from "../src/bots/types";
import { jsonValue } from "../src/bots/config";

let worldId: string;
async function fixture(kind = "COMPUTER") {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@actions.test`, passwordHash: "disabled", accountKind: kind } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
  const x = await prisma.village.count({ where: { worldId } });
  const village = await gameTx(tx => createVillage(tx, { playerId: player.id, worldId, x, y: 1, name: "Actions" }));
  const bot = await prisma.botController.create({ data: { playerId: player.id, worldId, status: "ACTIVE", seed: "action-tests",
    effectiveConfig: jsonValue(DEFAULT_BOT_CONFIG), leaseToken: randomUUID(), leaseUntil: new Date(Date.now() + 600_000), decisionSequence: 1 } });
  return { user, player, village, bot };
}
async function plan(f: Awaited<ReturnType<typeof fixture>>, intent: BotIntent, sequence = 1): Promise<ExecuteBotActionInput> {
  await prisma.botController.update({ where: { id: f.bot.id }, data: { decisionSequence: sequence,
    state: jsonValue({ pendingDecision: { sequence, configVersion: 1, intents: [intent], nextState: {} } }) } });
  return { botId: f.bot.id, leaseToken: f.bot.leaseToken!, decisionSequence: sequence, actionIndex: 0, configVersion: 1, intent };
}
beforeEach(async () => {
  const world = await prisma.world.create({ data: { name: `actions-${randomUUID()}`, botSettings: { enabled: true } } });
  worldId = world.id;
  await prisma.botGlobalSettings.upsert({ where: { id: "global" }, create: { enabled: true }, update: { enabled: true } });
});
afterAll(async () => { await gameQueue.close(); await redisConnection.quit(); await prisma.$disconnect(); });

describe("authoritative bot action transactions", () => {
  it("replays one receipt across concurrent deliveries and drains its durable job after a simulated crash", async () => {
    const f = await fixture();
    const input = await plan(f, { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" });
    const results = await Promise.all([executeBotAction(input), executeBotAction(input)]);
    expect(results[0]).toEqual(results[1]);
    expect(await prisma.buildQueueItem.count({ where: { villageId: f.village.id } })).toBe(1);
    expect(await prisma.botAction.count({ where: { botId: f.bot.id } })).toBe(1);
    expect((await prisma.player.findUniqueOrThrow({ where: { id: f.player.id } })).tutorialStep).toBe(1);
    const item = await prisma.buildQueueItem.findFirstOrThrow({ where: { villageId: f.village.id } });
    expect(await gameQueue.getJob(item.jobId)).toBeUndefined();
    const rows = await prisma.botOutbox.findMany({ where: { payload: { path: ["entityId"], equals: item.id } } });
    expect(rows).toHaveLength(1);
    await processBotOutbox(10, rows.map(row => row.id));
    expect(await gameQueue.getJob(item.jobId)).toBeDefined();
    await processBotOutbox(10, rows.map(row => row.id));
    expect((await prisma.botOutbox.findUniqueOrThrow({ where: { id: rows[0].id } })).attempts).toBe(1);
  });

  it("rejects a human identity even when it owns a controller and a valid lease", async () => {
    const f = await fixture("HUMAN");
    const input = await plan(f, { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" });
    await expect(executeBotAction(input)).rejects.toMatchObject({ code: "BOT_FENCE" });
    expect(await prisma.buildQueueItem.count({ where: { villageId: f.village.id } })).toBe(0);
  });

  it("rejects expired leases, forged indices and mismatched planned intents", async () => {
    const f = await fixture();
    const input = await plan(f, { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" });
    await expect(executeBotAction({ ...input, actionIndex: 1 })).rejects.toMatchObject({ code: "BOT_PLAN_MISMATCH" });
    await expect(executeBotAction({ ...input, configVersion: 2 })).rejects.toMatchObject({ code: "BOT_FENCE" });
    await expect(executeBotAction({ ...input, intent: { ...input.intent, kind: "MINT", villageId: f.village.id } })).rejects.toMatchObject({ code: "BOT_PLAN_MISMATCH" });
    await prisma.botController.update({ where: { id: f.bot.id }, data: { leaseUntil: new Date(0) } });
    await expect(executeBotAction(input)).rejects.toMatchObject({ code: "BOT_FENCE" });
  });

  it("fails closed when a world switch is missing or global execution is disabled", async () => {
    const f = await fixture();
    const input = await plan(f, { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: {} } });
    await expect(executeBotAction(input)).rejects.toMatchObject({ code: "BOT_DISABLED" });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { enabled: true } } });
    await prisma.botGlobalSettings.update({ where: { id: "global" }, data: { enabled: false } });
    await expect(executeBotAction(input)).rejects.toMatchObject({ code: "BOT_DISABLED" });
    expect(await prisma.botAction.count({ where: { botId: f.bot.id } })).toBe(0);
  });

  it("revalidates persisted mechanics against world policy before executing a saved plan", async () => {
    const f = await fixture();
    const input = await plan(f, { kind: "BUILD", villageId: f.village.id, buildingType: "TIMBER" });
    await prisma.botController.update({ where: { id: f.bot.id }, data: {
      effectiveConfig: jsonValue({ ...DEFAULT_BOT_CONFIG, mode: "custom", mechanics: { ...DEFAULT_BOT_CONFIG.mechanics, production: 2 } }),
    } });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: {
      enabled: true, policy: { allowedCustomMechanics: [] },
    } } });
    await expect(executeBotAction(input)).rejects.toMatchObject({ code: "BOT_POLICY" });
    expect(await prisma.buildQueueItem.count({ where: { villageId: f.village.id } })).toBe(0);
  });

  it("rolls back an offer claim made before an ownership rejection and stores the rejection", async () => {
    const f = await fixture();
    const other = await fixture();
    const offer = await prisma.tradeOffer.create({ data: { worldId, villageId: f.village.id, offerWood: 100, askClay: 100 } });
    const input = await plan(f, { kind: "ACCEPT_OFFER", villageId: other.village.id, offerId: offer.id });
    expect(await executeBotAction(input)).toMatchObject({ code: "FORBIDDEN" });
    expect((await prisma.tradeOffer.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe("OPEN");
    expect((await prisma.botAction.findFirstOrThrow({ where: { botId: f.bot.id } })).status).toBe("REJECTED");
    expect(await executeBotAction(input)).toMatchObject({ code: "FORBIDDEN" });
  });

  it("validates service inputs before allocating units or resources", async () => {
    const f = await fixture();
    const input = await plan(f, { kind: "TRAIN", villageId: f.village.id, unitType: "SPEAR", count: -5 });
    expect(await executeBotAction(input)).toMatchObject({ code: "VALIDATION" });
    expect(await prisma.trainQueueItem.count({ where: { villageId: f.village.id } })).toBe(0);
    expect((await prisma.village.findUniqueOrThrow({ where: { id: f.village.id } })).wood).toBe(f.village.wood);
  });

  it("enforces disabled alliance participation on aid while retaining internal logistics", async () => {
    const f = await fixture(), ally = await fixture();
    const alliance = await prisma.alliance.create({ data: { worldId, tag: "AID", name: "Aid test" } });
    await prisma.player.updateMany({ where: { id: { in: [f.player.id, ally.player.id] } }, data: { allianceId: alliance.id } });
    await prisma.botController.update({ where: { id: f.bot.id }, data: {
      effectiveConfig: jsonValue({ ...DEFAULT_BOT_CONFIG, engagement: { ...DEFAULT_BOT_CONFIG.engagement, alliances: false } }),
    } });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: { enabled: true, policy: { allowAlliances: false } } } });
    const support: BotIntent = { kind: "COMMAND", commandKind: "SUPPORT", originVillageId: f.village.id,
      targetVillageId: ally.village.id, units: { SPEAR: 1 } };
    const resources: BotIntent = { kind: "SEND_RESOURCES", originVillageId: f.village.id,
      targetVillageId: ally.village.id, wood: 1, clay: 0, iron: 0 };
    expect(await executeBotAction(await plan(f, support))).toMatchObject({ code: "BOT_ENGAGEMENT" });
    expect(await executeBotAction(await plan(f, resources, 2))).toMatchObject({ code: "BOT_ENGAGEMENT" });
    const colony = await gameTx(tx => createVillage(tx, { playerId: f.player.id, worldId, x: 99, y: 99, name: "Colony" }));
    expect(await executeBotAction(await plan(f, { ...support, targetVillageId: colony.id }, 3))).toMatchObject({ code: "INSUFFICIENT_UNITS" });
    expect(await prisma.command.count({ where: { ownerPlayerId: f.player.id } })).toBe(0);
    expect(await prisma.tradeShipment.count({ where: { fromVillageId: f.village.id } })).toBe(0);
  });

  it("enforces human opt-in, ally protection, changed ownership and a bounded harassment budget", async () => {
    const f = await fixture();
    const human = await fixture("HUMAN");
    const config = { ...DEFAULT_BOT_CONFIG, engagement: { ...DEFAULT_BOT_CONFIG.engagement,
      targetClasses: ["neutral", "bot", "human"], humanGraceHours: 0 } };
    await prisma.botController.update({ where: { id: f.bot.id }, data: { effectiveConfig: jsonValue(config) } });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: {
      enabled: true, policy: { allowedTargetClasses: ["neutral", "bot", "human"], humanGraceHours: 0 },
    } } });
    const intent: BotIntent = { kind: "COMMAND", originVillageId: f.village.id, targetVillageId: human.village.id,
      commandKind: "ATTACK", units: { SPEAR: 1 } };
    expect(await executeBotAction(await plan(f, intent))).toMatchObject({ code: "BOT_ENGAGEMENT" });
    const changed = { ...intent, targetPlayerId: null };
    expect(await executeBotAction(await plan(f, changed, 2))).toMatchObject({ code: "BOT_TARGET_CHANGED" });
    await prisma.player.update({ where: { id: human.player.id }, data: { protectionUntil: new Date(Date.now() + 60_000) } });
    expect(await executeBotAction(await plan(f, intent, 3))).toMatchObject({ code: "PROTECTED" });
    await prisma.player.update({ where: { id: human.player.id }, data: { points: 500 } });
    // Reaching the protection points cap ends protection even before its time expires.
    expect(await executeBotAction(await plan(f, intent, 30))).toMatchObject({ code: "BOT_ENGAGEMENT" });
    const alliance = await prisma.alliance.create({ data: { worldId, tag: "ALLY", name: "Allied empires" } });
    await prisma.player.updateMany({ where: { id: { in: [f.player.id, human.player.id] } }, data: { allianceId: alliance.id } });
    expect(await executeBotAction(await plan(f, intent, 4))).toMatchObject({ code: "BAD_TARGET" });
    const neutral = await gameTx(tx => createVillage(tx, { playerId: null, worldId, x: 99, y: 99, name: "Neutral" }));
    for (let i = 0; i < 3; i++) await prisma.command.create({ data: { kind: "ATTACK", ownerPlayerId: f.player.id,
      originVillageId: f.village.id, targetVillageId: neutral.id, status: "RESOLVED", arrivesAt: new Date(), jobId: randomUUID() } });
    // Neutral conquest needs repeated noble waves; the human harassment budget must not block it.
    expect(await executeBotAction(await plan(f, { ...intent, targetVillageId: neutral.id }, 5))).toMatchObject({ code: "INSUFFICIENT_UNITS" });
    await prisma.player.update({ where: { id: human.player.id }, data: { allianceId: null, protectionUntil: new Date(0) } });
    await prisma.world.update({ where: { id: worldId }, data: { botSettings: {
      enabled: true, policy: { allowedTargetClasses: ["neutral", "bot", "human"], humanGraceHours: 0 },
      humanOptInPlayerIds: [human.player.id], humanAttackLimitPerDay: 3,
    } } });
    for (let i = 0; i < 3; i++) await prisma.command.create({ data: { kind: "ATTACK", ownerPlayerId: f.player.id,
      originVillageId: f.village.id, targetVillageId: human.village.id, status: "RESOLVED", arrivesAt: new Date(), jobId: randomUUID() } });
    expect(await executeBotAction(await plan(f, intent, 6))).toMatchObject({ code: "BOT_HARASSMENT_LIMIT" });
  });
});
