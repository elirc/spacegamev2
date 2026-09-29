import type { z } from "zod";
import type { botActivitySchema, botArchetypeSchema, botBehaviorSchema, botConfigPatchSchema, botConfigSchema,
  botEngagementSchema, botMechanicsSchema, botRandomnessSchema, botWorldPolicySchema } from "./schemas/bots";

export type BotConfig = z.infer<typeof botConfigSchema>;
export type BotConfigPatch = z.infer<typeof botConfigPatchSchema>;
export type BotBehavior = z.infer<typeof botBehaviorSchema>;
export type BotActivity = z.infer<typeof botActivitySchema>;
export type BotMechanics = z.infer<typeof botMechanicsSchema>;
export type BotRandomness = z.infer<typeof botRandomnessSchema>;
export type BotEngagement = z.infer<typeof botEngagementSchema>;
export type BotArchetype = z.infer<typeof botArchetypeSchema>;
export type BotWorldPolicy = z.infer<typeof botWorldPolicySchema>;
export type BotRuleProfileName = "human-equivalent" | "development1" | "development2" | "development10";
export interface ResolveBotConfigInput {
  worldDefaults?: BotConfigPatch;
  behaviorTemplate?: BotArchetype | BotConfigPatch["behavior"];
  ruleProfile?: BotRuleProfileName | Pick<BotConfigPatch, "mode" | "mechanics" | "developmentSpeed">;
  cohortPatch?: BotConfigPatch;
  individualPatch?: BotConfigPatch;
  worldPolicy?: z.input<typeof botWorldPolicySchema>;
  worldSpeed?: number;
}
export interface EffectiveBotConfig {
  config: BotConfig;
  provenance: Record<string, string>;
  /** Stable content identifier, not a cryptographic signature or authorization token. */
  revision: string;
}
export interface BotConfigIssue { path: string; origin: string; code: string; message: string }
