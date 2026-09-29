import { createHash } from "node:crypto";
import type { BotConfig } from "@warband/shared";

export const BOT_LEASE_MS = 120_000;
export const BOT_DECISION_BUDGET_MS = 20_000;

/** A separate, reproducible stream; does not consume planner or combat randomness. */
export function scheduleDraw(seed: string, sequence: number): number {
  return createHash("sha256").update(`${seed}:schedule:${sequence}`).digest().readUInt32LE(0) / 0x100000000;
}

export function activeAt(config: BotConfig, at: Date): boolean {
  if (config.activity.paused) return false;
  const minute = at.getUTCHours() * 60 + at.getUTCMinutes();
  return config.activity.windows.some(w => w.days.includes(at.getUTCDay()) && minute >= w.startMinute && minute < w.endMinute);
}

/** Half-open UTC windows, including the next week when today's window has closed. */
export function nextActiveAt(config: BotConfig, at: Date): Date {
  if (activeAt(config, at)) return at;
  let next = Infinity;
  const midnight = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  for (let day = 0; day <= 7; day++) {
    const start = midnight + day * 86_400_000;
    for (const window of config.activity.windows) {
      if (!window.days.includes(new Date(start).getUTCDay())) continue;
      const candidate = start + window.startMinute * 60_000;
      if (candidate > at.getTime()) next = Math.min(next, candidate);
    }
  }
  return new Date(Number.isFinite(next) ? next : at.getTime() + 3_600_000);
}

export function nextDecisionTime(config: BotConfig, seed: string, sequence: number, now: Date, options: {
  requestedAt?: Date | string; idle?: boolean; failureCount?: number;
} = {}): Date {
  const floor = config.activity.intervalSeconds * 1000;
  let delay = floor * (options.idle ? 2 : 1);
  if (options.requestedAt) {
    const requested = new Date(options.requestedAt).getTime() - now.getTime();
    if (Number.isFinite(requested)) delay = Math.max(floor, requested);
  }
  if (options.failureCount) delay = Math.max(delay, 15_000 * 2 ** Math.min(8, options.failureCount));
  delay *= 1 + (scheduleDraw(seed, sequence) * 2 - 1) * config.randomness.scheduleJitter;
  const due = new Date(now.getTime() + Math.min(3_600_000, Math.max(floor, delay)));
  return nextActiveAt(config, due);
}

/** Rotate a bounded page of worlds; busy worlds cannot starve quiet ones. */
export function rotateWorldCursor(ids: string[], pageSize: number): string | undefined {
  return ids.length === pageSize ? ids[ids.length - 1] : undefined;
}
