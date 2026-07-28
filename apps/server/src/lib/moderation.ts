// SPEC-GAP: profanity denylist "simple v1" — minimal seed list
const PROFANITY = ["fuck", "shit", "cunt", "nigger", "faggot"];

export const isClean = (s: string) => !PROFANITY.some((w) => s.toLowerCase().includes(w));

/** Sliding-window in-memory rate limiter keyed by id (per-process). */
export const makeRateLimiter = (max: number, windowMs: number) => {
  const windows = new Map<string, number[]>();
  return (id: string) => {
    const nowMs = Date.now();
    // bound the map: without eviction every player who ever hit the endpoint
    // keeps an entry forever
    if (windows.size > 10_000) {
      for (const [key, ts] of windows) {
        if (ts.length === 0 || nowMs - ts[ts.length - 1] >= windowMs) windows.delete(key);
      }
    }
    const times = (windows.get(id) ?? []).filter((t) => nowMs - t < windowMs);
    if (times.length >= max) return false;
    times.push(nowMs);
    windows.set(id, times);
    return true;
  };
};
