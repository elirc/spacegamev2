import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_CONFIG, type BotConfig } from "@warband/shared";
import { activeAt, nextActiveAt, nextDecisionTime, rotateWorldCursor, scheduleDraw } from "../src/bots/bot-runtime";

const mocks = vi.hoisted(() => ({
  global: vi.fn(), worlds: vi.fn(), query: vi.fn(), enqueue: vi.fn(), update: vi.fn(), backlog: vi.fn(),
}));
vi.mock("../src/lib/prisma", () => ({ prisma: {
  botGlobalSettings: { findUnique: mocks.global }, world: { findMany: mocks.worlds },
  botController: { updateMany: mocks.update }, $queryRaw: mocks.query, $executeRaw: mocks.update,
} }));
vi.mock("../src/lib/bot-queue", () => ({ scheduleBotDecision: mocks.enqueue,
  getBotQueue: () => ({ getJobCounts: mocks.backlog }),
}));
import { claimDueBots, startBotScheduler, wakeBot } from "../src/bots/scheduler";

function config(): BotConfig {
  const result = structuredClone(DEFAULT_BOT_CONFIG);
  result.activity.paused = false;
  result.activity.intervalSeconds = 30;
  result.activity.windows = [{ days: [0, 1, 2, 3, 4, 5, 6], startMinute: 0, endMinute: 1440 }];
  result.randomness.scheduleJitter = 0;
  return result;
}

describe("bounded deterministic bot cadence", () => {
  it("uses half-open UTC windows and rolls the last weekly window forward", () => {
    const c = config();
    c.activity.windows = [{ days: [1], startMinute: 600, endMinute: 660 }];
    expect(activeAt(c, new Date("2026-09-28T10:00:00Z"))).toBe(true);
    expect(activeAt(c, new Date("2026-09-28T11:00:00Z"))).toBe(false);
    expect(nextActiveAt(c, new Date("2026-09-28T11:00:00Z")).toISOString()).toBe("2026-10-05T10:00:00.000Z");
  });
  it("honors pause and computes activity resume without polling through a closed window", () => {
    const c = config();
    c.activity.paused = true;
    expect(activeAt(c, new Date())).toBe(false);
    c.activity.paused = false;
    c.activity.windows = [{ days: [2], startMinute: 600, endMinute: 660 }];
    expect(nextDecisionTime(c, "a", 1, new Date("2026-09-29T09:00:00Z")).toISOString()).toBe("2026-09-29T10:00:00.000Z");
  });
  it("never runs faster than configured cadence; caps idle and failure backoff", () => {
    const now = new Date("2026-09-29T12:00:00Z");
    const c = config();
    expect(+nextDecisionTime(c, "s", 1, now, { requestedAt: now }) - +now).toBe(30_000);
    expect(+nextDecisionTime(c, "s", 1, now, { idle: true }) - +now).toBe(60_000);
    expect(+nextDecisionTime(c, "s", 1, now, { failureCount: 500 }) - +now).toBe(3_600_000);
  });
  it("jitter is stable per seed/sequence, varied across seeds and bounded", () => {
    const c = config(); c.randomness.scheduleJitter = 0.25;
    const now = new Date("2026-09-29T12:00:00Z");
    expect(scheduleDraw("same", 1)).toBe(scheduleDraw("same", 1));
    expect(scheduleDraw("same", 1)).not.toBe(scheduleDraw("other", 1));
    const delays = Array.from({ length: 200 }, (_, seq) => +nextDecisionTime(c, "a", seq, now) - +now);
    expect(Math.min(...delays)).toBeGreaterThanOrEqual(30_000);
    expect(Math.max(...delays)).toBeLessThanOrEqual(37_500);
    expect(new Set(delays).size).toBeGreaterThan(50);
  });
  it("wraps world pages without revisiting only the busiest first page", () => {
    expect(rotateWorldCursor(["a", "b"], 2)).toBe("b");
    expect(rotateWorldCursor(["c"], 2)).toBeUndefined();
  });
});

describe("durable scheduler claims", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.global.mockResolvedValue({ enabled: true });
    mocks.worlds.mockResolvedValue([{ id: "world-a" }, { id: "world-b" }]);
    mocks.query.mockResolvedValue([]);
    mocks.enqueue.mockResolvedValue(undefined);
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.backlog.mockResolvedValue({ wait: 0, active: 0, delayed: 0, paused: 0 });
  });
  it("claims under skip-locked fencing and retains an interrupted sequence", async () => {
    await claimDueBots("world-a", 10_000);
    const sql = mocks.query.mock.calls[0][0];
    expect(sql.sql).toContain("FOR UPDATE OF b SKIP LOCKED");
    expect(sql.sql).toContain('CASE WHEN b."leaseToken" IS NULL THEN 1 ELSE 0 END');
    expect(sql.sql).toContain('"BotGlobalSettings"');
    expect(sql.values).toContain(32);
    expect(sql.values).toContain("world-a");
  });
  it("does no world scans or claims while globally disabled", async () => {
    mocks.global.mockResolvedValue({ enabled: false });
    const scheduler = startBotScheduler();
    await new Promise(resolve => setImmediate(resolve));
    await scheduler.close();
    expect(mocks.worlds).not.toHaveBeenCalled();
    expect(mocks.query).not.toHaveBeenCalled();
  });
  it("isolates failed enqueue and continues the other world's bounded work", async () => {
    const onError = vi.fn();
    mocks.query.mockResolvedValueOnce([{ botId: "a", leaseToken: "t", decisionSequence: 1 }])
      .mockResolvedValueOnce([{ botId: "b", leaseToken: "u", decisionSequence: 1 }]);
    mocks.enqueue.mockRejectedValueOnce(new Error("redis down")).mockResolvedValueOnce(undefined);
    const scheduler = startBotScheduler({ onError });
    await new Promise(resolve => setImmediate(resolve));
    await scheduler.close();
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });
  it("stops claiming when the isolated AI queue has its bounded backlog", async () => {
    mocks.backlog.mockResolvedValue({ wait: 8, active: 2 });
    const scheduler = startBotScheduler();
    await new Promise(resolve => setImmediate(resolve));
    await scheduler.close();
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.worlds).not.toHaveBeenCalled();
  });
  it("admits only the remaining lease-safe queue capacity", async () => {
    mocks.backlog.mockResolvedValue({ wait: 6, active: 2 });
    mocks.query.mockResolvedValueOnce([{ botId: "a", leaseToken: "t", decisionSequence: 1 },
      { botId: "b", leaseToken: "u", decisionSequence: 1 }]);
    const scheduler = startBotScheduler();
    await new Promise(resolve => setImmediate(resolve));
    await scheduler.close();
    expect(mocks.query).toHaveBeenCalledTimes(1);
    expect(mocks.query.mock.calls[0][0].values).toContain(2);
    expect(mocks.enqueue).toHaveBeenCalledTimes(2);
  });
  it("coalesces urgent wakes without taking or revoking an active lease", async () => {
    await wakeBot("a", 0);
    const request = mocks.update.mock.calls[0][0];
    expect(request.sql).toContain('"wakeRequestedAt"');
    expect(request.sql).toContain("status = 'ACTIVE'");
    expect(request.values.find((value: unknown) => value instanceof Date).getTime()).toBeGreaterThan(Date.now() + 1500);
  });
});
