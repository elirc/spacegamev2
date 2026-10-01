/**
 * Server-clock skew estimation. Countdowns and resource interpolation compare
 * server timestamps against the device clock; a device clock a few minutes off
 * makes timers hit 0:00 early/late and mis-reports resources. Every API
 * response carries a standard `Date` header — sample it to keep a skew offset,
 * and let time-sensitive UI use serverNow() instead of Date.now().
 *
 * The header includes network latency, so raw samples on a slow request read
 * as skew and make every countdown lurch. Compensation: correct each sample by
 * +rtt/2 (the header is stamped at response generation, roughly mid-RTT),
 * discard pathological round-trips outright, and prefer low-latency samples —
 * only they put the header close to its true send time.
 */
let skewMs = 0;
// lowest round-trip seen recently; expires so a network change (wifi →
// cellular) doesn't pin us to an unreachable minimum forever
let bestRttMs = Infinity;
let bestRttAt = 0;

const MAX_RTT_MS = 5_000; // a stalled request tells us nothing about the clock
const BEST_RTT_WINDOW_MS = 5 * 60_000;
const DEADBAND_MS = 3_000;

export const noteServerDate = (dateHeader: string | null, rttMs?: number) => {
  if (!dateHeader) return;
  const server = Date.parse(dateHeader);
  if (Number.isNaN(server)) return;
  const rtt = typeof rttMs === "number" && Number.isFinite(rttMs) && rttMs >= 0 ? rttMs : 0;
  if (rtt > MAX_RTT_MS) return;
  const nowMs = Date.now();
  if (rtt <= bestRttMs || nowMs - bestRttAt > BEST_RTT_WINDOW_MS) {
    bestRttMs = rtt;
    bestRttAt = nowMs;
  } else if (rtt > bestRttMs * 1.5) {
    return; // noticeably slower than this network can do — latency, not skew
  }
  // Date is stamped at response generation — roughly mid-RTT — so on a
  // perfectly synced clock the header still lags our receipt by ~rtt/2
  const sample = server + rtt / 2 - nowMs;
  // the Date header only has 1s resolution — treat small skew as zero so
  // healthy clocks aren't jittered by the sampling
  skewMs = Math.abs(sample) < DEADBAND_MS ? 0 : sample;
};

export const serverNow = () => Date.now() + skewMs;
