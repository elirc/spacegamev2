import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { BotController } from "@prisma/client";
import { z } from "zod";
import { BOT_BEHAVIOR_TEMPLATES, BOT_RULE_PROFILES, BOT_MECHANIC_CATALOG, DEFAULT_BOT_CONFIG,
  BotConfigError, botConfigPatchSchema, botConfigSchema, botConfigRevision, resolveBotConfig } from "@warband/shared";
import { gameTx as gameplayTx, prisma, type Tx } from "../lib/prisma";
import { authenticate, requireAdmin } from "../plugins/auth";
import { GameError } from "../services/economy";
import { assignmentFromBot, jsonValue, parseWorldBotSettings, resolveStoredBotConfig, worldBotSettingsSchema } from "../bots/config";
import { auditBot, previewSpawn, spawnBots, spawnBotsSchema, reconfigureBotInTx, setBotStatusInTx, sampleEffectiveConfig, previewBotRemovalInTx, removeBotInTx } from "../bots/lifecycle";
import { parse, sendError } from "./helpers";
import { readCampaigns } from "../bots/capabilities/campaigns";
import type { BotState } from "../bots/types";

const uuid = z.string().uuid();
// Operator batches can settle 500 empires atomically. Ordinary gameplay retains
// its shorter transaction timeout; the administrative batch remains bounded.
const gameTx = <T>(operation: (tx: Tx) => Promise<T>) => gameplayTx(operation, { timeout: 120_000 });
const worldQuery = z.object({ worldId: uuid }).strict();
const paging = { limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(100000).default(0) };
const assignment = z.object({ behaviorProfileId: uuid.nullable().optional(), ruleProfileId: uuid.nullable().optional(),
  cohortId: uuid.nullable().optional(), config: botConfigPatchSchema.optional() }).strict();
const versionedBots = z.array(z.object({ id: uuid, expectedVersion: z.number().int().positive() }).strict()).min(1).max(500)
  .refine(rows => new Set(rows.map(row => row.id)).size === rows.length, "Duplicate bot IDs");
const status = z.enum(["ACTIVE", "PAUSED", "RETIRED"]);
const configInput = z.object({ worldId: uuid, expectedVersion: z.number().int().positive(), assignment }).strict();
const settingsInput = z.object({ settings: worldBotSettingsSchema, expectedRevision: z.string().optional() }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof BotConfigError) return reply.code(400).send({ code: "INVALID_CONFIG", message: error.message, issues: error.issues });
  if (error instanceof z.ZodError) return reply.code(400).send({ code: "VALIDATION", message: error.message, issues: error.issues });
  const code = (error as { code?: string })?.code;
  if (code === "P2025") return reply.code(404).send({ code: "NOT_FOUND", message: "Record not found" });
  if (code === "P2002") return reply.code(409).send({ code: "CONFLICT", message: "Name or version already exists" });
  return sendError(reply, error);
}
const publicBot = ({ leaseToken: _token, ...bot }: BotController) => bot;
async function lockWorld(tx: Tx, worldId: string) {
  await tx.$queryRaw`SELECT id FROM "World" WHERE id = ${worldId} FOR UPDATE`;
  return tx.world.findUniqueOrThrow({ where: { id: worldId } });
}
async function loadBot(tx: Tx, worldId: string, id: string, expectedVersion?: number) {
  const bot = await tx.botController.findUniqueOrThrow({ where: { id }, include: { player: { select: { user: { select: { accountKind: true } } } } } });
  if (bot.worldId !== worldId) throw new GameError("NOT_FOUND", "Bot does not belong to this world");
  if (bot.player.user.accountKind !== "COMPUTER") throw new GameError("FORBIDDEN", "Human players cannot be controlled as bots");
  if (expectedVersion !== undefined && bot.configVersion !== expectedVersion) throw new GameError("CONFIG_CONFLICT", "Configuration changed; refresh the preview");
  const { player: _player, ...record } = bot;
  return record;
}
async function boundedBots(tx: Tx, where: { worldId: string; cohortId?: string }) {
  // Retired/removed assets already use ordinary rules and no longer inherit
  // mechanical edits. Resuming retirement resolves the then-current assignment.
  const bots = await tx.botController.findMany({ where: { ...where, status: { notIn: ["RETIRED", "REMOVED"] } }, orderBy: { id: "asc" }, take: 501 });
  if (bots.length > 500) throw new GameError("BATCH_LIMIT", "At most 500 affected bots may be changed in one transaction");
  for (const bot of bots) await loadBot(tx, where.worldId, bot.id);
  return bots;
}
async function refreshBots(tx: Tx, bots: BotController[], adminId: string) {
  // Validate the whole proposed inheritance graph before settling or applying any bot.
  for (const bot of bots) await resolveStoredBotConfig(tx, bot.worldId, assignmentFromBot(bot));
  for (const bot of bots) await reconfigureBotInTx(tx, bot.id, {}, bot.configVersion, adminId);
}
async function validateProfile(tx: Tx, worldId: string, kind: string, config: z.infer<typeof botConfigPatchSchema>) {
  const keys = Object.keys(config);
  if (kind === "BEHAVIOR" && keys.some(key => key !== "behavior")) throw new GameError("VALIDATION", "Behavior profiles only contain behavior");
  if (kind === "RULES" && keys.some(key => !["mode", "mechanics", "developmentSpeed"].includes(key))) throw new GameError("VALIDATION", "Rule profiles only contain mode and mechanics");
  const world = await tx.world.findUniqueOrThrow({ where: { id: worldId } });
  const settings = parseWorldBotSettings(world.botSettings);
  return resolveBotConfig({ worldDefaults: settings.defaults, worldPolicy: settings.policy, worldSpeed: world.speed,
    ...(kind === "BEHAVIOR" ? { behaviorTemplate: config.behavior } : { ruleProfile: config }) });
}

export function adminBotRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);
  app.addHook("preHandler", requireAdmin);
  app.get("/admin/session", async req => ({ role: "ADMIN", userId: req.userId }));
  app.get("/admin/bots/catalog", async () => ({ archetypes: BOT_BEHAVIOR_TEMPLATES, rulePresets: BOT_RULE_PROFILES,
    mechanics: BOT_MECHANIC_CATALOG, defaults: DEFAULT_BOT_CONFIG, unsupported: ["research", "absolute rates", "bot chat"],
    developmentSpeedDimensions: ["production", "construction", "recruitment"] }));
  app.get("/admin/bots/global", async () => ({ enabled: (await prisma.botGlobalSettings.findUnique({ where: { id: "global" } }))?.enabled ?? false }));
  app.patch("/admin/bots/global", async (req, reply) => {
    try {
      const body = parse(z.object({ enabled: z.boolean() }).strict(), req.body);
      return await gameTx(async tx => {
        const before = await tx.botGlobalSettings.findUnique({ where: { id: "global" } });
        const settings = await tx.botGlobalSettings.upsert({ where: { id: "global" }, create: body, update: body });
        await auditBot(tx, req.userId, "bot.global", { before: before?.enabled ?? false, after: body.enabled });
        return { enabled: settings.enabled };
      });
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { worldId: string } }>("/admin/worlds/:worldId/bots", async (req, reply) => {
    try {
      const world = await prisma.world.findUniqueOrThrow({ where: { id: parse(uuid, req.params.worldId) } });
      const settings = parseWorldBotSettings(world.botSettings);
      return { worldId: world.id, settings, revision: digest(settings) };
    } catch (error) { return fail(reply, error); }
  });
  for (const preview of [true, false]) {
    app.route<{ Params: { worldId: string } }>({ method: preview ? "POST" : "PATCH", url: `/admin/worlds/:worldId/bots${preview ? "/preview" : ""}`,
      handler: async (req, reply) => {
        try {
          const worldId = parse(uuid, req.params.worldId), body = parse(settingsInput, req.body);
          // Preview rollback uses a private sentinel, so it exercises the same graph as apply.
          const sentinel = { result: null as unknown };
          try {
            return await gameTx(async tx => {
              const world = await lockWorld(tx, worldId), before = parseWorldBotSettings(world.botSettings);
              if (body.expectedRevision && digest(before) !== body.expectedRevision) throw new GameError("CONFIG_CONFLICT", "World settings changed");
              const bots = await boundedBots(tx, { worldId });
              resolveBotConfig({ worldDefaults: body.settings.defaults, worldPolicy: body.settings.policy, worldSpeed: world.speed });
              if (bots.filter(bot => bot.status !== "RETIRED").length > body.settings.policy.maxBots) throw new GameError("BOT_LIMIT", "Population exceeds proposed maximum");
              await tx.world.update({ where: { id: worldId }, data: { botSettings: jsonValue(body.settings) } });
              const impacts = [];
              for (const bot of bots) impacts.push({ botId: bot.id, expectedVersion: bot.configVersion,
                effective: sampleEffectiveConfig(await resolveStoredBotConfig(tx, worldId, assignmentFromBot(bot)), bot.seed) });
              const result = { worldId, settings: body.settings, revision: digest(body.settings), affectedCount: bots.length, impacts };
              if (preview) { sentinel.result = result; throw sentinel; }
              await refreshBots(tx, bots, req.userId);
              await auditBot(tx, req.userId, "bot.world-settings", { worldId, before, after: body.settings, botIds: bots.map(bot => bot.id) });
              return result;
            });
          } catch (error) { if (error === sentinel) return sentinel.result; throw error; }
        } catch (error) { return fail(reply, error); }
      } });
  }
  app.get("/admin/bots", async (req, reply) => {
    try {
      const q = parse(z.object({ worldId: uuid, status: z.enum(["ACTIVE", "PAUSED", "RETIRED", "REMOVED", "DEFEATED", "ERROR"]).optional(), ...paging }).strict(), req.query);
      const where = { worldId: q.worldId, ...(q.status ? { status: q.status } : {}) };
      const [bots, total] = await Promise.all([prisma.botController.findMany({ where, take: q.limit, skip: q.offset, orderBy: { id: "asc" },
        include: { player: { select: { name: true, points: true, _count: { select: { villages: true } } } } } }), prisma.botController.count({ where })]);
      return { bots: bots.map(publicBot), total };
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string } }>("/admin/bots/:id", async (req, reply) => {
    try {
      const q = parse(worldQuery, req.query), bot = await loadBot(prisma, q.worldId, parse(uuid, req.params.id));
      const inactive = ["RETIRED", "REMOVED"].includes(bot.status);
      const stored = inactive ? botConfigSchema.parse(bot.effectiveConfig) : null;
      const [effective, recentActions] = await Promise.all([stored ? Promise.resolve({ config: stored,
        revision: botConfigRevision(stored), provenance: { mode: "retained-asset-baseline", ...Object.fromEntries(Object.keys(DEFAULT_BOT_CONFIG.mechanics).map(key => [`mechanics.${key}`, "retained-asset-baseline"])) } }) : resolveStoredBotConfig(prisma, q.worldId, assignmentFromBot(bot)),
        prisma.botAction.findMany({ where: { botId: bot.id }, orderBy: { createdAt: "desc" }, take: 50 })]);
      const campaigns = readCampaigns(bot.state as BotState).map(campaign => ({ id: `${bot.id}:${campaign.targetId}`, botId: bot.id,
        targetVillageId: campaign.targetId, state: campaign.stage, updatedAt: campaign.updatedAt,
        commitments: { originVillageId: campaign.originId, targetPlayerId: campaign.targetPlayerId, lastReportId: campaign.lastReportId } }));
      return { bot: publicBot(bot), effective: inactive ? effective : sampleEffectiveConfig(effective, bot.seed), recentActions, campaigns };
    } catch (error) { return fail(reply, error); }
  });
  app.post("/admin/bots/preview", async (req, reply) => { try { return await previewSpawn(parse(spawnBotsSchema, req.body)); } catch (error) { return fail(reply, error); } });
  app.post("/admin/bots/spawn", async (req, reply) => { try { return reply.code(201).send(await spawnBots(parse(spawnBotsSchema, req.body), req.userId)); } catch (error) { return fail(reply, error); } });
  for (const preview of [true, false]) app.route<{ Params: { id: string } }>({ method: preview ? "POST" : "PATCH", url: `/admin/bots/:id/config${preview ? "/preview" : ""}`,
    handler: async (req, reply) => {
      try {
        const body = parse(configInput, req.body), id = parse(uuid, req.params.id);
        return await gameTx(async tx => {
          await lockWorld(tx, body.worldId);
          const bot = await loadBot(tx, body.worldId, id, body.expectedVersion);
          const next = { ...assignmentFromBot(bot), ...body.assignment };
          const effective = sampleEffectiveConfig(await resolveStoredBotConfig(tx, body.worldId, next), bot.seed);
          if (preview) return { botId: id, expectedVersion: bot.configVersion, before: bot.effectiveConfig, effective,
            appliesOnResume: bot.status === "RETIRED" };
          const updated = await reconfigureBotInTx(tx, id, next, body.expectedVersion, req.userId);
          const current = botConfigSchema.parse(updated.effectiveConfig);
          return { bot: publicBot(updated), effective: bot.status === "RETIRED" ? { config: current, revision: botConfigRevision(current),
            provenance: { mode: "retained-asset-baseline", ...Object.fromEntries(Object.keys(current.mechanics).map(key => [`mechanics.${key}`, "retained-asset-baseline"])) } } : effective,
            ...(bot.status === "RETIRED" ? { plannedResume: effective } : {}) };
        });
      } catch (error) { return fail(reply, error); }
    } });
  app.post<{ Params: { id: string } }>("/admin/bots/:id/status", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, status }).strict(), req.body), id = parse(uuid, req.params.id);
      return await gameTx(async tx => { await lockWorld(tx, body.worldId); await loadBot(tx, body.worldId, id);
        return { bot: publicBot(await setBotStatusInTx(tx, id, body.status, req.userId)) }; });
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string } }>("/admin/bots/:id/history", async (req, reply) => {
    try {
      const q = parse(z.object({ worldId: uuid, ...paging }).strict(), req.query), id = parse(uuid, req.params.id);
      await loadBot(prisma, q.worldId, id);
      const where = { action: "bot.reconfigure", details: { path: ["botId"], equals: id } };
      return { history: await prisma.adminAuditLog.findMany({ where, take: q.limit, skip: q.offset, orderBy: { createdAt: "desc" } }), total: await prisma.adminAuditLog.count({ where }) };
    } catch (error) { return fail(reply, error); }
  });
  app.post<{ Params: { id: string } }>("/admin/bots/:id/config/rollback", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, expectedVersion: z.number().int().positive(), auditId: uuid }).strict(), req.body), id = parse(uuid, req.params.id);
      return await gameTx(async tx => {
        await lockWorld(tx, body.worldId);
        await loadBot(tx, body.worldId, id, body.expectedVersion);
        const audit = await tx.adminAuditLog.findUniqueOrThrow({ where: { id: body.auditId } });
        const detail = z.object({ botId: uuid, before: z.object({ assignment }) }).passthrough().parse(audit.details);
        if (audit.action !== "bot.reconfigure" || detail.botId !== id) throw new GameError("VALIDATION", "Audit record is not configuration history for this bot");
        const bot = await reconfigureBotInTx(tx, id, detail.before.assignment, body.expectedVersion, req.userId);
        await auditBot(tx, req.userId, "bot.rollback", { botId: id, auditId: audit.id, version: bot.configVersion });
        return { bot: publicBot(bot) };
      });
    } catch (error) { return fail(reply, error); }
  });
  app.post("/admin/bots/bulk/status", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, botIds: z.array(uuid).min(1).max(500).refine(ids => new Set(ids).size === ids.length, "Duplicate bot IDs"), status }).strict(), req.body);
      return await gameTx(async tx => {
        await lockWorld(tx, body.worldId);
        for (const id of [...body.botIds].sort()) await loadBot(tx, body.worldId, id);
        const bots = [];
        for (const id of [...body.botIds].sort()) bots.push(publicBot(await setBotStatusInTx(tx, id, body.status, req.userId)));
        return { bots };
      });
    } catch (error) { return fail(reply, error); }
  });
  app.post("/admin/bots/bulk/config", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, bots: versionedBots, assignment }).strict(), req.body);
      return await gameTx(async tx => {
        await lockWorld(tx, body.worldId);
        const bots = [];
        for (const row of [...body.bots].sort((a, b) => a.id.localeCompare(b.id))) {
          const bot = await loadBot(tx, body.worldId, row.id, row.expectedVersion);
          bots.push(publicBot(await reconfigureBotInTx(tx, row.id, { ...assignmentFromBot(bot), ...body.assignment }, row.expectedVersion, req.userId)));
        }
        return { bots };
      });
    } catch (error) { return fail(reply, error); }
  });
  app.post<{ Params: { id: string } }>("/admin/bots/:id/retirement/preview", async (req, reply) => {
    try {
      const body = parse(worldQuery, req.body), bot = await loadBot(prisma, body.worldId, parse(uuid, req.params.id));
      return { botId: bot.id, status: "RETIRED", villageCount: await prisma.village.count({ where: { playerId: bot.playerId } }),
        decisionsStop: true, assetsRemain: true, committedGameplayContinues: true, historicalRecordsRemain: true,
        futureRules: "ordinary-human-baseline", resumption: "current-assigned-configuration" };
    } catch (error) { return fail(reply, error); }
  });

  for (const preview of [true, false]) app.post<{ Params: { id: string } }>(`/admin/bots/:id/removal${preview ? "/preview" : ""}`, async (req, reply) => {
    try {
      const body = parse(preview ? worldQuery : z.object({ worldId: uuid, expectedVersion: z.number().int().positive(),
        confirmationToken: z.string().regex(/^[a-f0-9]{64}$/), confirm: z.literal(true) }).strict(), req.body);
      const id = parse(uuid, req.params.id);
      return await gameTx(async tx => {
        await lockWorld(tx, body.worldId); await loadBot(tx, body.worldId, id);
        if (preview) return previewBotRemovalInTx(tx, id);
        const confirmed = z.object({ expectedVersion: z.number().int().positive(), confirmationToken: z.string() }).parse(req.body);
        return { bot: publicBot(await removeBotInTx(tx, id, confirmed.expectedVersion, confirmed.confirmationToken, req.userId)) };
      });
    } catch (error) { return fail(reply, error); }
  });

  app.get("/admin/bot-profiles", async (req, reply) => {
    try {
      const q = parse(z.object({ kind: z.enum(["BEHAVIOR", "RULES"]).optional(), ...paging }).strict(), req.query);
      const where = q.kind ? { kind: q.kind } : {};
      const [profiles, total] = await Promise.all([prisma.botProfile.findMany({ where, take: q.limit, skip: q.offset, orderBy: [{ name: "asc" }, { version: "desc" }] }), prisma.botProfile.count({ where })]);
      return { profiles, total };
    } catch (error) { return fail(reply, error); }
  });
  app.post("/admin/bot-profiles", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, name: z.string().trim().min(1).max(80), kind: z.enum(["BEHAVIOR", "RULES"]), config: botConfigPatchSchema }).strict(), req.body);
      const profile = await gameTx(async tx => {
        await validateProfile(tx, body.worldId, body.kind, body.config);
        const created = await tx.botProfile.create({ data: { name: body.name, kind: body.kind, config: jsonValue(body.config), version: 1, createdBy: req.userId } });
        await auditBot(tx, req.userId, "bot.profile.create", { profile: created, validationWorldId: body.worldId });
        return created;
      });
      return reply.code(201).send({ profile });
    } catch (error) { return fail(reply, error); }
  });
  app.post<{ Params: { id: string } }>("/admin/bot-profiles/:id/clone", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, name: z.string().trim().min(1).max(80) }).strict(), req.body), id = parse(uuid, req.params.id);
      const profile = await gameTx(async tx => {
        const source = await tx.botProfile.findUniqueOrThrow({ where: { id } });
        await validateProfile(tx, body.worldId, source.kind, botConfigPatchSchema.parse(source.config));
        const clone = await tx.botProfile.create({ data: { name: body.name, kind: source.kind, version: 1, config: jsonValue(source.config), previousVersionId: source.id, createdBy: req.userId } });
        await auditBot(tx, req.userId, "bot.profile.clone", { sourceId: id, profile: clone }); return clone;
      });
      return reply.code(201).send({ profile });
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string } }>("/admin/bot-profiles/:id/versions", async (req, reply) => {
    try {
      const q = parse(z.object(paging).strict(), req.query), source = await prisma.botProfile.findUniqueOrThrow({ where: { id: parse(uuid, req.params.id) } });
      const where = { name: source.name, kind: source.kind };
      return { profiles: await prisma.botProfile.findMany({ where, take: q.limit, skip: q.offset, orderBy: { version: "desc" } }), total: await prisma.botProfile.count({ where }) };
    } catch (error) { return fail(reply, error); }
  });
  for (const operation of ["versions", "impact", "rollback"] as const) app.post<{ Params: { id: string } }>(`/admin/bot-profiles/:id/${operation}`, async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, config: botConfigPatchSchema.optional(), targetVersionId: uuid.optional(), apply: versionedBots.optional() }).strict(), req.body);
      const id = parse(uuid, req.params.id);
      return await gameTx(async tx => {
        await lockWorld(tx, body.worldId);
        await tx.$queryRaw`SELECT id FROM "BotProfile" WHERE id = ${id} FOR UPDATE`;
        const source = await tx.botProfile.findUniqueOrThrow({ where: { id } });
        let config = body.config ?? botConfigPatchSchema.parse(source.config);
        if (operation === "rollback") {
          if (!body.targetVersionId || body.config) throw new GameError("VALIDATION", "Rollback requires targetVersionId and no config");
          const target = await tx.botProfile.findUniqueOrThrow({ where: { id: body.targetVersionId } });
          if (target.name !== source.name || target.kind !== source.kind) throw new GameError("VALIDATION", "Rollback target must be in the same profile history");
          config = botConfigPatchSchema.parse(target.config);
        }
        const effective = await validateProfile(tx, body.worldId, source.kind, config);
        const latest = await tx.botProfile.findFirstOrThrow({ where: { name: source.name, kind: source.kind }, orderBy: { version: "desc" } });
        if (operation !== "impact" && latest.id !== source.id) throw new GameError("CONFIG_CONFLICT", "Create a version from the latest profile");
        const targets = [];
        for (const row of [...(body.apply ?? [])].sort((a, b) => a.id.localeCompare(b.id))) targets.push(await loadBot(tx, body.worldId, row.id, row.expectedVersion));
        // Immutable records are created only on apply. Preview evaluates the proposed profile layer directly.
        if (operation === "impact") {
          const impacts = [];
          for (const bot of targets) {
            const world = await tx.world.findUniqueOrThrow({ where: { id: body.worldId } }), settings = parseWorldBotSettings(world.botSettings);
            const behavior = bot.behaviorProfileId ? await tx.botProfile.findUniqueOrThrow({ where: { id: bot.behaviorProfileId } }) : null;
            const rules = bot.ruleProfileId ? await tx.botProfile.findUniqueOrThrow({ where: { id: bot.ruleProfileId } }) : null;
            const cohort = bot.cohortId ? await tx.botCohort.findUniqueOrThrow({ where: { id: bot.cohortId } }) : null;
            impacts.push({ botId: bot.id, expectedVersion: bot.configVersion, effective: sampleEffectiveConfig(resolveBotConfig({ worldDefaults: settings.defaults, worldPolicy: settings.policy, worldSpeed: world.speed,
              behaviorTemplate: source.kind === "BEHAVIOR" ? config.behavior : behavior ? botConfigPatchSchema.parse(behavior.config).behavior : undefined,
              ruleProfile: source.kind === "RULES" ? config : rules ? botConfigPatchSchema.parse(rules.config) : undefined,
              cohortPatch: cohort ? botConfigPatchSchema.parse(cohort.config) : undefined, individualPatch: botConfigPatchSchema.parse(bot.config) }), bot.seed) });
          }
          return { effective, impacts, affectedCount: impacts.length };
        }
        const profile = await tx.botProfile.create({ data: { name: source.name, kind: source.kind, version: source.version + 1,
          config: jsonValue(config), previousVersionId: source.id, createdBy: req.userId } });
        for (const bot of targets) await reconfigureBotInTx(tx, bot.id, { [source.kind === "BEHAVIOR" ? "behaviorProfileId" : "ruleProfileId"]: profile.id }, bot.configVersion, req.userId);
        await auditBot(tx, req.userId, `bot.profile.${operation}`, { sourceId: id, profile, rollbackTargetId: body.targetVersionId, appliedBotIds: targets.map(bot => bot.id) });
        return { profile, appliedBotIds: targets.map(bot => bot.id) };
      });
    } catch (error) { return fail(reply, error); }
  });
  app.get("/admin/bot-cohorts", async (req, reply) => {
    try {
      const q = parse(z.object({ worldId: uuid, ...paging }).strict(), req.query), where = { worldId: q.worldId };
      const cohorts = await prisma.botCohort.findMany({ where, take: q.limit, skip: q.offset, orderBy: { name: "asc" } });
      return { cohorts: cohorts.map(cohort => ({ ...cohort, revision: digest(cohort.config) })), total: await prisma.botCohort.count({ where }) };
    } catch (error) { return fail(reply, error); }
  });
  app.post("/admin/bot-cohorts", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, name: z.string().trim().min(1).max(80), config: botConfigPatchSchema }).strict(), req.body);
      const cohort = await gameTx(async tx => {
        const world = await lockWorld(tx, body.worldId), settings = parseWorldBotSettings(world.botSettings);
        resolveBotConfig({ worldDefaults: settings.defaults, worldPolicy: settings.policy, worldSpeed: world.speed, cohortPatch: body.config });
        const cohort = await tx.botCohort.create({ data: { ...body, config: jsonValue(body.config) } });
        await auditBot(tx, req.userId, "bot.cohort.create", { cohort }); return cohort;
      });
      return reply.code(201).send({ cohort });
    } catch (error) { return fail(reply, error); }
  });
  app.patch<{ Params: { id: string } }>("/admin/bot-cohorts/:id", async (req, reply) => {
    try {
      const body = parse(z.object({ worldId: uuid, name: z.string().trim().min(1).max(80).optional(), config: botConfigPatchSchema,
        expectedRevision: z.string().optional() }).strict(), req.body), id = parse(uuid, req.params.id);
      return await gameTx(async tx => {
        const world = await lockWorld(tx, body.worldId), settings = parseWorldBotSettings(world.botSettings);
        const before = await tx.botCohort.findUniqueOrThrow({ where: { id } });
        if (before.worldId !== body.worldId) throw new GameError("NOT_FOUND", "Cohort does not belong to this world");
        if (body.expectedRevision && digest(before.config) !== body.expectedRevision) throw new GameError("CONFIG_CONFLICT", "Cohort changed");
        resolveBotConfig({ worldDefaults: settings.defaults, worldPolicy: settings.policy, worldSpeed: world.speed, cohortPatch: body.config });
        const bots = await boundedBots(tx, { worldId: body.worldId, cohortId: id });
        const cohort = await tx.botCohort.update({ where: { id }, data: { name: body.name, config: jsonValue(body.config) } });
        await refreshBots(tx, bots, req.userId);
        await auditBot(tx, req.userId, "bot.cohort.update", { before, after: cohort, botIds: bots.map(bot => bot.id) });
        return { cohort, revision: digest(cohort.config), affectedCount: bots.length };
      });
    } catch (error) { return fail(reply, error); }
  });
}
