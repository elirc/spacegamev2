import { z } from "zod";

const finite = (min: number, max: number) => z.number().finite().min(min).max(max);
const integer = (min: number, max: number) => finite(min, max).int();
export const botArchetypeSchema = z.enum(["balanced", "builder", "raider", "defender", "trader", "conqueror", "alliance-supporter"]);
export const botModeSchema = z.enum(["human-equivalent", "custom"]);
export const botTargetClassSchema = z.enum(["neutral", "bot", "human"]);

export const BASELINE_BOT_MECHANICS = {
  production: 1, construction: 1, recruitment: 1, armyMovement: 1, merchantMovement: 1,
  buildCost: 1, trainCost: 1, coinCost: 1, warehouseCapacity: 1, farmCapacity: 1,
  buildQueueSlots: 2, trainingQueueLimit: null as number | null, combatAttack: 1, combatDefense: 1,
};
export const botMechanicsSchema = z.object({
  production: finite(0.1, 10), construction: finite(0.1, 10), recruitment: finite(0.1, 10),
  armyMovement: finite(0.25, 4), merchantMovement: finite(0.25, 4),
  buildCost: finite(0.25, 4), trainCost: finite(0.25, 4), coinCost: finite(0.25, 4),
  warehouseCapacity: finite(0.5, 4), farmCapacity: finite(0.5, 4),
  buildQueueSlots: integer(1, 8), trainingQueueLimit: integer(1, 100).nullable(),
  combatAttack: finite(0.5, 2), combatDefense: finite(0.5, 2),
}).strict();
export const botBehaviorSchema = z.object({
  archetype: botArchetypeSchema,
  aggression: finite(0, 1), economyFocus: finite(0, 1), riskTolerance: finite(0, 1),
  cooperation: finite(0, 1), expansion: finite(0, 1), reserves: finite(0, 0.8), maxLossFraction: finite(0, 0.75),
  retaliation: finite(0, 1), patience: finite(0, 1), logisticsPreference: finite(0, 1),
  resourceBalancing: finite(0, 1), infrastructurePreference: finite(0, 1),
  offensePreference: finite(0, 1), defensePreference: finite(0, 1),
  militaryComposition: z.object({ SPEAR: finite(0, 10), SWORD: finite(0, 10), AXE: finite(0, 10),
    SCOUT: finite(0, 10), LIGHT_CAV: finite(0, 10), NOBLE: finite(0, 10) }).strict(),
  spending: z.object({ economy: finite(0, 1), military: finite(0, 1), logistics: finite(0, 1) }).strict(),
  weights: z.object({ economy: finite(0, 10), military: finite(0, 10), defense: finite(0, 10),
    scouting: finite(0, 10), logistics: finite(0, 10), expansion: finite(0, 10) }).strict(),
}).strict();
const windowSchema = z.object({
  days: z.array(integer(0, 6)).min(1).max(7).refine(v => new Set(v).size === v.length, "Duplicate UTC days"),
  startMinute: integer(0, 1439), endMinute: integer(1, 1440),
}).strict().refine(v => v.startMinute < v.endMinute, "Window must end after it starts; split overnight windows");
export const botActivitySchema = z.object({
  paused: z.boolean(), intervalSeconds: integer(15, 3600), urgentDebounceSeconds: integer(2, 60),
  maxActionsPerDecision: integer(1, 5), planningVillageLimit: integer(1, 200),
  windows: z.array(windowSchema).max(64),
}).strict();
export const botRandomnessSchema = z.object({
  seed: z.string().min(1).max(128), intensity: finite(0, 0.25), scheduleJitter: finite(0, 0.25),
  personalityVariation: finite(0, 0.25),
}).strict();
export const botEngagementSchema = z.object({
  targetClasses: z.array(botTargetClassSchema).max(3).refine(v => new Set(v).size === v.length, "Duplicate target classes"),
  humanOptInRequired: z.boolean(), humanGraceHours: finite(0, 8760),
  alliances: z.boolean(), events: z.boolean(), chat: z.boolean().refine(value => !value, "Bot chat is not supported"),
}).strict();
const botConfigObjectSchema = z.object({
  version: z.literal(1), mode: botModeSchema, behavior: botBehaviorSchema,
  activity: botActivitySchema, mechanics: botMechanicsSchema, randomness: botRandomnessSchema,
  engagement: botEngagementSchema,
}).strict();
export const botConfigSchema = botConfigObjectSchema.superRefine((config, ctx) => {
  const shares = config.behavior.spending;
  if (Math.abs(shares.economy + shares.military + shares.logistics - 1) > 1e-9)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["behavior", "spending"], message: "Spending shares must sum to 1" });
  if (Object.values(config.behavior.militaryComposition).every(weight => weight === 0))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["behavior", "militaryComposition"], message: "Military composition requires at least one positive weight" });
  if (!config.activity.paused && config.activity.windows.length === 0)
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["activity", "windows"], message: "Unpaused bots require an activity window" });
  if (config.mode === "human-equivalent") {
    for (const key of Object.keys(BASELINE_BOT_MECHANICS) as Array<keyof typeof BASELINE_BOT_MECHANICS>) {
      if (config.mechanics[key] !== BASELINE_BOT_MECHANICS[key])
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["mechanics", key], message: "Human-equivalent mechanics must match ordinary human rules" });
    }
  }
});
// Keep all objects strict even within partial patches. Unknown research/absolute-rate fields fail here.
export const botConfigPatchSchema = z.object({
  version: z.literal(1).optional(), mode: botModeSchema.optional(),
  developmentSpeed: z.union([z.literal(1), z.literal(2), z.literal(10)]).optional(),
  behavior: botBehaviorSchema.deepPartial().optional(), activity: botActivitySchema.partial().optional(),
  mechanics: botMechanicsSchema.partial().optional(), randomness: botRandomnessSchema.partial().optional(),
  engagement: botEngagementSchema.partial().optional(),
}).strict();
export const botWorldPolicySchema = z.object({
  enabled: z.boolean().default(true),
  allowedModes: z.array(botModeSchema).min(1).max(2).default(["human-equivalent", "custom"]),
  allowedTargetClasses: z.array(botTargetClassSchema).max(3).default(["neutral", "bot"]),
  humanOptInRequired: z.boolean().default(true), humanGraceHours: finite(0, 8760).default(24),
  allowedCustomMechanics: z.array(botMechanicsSchema.keyof()).max(14).default(Object.keys(BASELINE_BOT_MECHANICS) as Array<keyof typeof BASELINE_BOT_MECHANICS>),
  mechanicLimits: z.record(botMechanicsSchema.keyof(), z.object({ min: finite(0, 100).optional(), max: finite(0, 100).optional() }).strict()
    .refine(v => v.min === undefined || v.max === undefined || v.min <= v.max, "Minimum exceeds maximum")).default({}),
  maxCombinedDevelopmentRate: finite(0.1, 100).default(100),
  maxPlanningVillages: integer(1, 200).default(200), maxActionsPerDecision: integer(1, 5).default(5),
  minIntervalSeconds: integer(15, 3600).default(15), maxBots: integer(0, 500).default(500),
  allowAlliances: z.boolean().default(true), allowEvents: z.boolean().default(false),
  allowChat: z.boolean().refine(value => !value, "Bot chat is not supported").default(false),
}).strict();
