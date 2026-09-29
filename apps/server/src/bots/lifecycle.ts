import { createHash, randomUUID } from "node:crypto";
import { BASELINE_BOT_MECHANICS, botConfigPatchSchema, botConfigSchema, botConfigRevision, botRandom, sampleBotPersonality, type EffectiveBotConfig } from "@warband/shared";
import { z } from "zod";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { GameError, settleResources } from "../services/economy";
import { spawnPlayerVillage } from "../services/worldgen";
import { recomputePoints } from "../services/construction";
import { assignmentFromBot, jsonValue, parseWorldBotSettings, resolveStoredBotConfig, type BotAssignment } from "./config";

const assignmentSchema = z.object({
  behaviorProfileId: z.string().uuid().nullable().optional(), ruleProfileId: z.string().uuid().nullable().optional(),
  cohortId: z.string().uuid().nullable().optional(), config: botConfigPatchSchema.default({}),
}).strict();
export const spawnBotsSchema = z.object({
  worldId: z.string().uuid(), count: z.number().int().min(1).max(500), namePrefix: z.string().min(2).max(12).regex(/^[a-zA-Z0-9_ ]+$/).default("Empire"),
  seed: z.string().min(1).max(100), activate: z.boolean().default(false),
  assignment: assignmentSchema.default({}),
  mix: z.array(z.object({ weight: z.number().finite().positive().max(100), assignment: assignmentSchema }).strict()).min(1).max(20).optional(),
}).strict();
export type SpawnBotsInput = z.input<typeof spawnBotsSchema>;

export async function auditBot(tx: Tx, adminId: string, action: string, details: unknown) {
  return tx.adminAuditLog.create({ data: { adminId, action, details: jsonValue(details) } });
}

/** Stable per-empire traits are reapplied from the immutable seed, never rerolled. */
export function sampleEffectiveConfig(resolved: EffectiveBotConfig, seed: string): EffectiveBotConfig {
  const config = botConfigSchema.parse({ ...resolved.config,
    behavior: sampleBotPersonality(resolved.config.behavior, seed, resolved.config.randomness.personalityVariation),
    randomness: { ...resolved.config.randomness, seed } });
  return { ...resolved, config, revision: botConfigRevision(config) };
}

export async function previewSpawn(input: SpawnBotsInput) {
  const body = spawnBotsSchema.parse(input);
  const world = await prisma.world.findUniqueOrThrow({ where: { id: body.worldId } });
  const settings = parseWorldBotSettings(world.botSettings);
  const current = await prisma.botController.count({ where: { worldId: body.worldId, status: { notIn: ["RETIRED", "REMOVED"] } } });
  if (world.status === "ARCHIVED") throw new GameError("WORLD_CLOSED", "Archived worlds cannot spawn bots");
  if (current + body.count > settings.policy.maxBots) throw new GameError("BOT_LIMIT", "World bot population limit would be exceeded");
  const choices = body.mix ?? [{ weight: 1, assignment: body.assignment }];
  const profiles = await Promise.all(choices.map(async item => ({ weight: item.weight,
    effective: await resolveStoredBotConfig(prisma, body.worldId, item.assignment) })));
  return { count: body.count, current, limit: settings.policy.maxBots, profiles,
    starts: { wood: 500, clay: 500, iron: 400, standardBuildings: true, protectionHours: 72 },
    active: body.activate, staggerSeconds: Math.min(body.count * 3, 900) };
}

/** Bounded transactions per empire; idempotent seeds/names are recorded in the audit. */
export async function spawnBots(input: SpawnBotsInput, adminId: string) {
  const body = spawnBotsSchema.parse(input);
  await previewSpawn(body);
  const batchId = randomUUID();
  const choices = body.mix ?? [{ weight: 1, assignment: body.assignment }];
  const weightTotal = choices.reduce((sum, choice) => sum + choice.weight, 0);
  const created: string[] = [];
  for (let index = 0; index < body.count; index++) {
    let roll = botRandom(body.seed, "population", index) * weightTotal;
    const choice = choices.find(item => (roll -= item.weight) < 0) ?? choices[choices.length - 1];
    for (let attempt = 0; ; attempt++) {
      try {
        const id = await gameTx(async tx => {
          await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${body.worldId} FOR UPDATE`;
          const world = await tx.world.findUniqueOrThrow({ where: { id: body.worldId } });
          const settings = parseWorldBotSettings(world.botSettings);
          const count = await tx.botController.count({ where: { worldId: world.id, status: { notIn: ["RETIRED", "REMOVED"] } } });
          if (world.status === "ARCHIVED" || count >= settings.policy.maxBots) throw new GameError("BOT_LIMIT", "World no longer accepts bots");
          const seed = `${body.seed}:${index}`;
          const resolved = await resolveStoredBotConfig(tx, body.worldId, choice.assignment);
          const effective = botConfigSchema.parse({ ...resolved.config,
            behavior: sampleBotPersonality(resolved.config.behavior, seed, resolved.config.randomness.personalityVariation),
            randomness: { ...resolved.config.randomness, seed } });
          const user = await tx.user.create({ data: { email: `computer-${randomUUID()}@bots.invalid`, passwordHash: "!COMPUTER_NO_LOGIN", accountKind: "COMPUTER", lastWorldId: world.id } });
          const name = `${body.namePrefix} ${batchId.slice(0, 4)}${index + 1}`.slice(0, 20);
          const player = await tx.player.create({ data: { userId: user.id, worldId: world.id, name, protectionUntil: new Date(),
            shareIncomingAttacks: effective.engagement.alliances && effective.behavior.cooperation > 0.2 } });
          let draw = 0;
          const village = await spawnPlayerVillage(tx, { worldId: world.id, playerId: player.id, playerName: name,
            random: () => botRandom(seed, `spawn:${attempt}`, draw++) });
          await recomputePoints(village.id, tx);
          const bot = await tx.botController.create({ data: {
            playerId: player.id, worldId: world.id, seed, status: body.activate ? "ACTIVE" : "PAUSED",
            behaviorProfileId: choice.assignment.behaviorProfileId, ruleProfileId: choice.assignment.ruleProfileId,
            cohortId: choice.assignment.cohortId, config: jsonValue(choice.assignment.config), effectiveConfig: jsonValue(effective),
            nextDecisionAt: new Date(Date.now() + index * 3000 + botRandom(seed, "first-decision", 0) * 30000),
            state: { stage: "developing", personality: jsonValue(effective.behavior), colonyRoles: { [village.id]: "capital" }, goals: [] },
          } });
          await auditBot(tx, adminId, "bot.spawn", { batchId, index, botId: bot.id, playerId: player.id, seed, effective });
          return bot.id;
        });
        created.push(id);
        break;
      } catch (error) {
        if (attempt < 3 && (error as { code?: string }).code === "P2002") continue;
        if (created.length) await gameTx(tx => auditBot(tx, adminId, "bot.spawn.partial", { batchId, created, message: String(error) }));
        throw error;
      }
    }
  }
  return { batchId, botIds: created };
}

export async function reconfigureBot(botId: string, assignment: BotAssignment, expectedVersion: number, adminId: string) {
  return gameTx(tx => reconfigureBotInTx(tx, botId, assignment, expectedVersion, adminId));
}

async function lockControlledBot(tx: Tx, botId: string) {
  const located = await tx.botController.findUniqueOrThrow({ where: { id: botId }, select: { worldId: true } });
  // All lifecycle callers, including non-HTTP callers, serialize with population and policy edits.
  await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${located.worldId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "BotController" WHERE id = ${botId} FOR UPDATE`;
  const bot = await tx.botController.findUniqueOrThrow({ where: { id: botId }, include: { player: { include: { user: { select: { accountKind: true } } } } } });
  if (bot.player.user.accountKind !== "COMPUTER" || bot.player.worldId !== bot.worldId)
    throw new GameError("FORBIDDEN", "Only computer players in the controller world may be controlled");
  const { player: _player, ...record } = bot;
  return record;
}

export async function reconfigureBotInTx(tx: Tx, botId: string, assignment: BotAssignment, expectedVersion: number, adminId: string) {
    const bot = await lockControlledBot(tx, botId);
    if (bot.status === "REMOVED") throw new GameError("BOT_REMOVED", "Removed automation cannot be reconfigured");
    if (bot.configVersion !== expectedVersion) throw new GameError("CONFIG_CONFLICT", "Configuration changed; refresh the preview");
    const next = { ...assignmentFromBot(bot), ...assignment };
    const resolved = await resolveStoredBotConfig(tx, bot.worldId, next);
    const sampled = sampleEffectiveConfig(resolved, bot.seed);
    const effective = bot.status === "RETIRED" ? retirementConfig(sampled.config) : sampled.config;
    // Materialize all owned balances while the OLD effective rules still apply.
    const villages = await tx.village.findMany({ where: { playerId: bot.playerId }, orderBy: { id: "asc" }, select: { id: true } });
    for (const village of villages) await settleResources(village.id, tx);
    const state: Record<string, unknown> = bot.state && typeof bot.state === "object" && !Array.isArray(bot.state) ? { ...bot.state } : {};
    delete state.pendingDecision;
    state.personality = jsonValue(effective.behavior);
    const updated = await tx.botController.update({ where: { id: botId }, data: {
      config: jsonValue(next.config ?? {}), effectiveConfig: jsonValue(effective),
      behaviorProfileId: next.behaviorProfileId, ruleProfileId: next.ruleProfileId, cohortId: next.cohortId,
      configVersion: { increment: 1 }, leaseToken: null, leaseUntil: null, state: jsonValue(state),
      nextDecisionAt: new Date(), failureCount: 0, lastError: null,
    } });
    await auditBot(tx, adminId, "bot.reconfigure", { botId, before: { assignment: assignmentFromBot(bot), effective: bot.effectiveConfig, version: bot.configVersion },
      after: { assignment: next, effective, plannedResume: bot.status === "RETIRED" ? sampled : undefined, version: updated.configVersion } });
    return updated;
}

export async function setBotStatus(botId: string, status: "ACTIVE" | "PAUSED" | "RETIRED", adminId: string) {
  return gameTx(tx => setBotStatusInTx(tx, botId, status, adminId));
}

export async function setBotStatusInTx(tx: Tx, botId: string, status: "ACTIVE" | "PAUSED" | "RETIRED", adminId: string) {
    const bot = await lockControlledBot(tx, botId);
    if (bot.status === "REMOVED") throw new GameError("BOT_REMOVED", "Removed automation cannot be resumed");
    const world = await tx.world.findUniqueOrThrow({ where: { id: bot.worldId } });
    if (bot.status === "RETIRED" && status !== "RETIRED") {
      const settings = parseWorldBotSettings(world.botSettings);
      const population = await tx.botController.count({ where: { worldId: bot.worldId, status: { notIn: ["RETIRED", "REMOVED"] } } });
      if (population >= settings.policy.maxBots) throw new GameError("BOT_LIMIT", "World bot population limit would be exceeded");
    }
    if (status === "ACTIVE") {
      if (world.status === "ARCHIVED") throw new GameError("WORLD_CLOSED", "Archived worlds cannot activate bots");
      await resolveStoredBotConfig(tx, bot.worldId, assignmentFromBot(bot));
      if (await tx.village.count({ where: { playerId: bot.playerId } }) === 0) throw new GameError("DEFEATED", "A zero-village bot cannot resume");
    }
    const changingRules = (bot.status === "RETIRED") !== (status === "RETIRED");
    const effective = status === "RETIRED" ? retirementConfig(botConfigSchema.parse(bot.effectiveConfig)) : changingRules
      ? sampleEffectiveConfig(await resolveStoredBotConfig(tx, bot.worldId, assignmentFromBot(bot)), bot.seed).config : undefined;
    if (changingRules) await settleOwnedVillages(tx, bot.playerId);
    const state: Record<string, unknown> = bot.state && typeof bot.state === "object" && !Array.isArray(bot.state) ? { ...bot.state } : {};
    delete state.pendingDecision;
    const updated = await tx.botController.update({ where: { id: botId }, data: { status, leaseToken: null, leaseUntil: null, state: jsonValue(state), nextDecisionAt: new Date(),
      ...(changingRules ? { effectiveConfig: jsonValue(effective), configVersion: { increment: 1 } } : {}) } });
    await auditBot(tx, adminId, "bot.status", { botId, before: bot.status, after: status, committedGameplayContinues: true,
      futureRules: status === "RETIRED" ? "ordinary-human-baseline" : "assigned-configuration" });
    return updated;
}

function retirementConfig(config: z.infer<typeof botConfigSchema>) {
  return botConfigSchema.parse({ ...config, mode: "human-equivalent", mechanics: BASELINE_BOT_MECHANICS });
}
async function settleOwnedVillages(tx: Tx, playerId: string) {
  const villages = await tx.village.findMany({ where: { playerId }, orderBy: { id: "asc" }, select: { id: true } });
  for (const village of villages) await settleResources(village.id, tx);
}

export async function previewBotRemovalInTx(tx: Tx, botId: string) {
  const bot = await lockControlledBot(tx, botId);
  if (bot.status === "REMOVED") throw new GameError("BOT_REMOVED", "Automation was already removed");
  const result = { botId, worldId: bot.worldId, expectedVersion: bot.configVersion, currentStatus: bot.status,
    villageCount: await tx.village.count({ where: { playerId: bot.playerId } }),
    status: "REMOVED", decisionsStop: true, assetsRemain: true, historicalRecordsRemain: true,
    identityRemains: true, committedGameplayContinues: true, futureRules: "ordinary-human-baseline", irreversible: true };
  return { ...result, confirmationToken: createHash("sha256").update(JSON.stringify(result)).digest("hex") };
}
export async function removeBotInTx(tx: Tx, botId: string, expectedVersion: number, confirmationToken: string, adminId: string) {
  const preview = await previewBotRemovalInTx(tx, botId);
  if (preview.expectedVersion !== expectedVersion || preview.confirmationToken !== confirmationToken)
    throw new GameError("CONFIG_CONFLICT", "Removal impact changed; preview again before confirming");
  const bot = await tx.botController.findUniqueOrThrow({ where: { id: botId } });
  await settleOwnedVillages(tx, bot.playerId);
  const updated = await tx.botController.update({ where: { id: botId }, data: { status: "REMOVED",
    effectiveConfig: jsonValue(retirementConfig(botConfigSchema.parse(bot.effectiveConfig))), configVersion: { increment: 1 },
    behaviorProfileId: null, ruleProfileId: null, cohortId: null, config: {}, state: {},
    leaseToken: null, leaseUntil: null, failureCount: 0, lastError: null } });
  await tx.$executeRaw`UPDATE "BotController" SET "wakeRequestedAt" = NULL WHERE id = ${botId}`;
  await auditBot(tx, adminId, "bot.remove", { ...preview, before: { assignment: assignmentFromBot(bot), effective: bot.effectiveConfig } });
  return updated;
}
