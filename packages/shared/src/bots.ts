import type { BotActivity, BotBehavior } from "./bot-types";

/** Stateless deterministic streams: adding draws to one purpose does not perturb other purposes. */
export function botRandom(seed: string, stream: string, index: number): number {
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError("Random index must be a nonnegative safe integer");
  let hash = 2166136261;
  const key = JSON.stringify([seed, stream, index]);
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619) >>> 0;
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x7feb352d);
  hash ^= hash >>> 15;
  hash = Math.imul(hash, 0x846ca68b);
  hash ^= hash >>> 16;
  return (hash >>> 0) / 4294967296;
}

export function sampleBotPersonality(base: BotBehavior, seed: string, variation = 0.1): BotBehavior {
  if (!Number.isFinite(variation) || variation < 0 || variation > 0.25) throw new RangeError("Personality variation must be in [0, 0.25]");
  const result = { ...base, spending: { ...base.spending }, weights: { ...base.weights },
    militaryComposition: { ...base.militaryComposition } };
  for (const trait of ["aggression", "economyFocus", "riskTolerance", "cooperation", "expansion", "retaliation",
    "patience", "logisticsPreference", "resourceBalancing", "infrastructurePreference", "offensePreference", "defensePreference"] as const)
    result[trait] = Math.max(0, Math.min(1, base[trait] + (botRandom(seed, `personality:${trait}`, 0) * 2 - 1) * variation));
  return result;
}

export function isBotActiveAt(activity: BotActivity, timestamp: number): boolean {
  if (activity.paused || !Number.isFinite(timestamp)) return false;
  const date = new Date(timestamp);
  const minute = date.getUTCHours() * 60 + date.getUTCMinutes();
  return activity.windows.some(window => window.days.includes(date.getUTCDay()) && minute >= window.startMinute && minute < window.endMinute);
}

export function botDecisionDelayMs(intervalSeconds: number, jitter: number, seed: string, decisionIndex: number): number {
  if (!Number.isFinite(intervalSeconds) || intervalSeconds < 15 || intervalSeconds > 3600 ||
    !Number.isFinite(jitter) || jitter < 0 || jitter > 0.25) throw new RangeError("Invalid decision interval or jitter");
  return Math.round(intervalSeconds * 1000 * (1 + (botRandom(seed, "schedule", decisionIndex) * 2 - 1) * jitter));
}
