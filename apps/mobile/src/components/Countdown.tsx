import { useEffect, useState, useSyncExternalStore } from "react";
import { Text, type TextStyle } from "react-native";
import { serverNow } from "../api/clock";
import { colors } from "../theme";

// One timer, many subscribers (Doc 04 §4): a single 1s interval drives every
// countdown in the app. Client ticks are cosmetic; server timestamps are truth
// — including the clock itself: serverNow() corrects for device-clock skew so
// timers compared against server timestamps don't finish early or late.
const listeners = new Set<() => void>();
let nowMs = serverNow();
let interval: ReturnType<typeof setInterval> | null = null;

const subscribe = (cb: () => void) => {
  listeners.add(cb);
  if (!interval) {
    // catch up immediately: nowMs may be stale from before app-background or
    // a subscriber-free stretch
    nowMs = serverNow();
    interval = setInterval(() => {
      nowMs = serverNow();
      listeners.forEach((l) => l());
    }, 1000);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && interval) {
      clearInterval(interval);
      interval = null;
    }
  };
};

export const useNow = () => useSyncExternalStore(subscribe, () => nowMs, () => nowMs);

export const formatDuration = (ms: number) => {
  if (ms <= 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d}d ${pad(h % 24)}:${pad(m)}:${pad(s)}`;
  }
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
};

export function Countdown({
  to,
  onComplete,
  style,
}: {
  to: string | Date;
  onComplete?: () => void;
  style?: TextStyle;
}) {
  const now = useNow();
  const target = typeof to === "string" ? new Date(to).getTime() : to.getTime();
  const remaining = target - now;
  const [fired, setFired] = useState(false);

  // re-arm the completion latch when this instance is reused for a new target
  useEffect(() => {
    setFired(false);
  }, [target]);

  useEffect(() => {
    if (remaining <= 0 && !fired) {
      setFired(true);
      onComplete?.();
    }
  }, [remaining, fired, onComplete]);

  // countdown pulse at <60s (Doc 04 §6) — approximated with color emphasis
  const urgent = remaining > 0 && remaining < 60_000;
  return (
    <Text
      style={[
        { color: urgent ? colors.red : colors.text, fontVariant: ["tabular-nums"] },
        style,
      ]}
    >
      {formatDuration(remaining)}
    </Text>
  );
}
