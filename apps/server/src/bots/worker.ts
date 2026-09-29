import { Worker } from "bullmq";
import { Prisma } from "@prisma/client";
import { botConfigSchema } from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { BOT_QUEUE } from "../lib/bot-queue";
import { redisConnection } from "../lib/redis";
import { executeBotAction } from "../services/actions";
import { observeBot } from "./observe";
import { planBot } from "./planner";
import { parseWorldBotSettings } from "./config";
import { activeAt, BOT_DECISION_BUDGET_MS, BOT_LEASE_MS, nextActiveAt, nextDecisionTime } from "./bot-runtime";
import type { BotDecisionJob, BotPlan, BotState, PendingBotDecision } from "./types";

const json = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const objectState = (state: Prisma.JsonValue): BotState =>
  state && !Array.isArray(state) && typeof state === "object" ? state as BotState : {};

/** Also used by replay tests; queue delivery itself carries no authority. */
export async function processBotDecision(job: BotDecisionJob): Promise<void> {
  const started = Date.now();
  const bot = await prisma.botController.findUnique({ where: { id: job.botId }, include: { world: true } });
  if (!bot || bot.status !== "ACTIVE" || bot.leaseToken !== job.leaseToken ||
      bot.decisionSequence !== job.decisionSequence || !bot.leaseUntil || bot.leaseUntil.getTime() <= started) return;
  const fence = () => ({ id: bot.id, status: "ACTIVE", leaseToken: job.leaseToken,
    decisionSequence: job.decisionSequence, configVersion: bot.configVersion, leaseUntil: { gt: new Date() } });
  const defer = async (at: Date, error?: string) => {
    await prisma.botController.updateMany({ where: fence(), data: {
      // Keep token + sequence: the next lease resumes the saved plan and receipts.
      leaseUntil: null, nextDecisionAt: at,
      ...(error ? { failureCount: { increment: 1 }, lastError: error.slice(0, 1000) } : {}),
    } });
  };
  try {
    const global = await prisma.botGlobalSettings.findUnique({ where: { id: "global" } });
    const settings = parseWorldBotSettings(bot.world.botSettings);
    if (!global?.enabled || bot.world.status === "ARCHIVED" || !settings.enabled || !settings.policy.enabled) {
      await defer(new Date(Date.now() + 60_000));
      return;
    }
    const config = botConfigSchema.parse(bot.effectiveConfig);
    if (!activeAt(config, new Date())) {
      await defer(config.activity.paused ? new Date(Date.now() + 3_600_000) : nextActiveAt(config, new Date()));
      return;
    }
    const state = { ...objectState(bot.state) };
    let pending = state.pendingDecision as unknown as PendingBotDecision | undefined;
    delete state.pendingDecision;
    if (pending && (pending.sequence !== job.decisionSequence || pending.configVersion !== bot.configVersion)) {
      // A config/lifecycle edit invalidates uncommitted intentions, never an existing receipt.
      await prisma.botController.updateMany({ where: fence(), data: {
        state: json(state), leaseToken: null, leaseUntil: null,
        nextDecisionAt: nextDecisionTime(config, bot.seed, bot.decisionSequence, new Date()),
      } });
      return;
    }
    if (!pending) {
      const observation = await observeBot(bot);
      const plan: BotPlan = await planBot(observation, config, state, bot.decisionSequence);
      if (Date.now() - started >= BOT_DECISION_BUDGET_MS) {
        await defer(nextDecisionTime(config, bot.seed, bot.decisionSequence, new Date(), { failureCount: 1 }), "Observation/planning exceeded decision budget");
        return;
      }
      pending = {
        sequence: job.decisionSequence, configVersion: bot.configVersion,
        intents: plan.intents.slice(0, config.activity.maxActionsPerDecision), nextState: plan.state,
        ...(plan.nextDecisionAt ? { nextDecisionAt: new Date(plan.nextDecisionAt).toISOString() } : {}),
        ...(plan.waitReason ? { waitReason: plan.waitReason.slice(0, 1000) } : {}),
      };
      const saved = await prisma.botController.updateMany({ where: fence(), data: {
        state: json({ ...state, pendingDecision: pending }), leaseUntil: new Date(Date.now() + BOT_LEASE_MS),
      } });
      if (saved.count !== 1) return;
    }
    for (let actionIndex = 0; actionIndex < pending.intents.length; actionIndex++) {
      if (Date.now() - started >= BOT_DECISION_BUDGET_MS) {
        await defer(nextDecisionTime(config, bot.seed, bot.decisionSequence, new Date()));
        return;
      }
      const renewed = await prisma.botController.updateMany({ where: fence(), data: { leaseUntil: new Date(Date.now() + BOT_LEASE_MS) } });
      if (renewed.count !== 1) return;
      // The dispatcher atomically checks this fence + gates and inserts the unique receipt.
      // Retrying starts at index zero deliberately: completed/rejected receipts are replayed.
      await executeBotAction({ ...job, actionIndex, intent: pending.intents[actionIndex], configVersion: pending.configVersion });
    }
    const nextState = { ...pending.nextState };
    delete nextState.pendingDecision;
    const plannedNext = nextDecisionTime(config, bot.seed, bot.decisionSequence, new Date(), {
      requestedAt: pending.nextDecisionAt, idle: pending.intents.length === 0,
    });
    await gameTx(async tx => {
      // Serialize the consume with event delivery. Events arriving after this lock
      // is released see an idle controller and advance nextDecisionAt directly.
      const [current] = await tx.$queryRaw<{ wakeRequestedAt: Date | null }[]>(Prisma.sql`
        SELECT "wakeRequestedAt" FROM "BotController"
        WHERE id = ${bot.id} AND status = 'ACTIVE' AND "leaseToken" = ${job.leaseToken}
          AND "decisionSequence" = ${job.decisionSequence} AND "configVersion" = ${bot.configVersion}
          AND "leaseUntil" > ${new Date()}
        FOR UPDATE
      `);
      if (!current) return;
      const wake = current.wakeRequestedAt && nextActiveAt(config,
        new Date(Math.max(Date.now(), current.wakeRequestedAt.getTime())));
      const saved = await tx.botController.updateMany({ where: fence(), data: {
        state: json(nextState), leaseToken: null, leaseUntil: null, failureCount: 0,
        lastError: null, lastDecisionAt: new Date(),
        nextDecisionAt: wake && wake < plannedNext ? wake : plannedNext,
      } });
      if (saved.count === 1) await tx.$executeRaw(Prisma.sql`
        UPDATE "BotController" SET "wakeRequestedAt" = NULL WHERE id = ${bot.id}
      `);
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const delay = Math.min(3_600_000, 15_000 * 2 ** Math.min(8, bot.failureCount + 1));
    // A single broken controller cannot take down the worker or replay completed actions.
    await defer(new Date(Date.now() + delay), message);
    console.error(`bot decision ${bot.id}/${job.decisionSequence} failed: ${message}`);
  }
}

export function startBotWorkers(options: { concurrency?: number } = {}) {
  const worker = new Worker<BotDecisionJob>(BOT_QUEUE, async job => {
    if (job.name !== "bot.decide") throw new Error(`Unknown bot job: ${job.name}`);
    await processBotDecision(job.data);
  }, {
    connection: redisConnection,
    concurrency: Math.max(1, Math.min(8, options.concurrency ?? 2)),
    limiter: { max: 32, duration: 1000 },
  });
  worker.on("failed", (job, error) => console.error(`bot job ${job?.id} failed`, error));
  worker.on("error", error => console.error("bot worker error", error));
  return worker;
}
