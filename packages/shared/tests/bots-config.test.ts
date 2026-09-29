import { describe, expect, it } from "vitest";
import { BASELINE_BOT_MECHANICS, BOT_BEHAVIOR_TEMPLATES, BOT_MECHANIC_CATALOG, BotConfigError,
  DEFAULT_BOT_CONFIG, botConfigPatchSchema, botConfigRevision, botConfigSchema, botDecisionDelayMs,
  botRandom, botWorldPolicySchema, expandBotDevelopmentPreset, isBotActiveAt, resolveBotConfig,
  sampleBotPersonality, validateBotWorldPolicy } from "../src";

describe("independent bot configuration", () => {
  it("defaults to ordinary non-premium human mechanics and safe engagement", () => {
    const result = resolveBotConfig();
    expect(result.config.mechanics).toEqual(BASELINE_BOT_MECHANICS);
    expect(result.config.mode).toBe("human-equivalent");
    expect(result.config.mechanics.buildQueueSlots).toBe(2);
    expect(result.config.mechanics.trainingQueueLimit).toBeNull();
    expect(result.config.engagement.targetClasses).toEqual(["neutral", "bot"]);
    expect(Object.isFrozen(result.config.mechanics)).toBe(true);
    expect(result.config).toEqual(JSON.parse(JSON.stringify(result.config)));
  });

  it.each([1, 2, 10] as const)("development %s only expands three development dimensions", speed => {
    const result = resolveBotConfig({ ruleProfile: `development${speed}` });
    expect(result.config.mechanics).toEqual({ ...BASELINE_BOT_MECHANICS,
      production: speed, construction: speed, recruitment: speed });
    expect(result.config.behavior).toEqual(DEFAULT_BOT_CONFIG.behavior);
    expect(result.config.activity).toEqual(DEFAULT_BOT_CONFIG.activity);
    expect(result.config.randomness).toEqual(DEFAULT_BOT_CONFIG.randomness);
  });

  it("replaces numeric leaves with explicit provenance through every precedence layer", () => {
    const result = resolveBotConfig({
      worldDefaults: { mode: "custom", developmentSpeed: 10, mechanics: { armyMovement: 2 },
        behavior: { aggression: 0.1 }, randomness: { intensity: 0.2 } },
      behaviorTemplate: "raider", ruleProfile: "development2",
      cohortPatch: { developmentSpeed: 10, mechanics: { construction: 3 }, behavior: { aggression: 0.4 } },
      individualPatch: { mechanics: { production: 4 }, behavior: { aggression: 0.7 },
        engagement: { targetClasses: ["neutral"] } },
    });
    expect(result.config.mechanics).toMatchObject({ production: 4, construction: 3, recruitment: 10, armyMovement: 2 });
    expect(result.config.behavior.aggression).toBe(0.7);
    expect(result.config.engagement.targetClasses).toEqual(["neutral"]);
    expect(result.provenance["mechanics.production"]).toBe("individualPatch");
    expect(result.provenance["mechanics.construction"]).toBe("cohortPatch");
    expect(result.provenance["mechanics.armyMovement"]).toBe("worldDefaults");
    expect(result.provenance["behavior.weights.military"]).toBe("behaviorTemplate");
    expect(result.config.randomness.intensity).toBe(0.2);
  });

  it("does not let undefined fields suppress a development preset", () => {
    expect(expandBotDevelopmentPreset({ developmentSpeed: 2, mechanics: { production: undefined } })
      .mechanics?.production).toBe(2);
  });

  it.each(Object.keys(BOT_BEHAVIOR_TEMPLATES))("%s template never grants mechanics or activity", archetype => {
    const result = resolveBotConfig({ behaviorTemplate: archetype as keyof typeof BOT_BEHAVIOR_TEMPLATES });
    expect(result.config.mechanics).toEqual(BASELINE_BOT_MECHANICS);
    expect(result.config.activity).toEqual(DEFAULT_BOT_CONFIG.activity);
    expect(result.config.behavior.archetype).toBe(archetype);
  });

  it("rejects rule profile attempts to modify independent behavior", () => {
    expect(() => resolveBotConfig({ ruleProfile: { behavior: { aggression: 1 } } as never })).toThrow("Rule profiles may only");
  });

  it("has a catalog for every accepted mechanics dimension", () => {
    expect(Object.keys(BOT_MECHANIC_CATALOG).sort()).toEqual(Object.keys(BASELINE_BOT_MECHANICS).sort());
    for (const [key, entry] of Object.entries(BOT_MECHANIC_CATALOG)) {
      for (const value of [entry.min, entry.max, entry.baseline]) {
        expect(botConfigSchema.safeParse({ ...DEFAULT_BOT_CONFIG, mode: "custom",
          mechanics: { ...BASELINE_BOT_MECHANICS, [key]: value } }).success).toBe(true);
      }
    }
  });
});

describe("strict configuration and world restrictions", () => {
  it.each([
    { research: 2 }, { mechanics: { research: 2 } }, { mechanics: { production: Infinity } },
    { mechanics: { production: NaN } }, { mechanics: { buildQueueSlots: 1.2 } },
    { mechanics: { trainingQueueLimit: 0 } }, { mechanics: { absoluteProduction: 2 } },
    { behavior: { weights: { magic: 10 } } }, { engagement: { targetClasses: ["human", "human"] } },
    { mechanics: { production: null } }, { activity: { windows: [{ days: [7], startMinute: 0, endMinute: 1440 }] } },
  ])("rejects malformed or unsupported patch %j", patch => {
    expect(botConfigPatchSchema.safeParse(patch).success).toBe(false);
  });

  it("reports unsupported research and human-equivalent differences at exact fields", () => {
    try {
      resolveBotConfig({ individualPatch: { mechanics: { research: 2 } } as never });
      expect.fail("Research should be rejected");
    } catch (error) {
      expect(error).toBeInstanceOf(BotConfigError);
      expect((error as BotConfigError).issues[0]).toMatchObject({
        path: "mechanics.research", code: "UNSUPPORTED_CAPABILITY", origin: "individualPatch",
      });
    }
    expect(() => resolveBotConfig({ individualPatch: { mechanics: { production: 2 } } }))
      .toThrow("mechanics.production (individualPatch)");
  });

  it("rejects invalid budgets and impossible activity windows", () => {
    expect(() => resolveBotConfig({ individualPatch: { behavior: { spending: { economy: 0.7 } } } })).toThrow("sum to 1");
    expect(() => resolveBotConfig({ individualPatch: { behavior: {
      militaryComposition: { SPEAR: 0, SWORD: 0, AXE: 0, SCOUT: 0, LIGHT_CAV: 0, NOBLE: 0 },
    } } })).toThrow("positive weight");
    expect(() => resolveBotConfig({ individualPatch: { activity: { windows: [] } } })).toThrow("activity window");
    expect(resolveBotConfig({ individualPatch: { activity: { paused: true, windows: [] } } }).config.activity.paused).toBe(true);
    expect(botConfigPatchSchema.safeParse({ activity: { windows: [{ days: [0], startMinute: 100, endMinute: 99 }] } }).success).toBe(false);
  });

  it("rejects world violations without clamping, including inherited values", () => {
    expect(() => resolveBotConfig({ ruleProfile: "development10", worldSpeed: 11 })).toThrow("Combined world");
    expect(() => resolveBotConfig({ ruleProfile: "development2", worldPolicy: { allowedModes: ["human-equivalent"] } })).toThrow("Mode is forbidden");
    expect(() => resolveBotConfig({ ruleProfile: "development2", worldPolicy: { allowedCustomMechanics: [] } })).toThrow("Custom mechanic");
    expect(() => resolveBotConfig({ ruleProfile: "development2", worldPolicy: { mechanicLimits: { production: { max: 1.5 } } } })).toThrow("mechanics.production (ruleProfile)");
    expect(() => resolveBotConfig({ worldPolicy: { mechanicLimits: { trainingQueueLimit: { max: 10 } } } })).toThrow("unbounded");
    expect(() => resolveBotConfig({ worldPolicy: { maxPlanningVillages: 2 } })).toThrow("Planning village");
    expect(() => resolveBotConfig({ worldPolicy: { enabled: false } })).toThrow("disabled");
    expect(() => resolveBotConfig({ worldSpeed: NaN })).toThrow("positive and finite");
    expect(botWorldPolicySchema.safeParse({ mechanicLimits: { production: { min: 2, max: 1 } } }).success).toBe(false);
  });

  it("requires world permission, opt-in and grace for human engagement", () => {
    expect(() => resolveBotConfig({ individualPatch: { engagement: { targetClasses: ["human"] } } })).toThrow("Target class");
    expect(() => resolveBotConfig({ worldPolicy: { allowedTargetClasses: ["human"] },
      individualPatch: { engagement: { targetClasses: ["human"], humanOptInRequired: false, humanGraceHours: 0 } } })).toThrow("opt-in");
    expect(resolveBotConfig({ worldPolicy: { allowedTargetClasses: ["human"] },
      individualPatch: { engagement: { targetClasses: ["human"] } } }).config.engagement.humanOptInRequired).toBe(true);
  });

  it("can immediately inhibit an existing config after policy tightening", () => {
    const existing = resolveBotConfig({ ruleProfile: "development10" });
    const issues = validateBotWorldPolicy(existing.config,
      botWorldPolicySchema.parse({ mechanicLimits: { construction: { max: 2 } } }), 1, existing.provenance);
    expect(issues).toEqual([expect.objectContaining({ path: "mechanics.construction", origin: "ruleProfile" })]);
    expect(existing.config.mechanics.construction).toBe(10);
  });

  it("revisions depend on final values and survive serialization", () => {
    const config = resolveBotConfig({ ruleProfile: "development2" });
    const same = resolveBotConfig({ individualPatch: { mode: "custom", developmentSpeed: 2 } });
    expect(config.revision).toBe(same.revision);
    expect(config.revision).toBe(botConfigRevision(JSON.parse(JSON.stringify(config.config))));
    expect(config.revision).not.toBe(resolveBotConfig().revision);
  });
});

describe("deterministic personality and activity helpers", () => {
  it("rejects unsupported chat controls instead of accepting an inert feature", () => {
    expect(() => resolveBotConfig({ individualPatch: { engagement: { chat: true } } })).toThrow(/chat/i);
    expect(botWorldPolicySchema.safeParse({ allowChat: true }).success).toBe(false);
  });
  it("uses bounded reproducible independent streams", () => {
    const sequence = Array.from({ length: 200 }, (_, i) => botRandom("empire-1", "economy", i));
    expect(sequence).toEqual(Array.from({ length: 200 }, (_, i) => botRandom("empire-1", "economy", i)));
    expect(sequence.every(v => v >= 0 && v < 1)).toBe(true);
    expect(sequence[0]).not.toBe(botRandom("empire-1", "military", 0));
    expect(sequence[0]).not.toBe(botRandom("empire-2", "economy", 0));
    expect(() => botRandom("a", "b", -1)).toThrow();
    expect(() => botRandom("a", "b", 0.5)).toThrow();
  });

  it("samples traits without changing spending, mechanics, or the template", () => {
    const base = BOT_BEHAVIOR_TEMPLATES.raider;
    const sampled = sampleBotPersonality(base, "bot1", 0.25);
    expect(sampled).toEqual(sampleBotPersonality(base, "bot1", 0.25));
    expect(sampled).not.toEqual(sampleBotPersonality(base, "bot2", 0.25));
    expect(sampled.spending).toEqual(base.spending);
    expect(botConfigSchema.safeParse({ ...DEFAULT_BOT_CONFIG, behavior: sampled }).success).toBe(true);
    expect(sampleBotPersonality(base, "bot1", 0)).toEqual(base);
  });

  it("uses UTC windows with an exclusive end and obeys pause", () => {
    const activity = { ...DEFAULT_BOT_CONFIG.activity,
      windows: [{ days: [1], startMinute: 60, endMinute: 120 }] };
    expect(isBotActiveAt(activity, Date.parse("2026-09-28T01:00:00Z"))).toBe(true);
    expect(isBotActiveAt(activity, Date.parse("2026-09-28T02:00:00Z"))).toBe(false);
    expect(isBotActiveAt(activity, Date.parse("2026-09-29T01:00:00Z"))).toBe(false);
    expect(isBotActiveAt({ ...activity, paused: true }, Date.parse("2026-09-28T01:00:00Z"))).toBe(false);
    expect(botDecisionDelayMs(90, 0, "a", 0)).toBe(90000);
    expect(botDecisionDelayMs(90, 0.25, "a", 0)).toBeGreaterThanOrEqual(67500);
    expect(botDecisionDelayMs(90, 0.25, "a", 0)).toBeLessThanOrEqual(112500);
  });
});
