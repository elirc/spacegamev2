import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { botConfigSchema, buildSchema, trainSchema, sendCommandSchema, recallSupportSchema,
  sendResourcesSchema, createOfferSchema, createAllianceSchema, isBotActiveAt, validateBotWorldPolicy, type BotConfig } from "@warband/shared";
import type { BotController, Player } from "@prisma/client";
import { gameTx, type Tx } from "../lib/prisma";
import type { BotIntent, PendingBotDecision } from "../bots/types";
import { jsonValue, parseWorldBotSettings } from "../bots/config";
import { GameError } from "./economy";
import { queueBuild, cancelBuild } from "./construction";
import { queueTrain } from "./training";
import { mintCoin } from "./conquest";
import { sendCommand, cancelCommand, recallSupport } from "./commands";
import { sendResources, createOffer, acceptOffer, cancelOffer } from "./market";
import { onTutorialEvent } from "./tutorial";
import { enqueueOutbox, processBotOutbox, type OutboxKind } from "./outbox";
import { isProtected } from "./worldgen";

const id = z.string().uuid();
const reason = z.string().max(1000).optional();
// All entrypoints use the same request limits as the public HTTP API.
export const gameActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("BUILD"), villageId: id, buildingType: buildSchema.shape.type, reason }).strict(),
  z.object({ kind: z.literal("CANCEL_BUILD"), queueItemId: id, reason }).strict(),
  trainSchema.extend({ kind: z.literal("TRAIN"), villageId: id, reason }).strict(),
  z.object({ kind: z.literal("MINT"), villageId: id, reason }).strict(),
  sendCommandSchema.omit({ kind: true }).extend({ kind: z.literal("COMMAND"), commandKind: sendCommandSchema.shape.kind, reason,
    targetPlayerId: id.nullable().optional() }).strict(),
  z.object({ kind: z.literal("CANCEL_COMMAND"), commandId: id, reason }).strict(),
  recallSupportSchema.omit({ villageId: true }).extend({ kind: z.literal("RECALL_SUPPORT"), hostVillageId: id, reason }).strict(),
  sendResourcesSchema.extend({ kind: z.literal("SEND_RESOURCES"), originVillageId: id, reason }).strict(),
  createOfferSchema.extend({ kind: z.literal("CREATE_OFFER"), villageId: id, reason }).strict(),
  z.object({ kind: z.literal("ACCEPT_OFFER"), villageId: id, offerId: id, reason }).strict(),
  z.object({ kind: z.literal("CANCEL_OFFER"), offerId: id, reason }).strict(),
  createAllianceSchema.extend({ kind: z.literal("ALLIANCE_CREATE"), reason }).strict(),
  z.object({ kind: z.literal("ALLIANCE_APPLY"), allianceId: id, reason }).strict(),
  z.object({ kind: z.literal("ALLIANCE_ACCEPT"), inviteId: id, reason }).strict(),
]);

interface Actor { playerId: string; premiumUntil?: Date | null; outboxIds?: string[] }
/** Transactional gameplay and its durable post-commit work share one boundary. */
export async function dispatchGameAction(tx: Tx, actor: Actor, request: unknown): Promise<Record<string, unknown>> {
  const parsed = gameActionSchema.safeParse(request);
  if (!parsed.success) throw new GameError("VALIDATION", parsed.error.message);
  const intent = parsed.data;
  const add = async (kind: OutboxKind, payload: unknown) => {
    const row = await enqueueOutbox(tx, kind, payload);
    actor.outboxIds?.push(row.id);
  };
  const schedule = (name: string, entityId: string, dueAt: Date, replaceJobId?: string) =>
    add("SCHEDULE_JOB", { name, entityId, dueAt, ...(replaceJobId ? { replaceJobId } : {}) });
  switch (intent.kind) {
    case "BUILD": {
      const result = await queueBuild(intent.villageId, intent.buildingType,
        { playerId: actor.playerId, premiumUntil: actor.premiumUntil ?? null }, tx);
      await onTutorialEvent(actor.playerId, intent.villageId, { kind: "build", buildingType: intent.buildingType }, tx);
      await schedule("build.complete", result.item.id, result.item.completesAt);
      return { item: result.item };
    }
    case "CANCEL_BUILD": {
      const result = await cancelBuild(intent.queueItemId, actor.playerId, tx);
      await add("REMOVE_JOB", { jobId: result.removedJobId });
      for (const item of result.rescheduled) await schedule("build.complete", item.id, new Date(Date.now() + item.delayMs), item.jobId);
      return { ok: true };
    }
    case "TRAIN": {
      const result = await queueTrain(intent.villageId, intent.unitType, intent.count, tx, actor.playerId);
      await onTutorialEvent(actor.playerId, intent.villageId, { kind: "train", unitType: intent.unitType, count: intent.count }, tx);
      await schedule("train.complete", result.item.id, result.item.completesAt);
      return { item: result.item };
    }
    case "MINT": return { coinsMinted: await mintCoin(intent.villageId, actor.playerId, tx) };
    case "COMMAND": {
      const result = await sendCommand(tx, { ...intent, playerId: actor.playerId, kind: intent.commandKind });
      const target = await tx.village.findUniqueOrThrow({ where: { id: intent.targetVillageId },
        include: { player: { select: { id: true, allianceId: true, shareIncomingAttacks: true } } } });
      await onTutorialEvent(actor.playerId, intent.originVillageId,
        { kind: "command", commandKind: intent.commandKind, targetIsBarbarian: target.playerId === null }, tx);
      await schedule(result.jobName, result.command.id, result.command.arrivesAt);
      if (intent.commandKind === "ATTACK" && target.player) {
        const attacker = await tx.player.findUniqueOrThrow({ where: { id: actor.playerId }, select: { name: true } });
        await add("INCOMING_ATTACK", { playerId: target.player.id,
          allianceId: target.player.shareIncomingAttacks ? target.player.allianceId : null,
          notification: { commandId: result.command.id, targetVillageId: target.id,
            arrivesAt: result.command.arrivesAt.toISOString(), originPlayerName: attacker.name } });
      }
      return { command: { id: result.command.id, kind: result.command.kind, arrivesAt: result.command.arrivesAt } };
    }
    case "CANCEL_COMMAND": {
      const result = await cancelCommand(intent.commandId, actor.playerId, tx);
      await add("REMOVE_JOB", { jobId: result.cancelledJobId });
      await schedule("command.return", result.ret.command.id, result.ret.command.arrivesAt);
      return { ok: true, returnsAt: result.ret.command.arrivesAt };
    }
    case "RECALL_SUPPORT": {
      const result = await recallSupport(tx, { ...intent, playerId: actor.playerId });
      for (const cohort of result.commands) await schedule("command.return", cohort.command.id, cohort.command.arrivesAt);
      return { ok: true, returnsAt: result.command.arrivesAt };
    }
    case "SEND_RESOURCES": {
      const result = await sendResources(tx, { ...intent, playerId: actor.playerId });
      await schedule("trade.arrive", result.shipment.id, result.shipment.arrivesAt);
      return { shipment: result.shipment };
    }
    case "CREATE_OFFER": return { offer: await createOffer(tx, { ...intent, playerId: actor.playerId }) };
    case "ACCEPT_OFFER": {
      const result = await acceptOffer(tx, { ...intent, playerId: actor.playerId });
      await schedule("trade.arrive", result.payment.shipment.id, result.payment.shipment.arrivesAt);
      await schedule("trade.arrive", result.goods.shipment.id, result.goods.shipment.arrivesAt);
      return { ok: true, payment: result.payment.shipment, goods: result.goods.shipment };
    }
    case "CANCEL_OFFER": await cancelOffer(tx, intent.offerId, actor.playerId); return { ok: true };
    default: {
      const { executeBotAllianceAction } = await import("./bot-alliances");
      return executeBotAllianceAction(tx, actor.playerId, intent);
    }
  }
}

export async function executePlayerAction(playerId: string, intent: BotIntent, premiumUntil?: Date | null) {
  const outboxIds: string[] = [];
  const result = await gameTx(tx => dispatchGameAction(tx, { playerId, premiumUntil, outboxIds }, intent));
  // A delivery failure must never turn a committed mutation into a failed HTTP request.
  if (outboxIds.length) await processBotOutbox(outboxIds.length, outboxIds).catch(error => console.error("outbox delivery deferred", error));
  return result;
}

async function checkEngagement(tx: Tx, bot: BotController & { player: Player }, config: BotConfig,
  settings: ReturnType<typeof parseWorldBotSettings>, intent: BotIntent) {
  if (intent.kind.startsWith("ALLIANCE_") && (!config.engagement.alliances || !settings.policy.allowAlliances))
    throw new GameError("BOT_ENGAGEMENT", "Alliance participation is disabled");
  if (intent.kind === "SEND_RESOURCES" || (intent.kind === "COMMAND" && intent.commandKind === "SUPPORT")) {
    await tx.$queryRaw`SELECT id FROM "Village" WHERE id = ${intent.targetVillageId} FOR UPDATE`;
    const target = await tx.village.findUnique({ where: { id: intent.targetVillageId },
      select: { worldId: true, playerId: true, player: { select: { allianceId: true } } } });
    if (!target || target.worldId !== bot.worldId) throw new GameError("BAD_TARGET", "Target belongs to another world");
    const alliedTransfer = intent.kind === "SEND_RESOURCES" && bot.player.allianceId && target.player?.allianceId === bot.player.allianceId;
    if (target.playerId !== bot.playerId && (intent.kind === "COMMAND" || alliedTransfer) &&
      (!config.engagement.alliances || !settings.policy.allowAlliances))
      throw new GameError("BOT_ENGAGEMENT", "Alliance participation is disabled");
    return;
  }
  if (intent.kind !== "COMMAND" || intent.commandKind === "SUPPORT") return;
  // Target lock prevents capture from changing identity between legality check and launch.
  await tx.$queryRaw`SELECT id FROM "Village" WHERE id = ${intent.targetVillageId} FOR UPDATE`;
  const target = await tx.village.findUnique({ where: { id: intent.targetVillageId }, include: { player: { include: { user: true } } } });
  if (!target || target.worldId !== bot.worldId) throw new GameError("BAD_TARGET", "Target belongs to another world");
  const planned = intent as BotIntent & { targetPlayerId?: string | null };
  if (planned.targetPlayerId !== undefined && planned.targetPlayerId !== target.playerId)
    throw new GameError("BOT_TARGET_CHANGED", "Target ownership changed since planning");
  if (target.playerId === bot.playerId || (bot.player.allianceId && target.player?.allianceId === bot.player.allianceId))
    throw new GameError("BAD_TARGET", "Cannot attack yourself or an ally");
  const targetClass = !target.player ? "neutral" : target.player.user.accountKind === "COMPUTER" ? "bot" : "human";
  if (!config.engagement.targetClasses.includes(targetClass) || !settings.policy.allowedTargetClasses.includes(targetClass))
    throw new GameError("BOT_ENGAGEMENT", "Target class is not allowed");
  if (target.player && isProtected(target.player))
    throw new GameError("PROTECTED", "Target is under protection");
  if (targetClass === "human" && target.player) {
    if ((config.engagement.humanOptInRequired || settings.policy.humanOptInRequired) && !settings.humanOptInPlayerIds.includes(target.player.id))
      throw new GameError("BOT_ENGAGEMENT", "Human target has not opted in");
    const grace = Math.max(config.engagement.humanGraceHours, settings.policy.humanGraceHours) * 3_600_000;
    if (Date.now() < target.player.user.createdAt.getTime() + grace)
      throw new GameError("BOT_ENGAGEMENT", "Human target is in its grace period");
  }
  if (targetClass === "human") {
    const recent = await tx.command.count({ where: { ownerPlayerId: bot.playerId, targetVillageId: target.id,
      kind: { in: ["ATTACK", "SCOUT"] }, departedAt: { gte: new Date(Date.now() - 86_400_000) } } });
    if (recent >= settings.humanAttackLimitPerDay) throw new GameError("BOT_HARASSMENT_LIMIT", "Daily hostile launch limit reached for this human target");
  }
}

export interface ExecuteBotActionInput {
  botId: string; leaseToken: string; decisionSequence: number; actionIndex: number; intent: BotIntent; configVersion: number;
}
export async function executeBotAction(input: ExecuteBotActionInput) {
  if (!Number.isSafeInteger(input.actionIndex) || input.actionIndex < 0 || !Number.isSafeInteger(input.decisionSequence) || input.decisionSequence < 0)
    throw new GameError("VALIDATION", "Invalid action sequence");
  return gameTx(async tx => {
    // Lock order matches lifecycle/config edits; these shared locks also fence switch-off commits.
    await tx.$queryRaw`SELECT id FROM "BotGlobalSettings" WHERE id = 'global' FOR SHARE`;
    const located = await tx.botController.findUnique({ where: { id: input.botId }, select: { worldId: true } });
    if (!located) throw new GameError("BOT_FENCE", "Unknown bot");
    await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${located.worldId} FOR SHARE`;
    await tx.$queryRaw`SELECT id FROM "BotController" WHERE id = ${input.botId} FOR UPDATE`;
    const bot = await tx.botController.findUniqueOrThrow({ where: { id: input.botId }, include: { player: { include: { user: true } }, world: true } });
    if (bot.player.user.accountKind !== "COMPUTER" || bot.player.user.bannedAt || bot.player.worldId !== bot.worldId || bot.status !== "ACTIVE" ||
      bot.leaseToken !== input.leaseToken || !bot.leaseUntil || bot.leaseUntil.getTime() <= Date.now() ||
      bot.decisionSequence !== input.decisionSequence || bot.configVersion !== input.configVersion)
      throw new GameError("BOT_FENCE", "Bot lease or identity is no longer valid");
    const settings = parseWorldBotSettings(bot.world.botSettings);
    const global = await tx.botGlobalSettings.findUnique({ where: { id: "global" } });
    if (!global?.enabled || !settings.enabled || !settings.policy.enabled || bot.world.status === "ARCHIVED")
      throw new GameError("BOT_DISABLED", "Bot execution is disabled");
    const config = botConfigSchema.parse(bot.effectiveConfig);
    const policyIssues = validateBotWorldPolicy(config, settings.policy, bot.world.speed);
    if (policyIssues.length) throw new GameError("BOT_POLICY", policyIssues.map(issue => issue.message).join("; "));
    if (!isBotActiveAt(config.activity, Date.now()) || !settings.policy.allowedModes.includes(config.mode))
      throw new GameError("BOT_INACTIVE", "Bot is outside its allowed activity");
    const pending = (bot.state as Record<string, unknown>)?.pendingDecision as PendingBotDecision | undefined;
    if (!pending || pending.sequence !== input.decisionSequence || pending.configVersion !== input.configVersion ||
      input.actionIndex >= Math.min(config.activity.maxActionsPerDecision, settings.policy.maxActionsPerDecision) ||
      !isDeepStrictEqual(pending.intents[input.actionIndex], input.intent))
      throw new GameError("BOT_PLAN_MISMATCH", "Action is not part of the persisted decision");
    const key = { botId: input.botId, decisionSequence: input.decisionSequence, actionIndex: input.actionIndex };
    const prior = await tx.botAction.findUnique({ where: { botId_decisionSequence_actionIndex: key } });
    if (prior) {
      if (!isDeepStrictEqual(prior.payload, input.intent)) throw new GameError("BOT_PLAN_MISMATCH", "Receipt payload differs");
      return prior.result;
    }
    // Savepoint retains a rejected receipt while rolling back any partial service mutation.
    await tx.$executeRawUnsafe("SAVEPOINT bot_action_mutation");
    let result: Record<string, unknown>;
    let status = "SUCCEEDED";
    try {
      const parsed = gameActionSchema.safeParse(input.intent);
      if (!parsed.success) throw new GameError("VALIDATION", parsed.error.message);
      await checkEngagement(tx, bot, config, settings, parsed.data);
      if (parsed.data.kind === "COMMAND") {
        const count = await tx.command.count({ where: { ownerPlayerId: bot.playerId, kind: { not: "RETURN" }, departedAt: { gte: new Date(Date.now() - 60000) } } });
        if (count >= 30) throw new GameError("RATE_LIMITED", "Too many commands — slow down");
      }
      result = await dispatchGameAction(tx, { playerId: bot.playerId, premiumUntil: bot.player.user.premiumUntil }, parsed.data);
    } catch (error) {
      if (!(error instanceof GameError)) throw error;
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT bot_action_mutation");
      status = "REJECTED";
      result = { code: error.code, message: error.message };
    }
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT bot_action_mutation");
    const receipt = await tx.botAction.create({ data: { ...key, kind: input.intent.kind, status,
      payload: jsonValue(input.intent), result: jsonValue(result), configVersion: input.configVersion, reason: input.intent.reason } });
    return receipt.result;
  });
}
