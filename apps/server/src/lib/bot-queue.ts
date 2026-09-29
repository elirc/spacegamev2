import { createHash } from "node:crypto";
import { Queue } from "bullmq";
import { redisConnection } from "./redis";
import type { BotDecisionJob } from "../bots/types";

const namespace = process.env.QUEUE_NAMESPACE;
if (namespace && !/^[a-zA-Z0-9_-]{1,100}$/.test(namespace)) {
  throw new Error("QUEUE_NAMESPACE must contain 1-100 letters, digits, underscores or hyphens");
}
export const BOT_QUEUE = namespace ? `${namespace}_bots` : "bots";
export const botJobId = (job: BotDecisionJob) => `decision_${createHash("sha256")
  .update(`${job.botId}:${job.decisionSequence}:${job.leaseToken}`).digest("hex")}`;

let queue: Queue<BotDecisionJob> | undefined;
export function getBotQueue(): Queue<BotDecisionJob> {
  return queue ??= new Queue<BotDecisionJob>(BOT_QUEUE, {
    connection: redisConnection,
    defaultJobOptions: { attempts: 1, removeOnComplete: 500, removeOnFail: 1000 },
  });
}
export async function scheduleBotDecision(job: BotDecisionJob): Promise<void> {
  await getBotQueue().add("bot.decide", job, { jobId: botJobId(job) });
}
export async function closeBotQueue(): Promise<void> {
  await queue?.close();
  queue = undefined;
}
