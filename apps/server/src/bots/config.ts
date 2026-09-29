import { botConfigPatchSchema, botWorldPolicySchema, resolveBotConfig,
  type BotConfigPatch, type BotArchetype, type BotRuleProfileName } from "@warband/shared";
import type { BotController, Prisma } from "@prisma/client";
import { z } from "zod";
import type { Tx } from "../lib/prisma";
import { GameError } from "../services/economy";

export const worldBotSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  defaults: botConfigPatchSchema.default({}),
  policy: botWorldPolicySchema.default({}),
  defeatPolicy: z.enum(["defeated", "respawn"]).default("defeated"),
  humanOptInPlayerIds: z.array(z.string().uuid()).max(10000).default([]),
  humanAttackLimitPerDay: z.number().int().min(1).max(100).default(3),
}).strict();
export const parseWorldBotSettings = (value: unknown) => worldBotSettingsSchema.parse(value ?? {});

export interface BotAssignment {
  behaviorProfileId?: string | null;
  ruleProfileId?: string | null;
  cohortId?: string | null;
  config?: BotConfigPatch;
}
export async function resolveStoredBotConfig(tx: Tx, worldId: string, assignment: BotAssignment) {
  const world = await tx.world.findUniqueOrThrow({ where: { id: worldId } });
  const settings = parseWorldBotSettings(world.botSettings);
  const [behavior, rules, cohort] = await Promise.all([
    assignment.behaviorProfileId ? tx.botProfile.findUnique({ where: { id: assignment.behaviorProfileId } }) : null,
    assignment.ruleProfileId ? tx.botProfile.findUnique({ where: { id: assignment.ruleProfileId } }) : null,
    assignment.cohortId ? tx.botCohort.findUnique({ where: { id: assignment.cohortId } }) : null,
  ]);
  if (assignment.behaviorProfileId && behavior?.kind !== "BEHAVIOR") throw new GameError("BAD_PROFILE", "Behavior profile does not exist");
  if (assignment.ruleProfileId && rules?.kind !== "RULES") throw new GameError("BAD_PROFILE", "Rule profile does not exist");
  if (assignment.cohortId && cohort?.worldId !== worldId) throw new GameError("BAD_COHORT", "Cohort must belong to the bot world");
  return resolveBotConfig({
    worldDefaults: settings.defaults,
    behaviorTemplate: behavior ? botConfigPatchSchema.parse(behavior.config).behavior : undefined,
    ruleProfile: rules ? botConfigPatchSchema.parse(rules.config) : undefined,
    cohortPatch: cohort ? botConfigPatchSchema.parse(cohort.config) : undefined,
    individualPatch: assignment.config,
    worldPolicy: settings.policy,
    worldSpeed: world.speed,
  });
}

export function assignmentFromBot(bot: BotController): BotAssignment {
  return { behaviorProfileId: bot.behaviorProfileId, ruleProfileId: bot.ruleProfileId,
    cohortId: bot.cohortId, config: botConfigPatchSchema.parse(bot.config) };
}

export const jsonValue = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value));
