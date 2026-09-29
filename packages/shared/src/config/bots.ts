import { z } from "zod";
import type { BotArchetype, BotBehavior, BotConfig, BotConfigIssue, BotConfigPatch, BotMechanics,
  BotRuleProfileName, BotWorldPolicy, EffectiveBotConfig, ResolveBotConfigInput } from "../bot-types";
import { BASELINE_BOT_MECHANICS, botConfigPatchSchema, botConfigSchema, botWorldPolicySchema } from "../schemas/bots";

function freeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const balanced: BotBehavior = {
  archetype: "balanced", aggression: 0.45, economyFocus: 0.6, riskTolerance: 0.4,
  cooperation: 0.6, expansion: 0.5, reserves: 0.2, maxLossFraction: 0.3,
  retaliation: 0.5, patience: 0.5, logisticsPreference: 0.5, resourceBalancing: 0.6,
  infrastructurePreference: 0.6, offensePreference: 0.5, defensePreference: 0.5,
  militaryComposition: { SPEAR: 4, SWORD: 3, AXE: 4, SCOUT: 1, LIGHT_CAV: 2, NOBLE: 0.2 },
  spending: { economy: 0.5, military: 0.4, logistics: 0.1 },
  weights: { economy: 5, military: 4, defense: 5, scouting: 3, logistics: 3, expansion: 4 },
};
function template(archetype: BotArchetype, patch: Partial<BotBehavior>): BotBehavior {
  return { ...balanced, ...patch, archetype, spending: { ...(patch.spending ?? balanced.spending) },
    militaryComposition: { ...(patch.militaryComposition ?? balanced.militaryComposition) },
    weights: { ...(patch.weights ?? balanced.weights) } };
}
/** Templates only affect behavior; choosing a personality grants no mechanical advantage. */
export const BOT_BEHAVIOR_TEMPLATES: Readonly<Record<BotArchetype, BotBehavior>> = freeze({
  balanced: template("balanced", {}),
  builder: template("builder", { aggression: 0.2, economyFocus: 0.95, riskTolerance: 0.2,
    infrastructurePreference: 0.95, patience: 0.85, defensePreference: 0.7,
    spending: { economy: 0.7, military: 0.2, logistics: 0.1 },
    weights: { economy: 9, military: 2, defense: 5, scouting: 2, logistics: 4, expansion: 4 } }),
  raider: template("raider", { aggression: 0.9, riskTolerance: 0.65, economyFocus: 0.35, maxLossFraction: 0.45,
    offensePreference: 0.95, patience: 0.25, retaliation: 0.7,
    militaryComposition: { SPEAR: 2, SWORD: 1, AXE: 8, SCOUT: 2, LIGHT_CAV: 6, NOBLE: 0.1 },
    spending: { economy: 0.3, military: 0.6, logistics: 0.1 },
    weights: { economy: 3, military: 9, defense: 4, scouting: 8, logistics: 3, expansion: 5 } }),
  defender: template("defender", { aggression: 0.15, riskTolerance: 0.15, cooperation: 0.8, reserves: 0.35,
    defensePreference: 0.95, offensePreference: 0.2, retaliation: 0.65,
    militaryComposition: { SPEAR: 8, SWORD: 8, AXE: 1, SCOUT: 2, LIGHT_CAV: 1, NOBLE: 0.1 },
    weights: { economy: 6, military: 5, defense: 10, scouting: 5, logistics: 5, expansion: 2 } }),
  trader: template("trader", { aggression: 0.1, cooperation: 0.95, economyFocus: 0.85,
    logisticsPreference: 0.95, resourceBalancing: 0.95, patience: 0.8,
    spending: { economy: 0.55, military: 0.2, logistics: 0.25 },
    weights: { economy: 8, military: 2, defense: 5, scouting: 3, logistics: 10, expansion: 3 } }),
  conqueror: template("conqueror", { aggression: 0.8, expansion: 0.95, riskTolerance: 0.6,
    offensePreference: 0.85, patience: 0.75, logisticsPreference: 0.7,
    militaryComposition: { SPEAR: 3, SWORD: 2, AXE: 6, SCOUT: 3, LIGHT_CAV: 4, NOBLE: 1 },
    spending: { economy: 0.4, military: 0.5, logistics: 0.1 },
    weights: { economy: 5, military: 8, defense: 5, scouting: 8, logistics: 6, expansion: 10 } }),
  "alliance-supporter": template("alliance-supporter", { aggression: 0.25, cooperation: 1, expansion: 0.3,
    logisticsPreference: 0.9, resourceBalancing: 0.85, defensePreference: 0.9, retaliation: 0.7,
    spending: { economy: 0.4, military: 0.4, logistics: 0.2 },
    militaryComposition: { SPEAR: 7, SWORD: 7, AXE: 2, SCOUT: 2, LIGHT_CAV: 4, NOBLE: 0.1 },
    weights: { economy: 5, military: 5, defense: 9, scouting: 5, logistics: 9, expansion: 2 } }),
});
export const BOT_RULE_PROFILES: Readonly<Record<BotRuleProfileName, BotConfigPatch>> = freeze({
  "human-equivalent": { mode: "human-equivalent", mechanics: { ...BASELINE_BOT_MECHANICS } },
  development1: { mode: "custom", developmentSpeed: 1 },
  development2: { mode: "custom", developmentSpeed: 2 },
  development10: { mode: "custom", developmentSpeed: 10 },
});
export const DEFAULT_BOT_CONFIG: BotConfig = freeze(botConfigSchema.parse({
  version: 1, mode: "human-equivalent", behavior: BOT_BEHAVIOR_TEMPLATES.balanced,
  mechanics: BASELINE_BOT_MECHANICS,
  activity: { paused: false, intervalSeconds: 90, urgentDebounceSeconds: 10, maxActionsPerDecision: 2,
    planningVillageLimit: 20, windows: [{ days: [0, 1, 2, 3, 4, 5, 6], startMinute: 0, endMinute: 1440 }] },
  randomness: { seed: "default", intensity: 0.1, scheduleJitter: 0.1, personalityVariation: 0.1 },
  engagement: { targetClasses: ["neutral", "bot"], humanOptInRequired: true, humanGraceHours: 24,
    alliances: true, events: false, chat: false },
}));
export const DEFAULT_BOT_WORLD_POLICY: BotWorldPolicy = freeze(botWorldPolicySchema.parse({}));

type CatalogEntry = { min: number; max: number; baseline: number | null; integer?: boolean; nullable?: boolean };
export const BOT_MECHANIC_CATALOG: Readonly<Record<keyof BotMechanics, CatalogEntry>> = freeze({
  production: { min: 0.1, max: 10, baseline: 1 }, construction: { min: 0.1, max: 10, baseline: 1 },
  recruitment: { min: 0.1, max: 10, baseline: 1 }, armyMovement: { min: 0.25, max: 4, baseline: 1 },
  merchantMovement: { min: 0.25, max: 4, baseline: 1 }, buildCost: { min: 0.25, max: 4, baseline: 1 },
  trainCost: { min: 0.25, max: 4, baseline: 1 }, coinCost: { min: 0.25, max: 4, baseline: 1 },
  warehouseCapacity: { min: 0.5, max: 4, baseline: 1 }, farmCapacity: { min: 0.5, max: 4, baseline: 1 },
  buildQueueSlots: { min: 1, max: 8, baseline: 2, integer: true },
  trainingQueueLimit: { min: 1, max: 100, baseline: null, integer: true, nullable: true },
  combatAttack: { min: 0.5, max: 2, baseline: 1 }, combatDefense: { min: 0.5, max: 2, baseline: 1 },
});

export class BotConfigError extends Error {
  readonly issues: BotConfigIssue[];
  constructor(issues: BotConfigIssue[]) {
    super(issues.map(v => `${v.path} (${v.origin}): ${v.message}`).join("; "));
    this.name = "BotConfigError";
    this.issues = issues;
  }
}
function parse<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown, origin: string, provenance: Record<string, string> = {}): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw new BotConfigError(result.error.issues.flatMap(issue => {
    const paths = issue.code === "unrecognized_keys" ? issue.keys.map(key => [...issue.path, key].join(".")) : [issue.path.join(".")];
    return paths.map(path => ({ path, origin: provenance[path] ?? origin,
      code: path.toLowerCase().includes("research") ? "UNSUPPORTED_CAPABILITY" : "INVALID_CONFIG", message: issue.message }));
  }));
}

/** A preset is expanded within its own layer. Explicit dimensions in that layer win. */
export function expandBotDevelopmentPreset(input: BotConfigPatch): Omit<BotConfigPatch, "developmentSpeed"> {
  const { developmentSpeed, ...patch } = parse(botConfigPatchSchema, input, "patch");
  if (developmentSpeed === undefined) return patch;
  const explicit = Object.fromEntries(Object.entries(patch.mechanics ?? {}).filter(([, value]) => value !== undefined));
  return { ...patch, mechanics: { production: developmentSpeed, construction: developmentSpeed,
    recruitment: developmentSpeed, ...explicit } };
}
function merge(target: Record<string, unknown>, patch: Record<string, unknown>, origin: string,
  provenance: Record<string, string>, parent = ""): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const path = parent ? `${parent}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const child = target[key];
      if (child === null || typeof child !== "object" || Array.isArray(child)) target[key] = {};
      merge(target[key] as Record<string, unknown>, value as Record<string, unknown>, origin, provenance, path);
    } else {
      target[key] = Array.isArray(value) ? JSON.parse(JSON.stringify(value)) : value;
      provenance[path] = origin;
    }
  }
}

/** Also usable by runtime decision gates after a world policy tightens. Never clamps values. */
export function validateBotWorldPolicy(config: BotConfig, policy: BotWorldPolicy, worldSpeed = 1,
  provenance: Record<string, string> = {}): BotConfigIssue[] {
  const issues: BotConfigIssue[] = [];
  const reject = (path: string, message: string) => issues.push({ path, origin: provenance[path] ?? "effective", code: "WORLD_RESTRICTION", message });
  if (!Number.isFinite(worldSpeed) || worldSpeed <= 0) reject("worldSpeed", "World speed must be positive and finite");
  if (!policy.enabled && !config.activity.paused) reject("activity.paused", "Bot decisions are disabled in this world");
  if (!policy.allowedModes.includes(config.mode)) reject("mode", "Mode is forbidden in this world");
  for (const target of config.engagement.targetClasses)
    if (!policy.allowedTargetClasses.includes(target)) reject("engagement.targetClasses", `Target class ${target} is forbidden`);
  if (config.engagement.targetClasses.includes("human")) {
    if (policy.humanOptInRequired && !config.engagement.humanOptInRequired) reject("engagement.humanOptInRequired", "Human targets require opt-in");
    if (config.engagement.humanGraceHours < policy.humanGraceHours) reject("engagement.humanGraceHours", "Human grace period is below world minimum");
  }
  for (const key of Object.keys(BASELINE_BOT_MECHANICS) as Array<keyof BotMechanics>) {
    const value = config.mechanics[key];
    if (value !== BASELINE_BOT_MECHANICS[key] && !policy.allowedCustomMechanics.includes(key)) reject(`mechanics.${key}`, "Custom mechanic is forbidden");
    const limit = policy.mechanicLimits[key];
    if (limit && ((limit.min !== undefined && value !== null && value < limit.min) ||
      (limit.max !== undefined && (value === null || value > limit.max)))) reject(`mechanics.${key}`, "Mechanic exceeds world bounds (null means unbounded)");
  }
  for (const key of ["production", "construction", "recruitment"] as const)
    if (worldSpeed * config.mechanics[key] > policy.maxCombinedDevelopmentRate) reject(`mechanics.${key}`, "Combined world and bot rate exceeds world maximum");
  if (config.activity.planningVillageLimit > policy.maxPlanningVillages) reject("activity.planningVillageLimit", "Planning village limit exceeds world maximum");
  if (config.activity.maxActionsPerDecision > policy.maxActionsPerDecision) reject("activity.maxActionsPerDecision", "Action budget exceeds world maximum");
  if (config.activity.intervalSeconds < policy.minIntervalSeconds) reject("activity.intervalSeconds", "Decision interval is below world minimum");
  if (config.engagement.alliances && !policy.allowAlliances) reject("engagement.alliances", "Alliances are disabled for bots");
  if (config.engagement.events && !policy.allowEvents) reject("engagement.events", "Event participation is disabled for bots");
  if (config.engagement.chat && !policy.allowChat) reject("engagement.chat", "Chat is disabled for bots");
  return issues;
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
export function botConfigRevision(config: BotConfig): string {
  let hash = 2166136261;
  for (const ch of stableJson(config)) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `bot-v1-${hash.toString(16).padStart(8, "0")}`;
}

export function resolveBotConfig(input: ResolveBotConfigInput = {}): EffectiveBotConfig {
  const policy = parse(botWorldPolicySchema, input.worldPolicy ?? {}, "worldPolicy");
  const provenance: Record<string, string> = {};
  const value: Record<string, unknown> = {};
  merge(value, DEFAULT_BOT_CONFIG as unknown as Record<string, unknown>, "productDefaults", provenance);
  const behavior = typeof input.behaviorTemplate === "string" ? BOT_BEHAVIOR_TEMPLATES[input.behaviorTemplate] : input.behaviorTemplate;
  const rules = typeof input.ruleProfile === "string" ? BOT_RULE_PROFILES[input.ruleProfile] : input.ruleProfile;
  if (input.behaviorTemplate !== undefined && behavior === undefined) throw new BotConfigError([{ path: "behaviorTemplate", origin: "behaviorTemplate", code: "INVALID_CONFIG", message: "Unknown behavior template" }]);
  if (input.ruleProfile !== undefined && rules === undefined) throw new BotConfigError([{ path: "ruleProfile", origin: "ruleProfile", code: "INVALID_CONFIG", message: "Unknown rule profile" }]);
  const layers: Array<[string, unknown]> = [
    ["worldDefaults", input.worldDefaults], ["behaviorTemplate", behavior === undefined ? undefined : { behavior }],
    ["ruleProfile", rules], ["cohortPatch", input.cohortPatch], ["individualPatch", input.individualPatch],
  ];
  for (const [origin, raw] of layers) {
    if (raw === undefined) continue;
    const patch = parse(botConfigPatchSchema, raw, origin);
    // Rule profiles and behavior templates cannot smuggle changes to the other independent concerns.
    if (origin === "ruleProfile" && Object.keys(patch).some(key => !["mode", "mechanics", "developmentSpeed"].includes(key)))
      throw new BotConfigError([{ path: "ruleProfile", origin, code: "INVALID_CONFIG", message: "Rule profiles may only change mode and mechanics" }]);
    merge(value, expandBotDevelopmentPreset(patch), origin, provenance);
  }
  const config = parse(botConfigSchema, value, "effective", provenance);
  const issues = validateBotWorldPolicy(config, policy, input.worldSpeed ?? 1, provenance);
  if (issues.length) throw new BotConfigError(issues);
  return freeze({ config, provenance, revision: botConfigRevision(config) });
}
