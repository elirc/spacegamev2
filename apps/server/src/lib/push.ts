import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import { prisma } from "./prisma";

const expo = new Expo();

// Per-(player, title) throttle: a coordinated 100-wave attack must not fire
// 100 identical "Incoming attack!" pushes at one phone (harassment + Expo
// quota burn). Repeats inside the window are dropped; the socket events still
// deliver every update to live clients.
const THROTTLE_MS = 30_000;
const lastPushAt = new Map<string, number>();

// Batching buffer: during a wave, hundreds of battle pushes land within the
// same tick. Buffer briefly, then do ONE token lookup and chunked Expo calls
// per flush instead of a DB query + HTTP request per notification.
const FLUSH_MS = 250;
interface PendingPush {
  playerId: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}
let pending: PendingPush[] = [];
let flushTimer: NodeJS.Timeout | null = null;

/**
 * Fire-and-forget Expo push to a player (via their user's push token).
 * Batched + throttled; failures are logged, never thrown.
 */
export async function pushToPlayer(
  playerId: string,
  title: string,
  body: string,
  data: Record<string, unknown> = {},
) {
  const key = `${playerId}:${title}`;
  const nowMs = Date.now();
  const last = lastPushAt.get(key);
  if (last !== undefined && nowMs - last < THROTTLE_MS) return;
  lastPushAt.set(key, nowMs);
  // memory bound: evict only EXPIRED entries (a full clear() momentarily
  // dropped all throttle state, letting a wave double-push everyone)
  if (lastPushAt.size > 50_000) {
    for (const [k, t] of lastPushAt) {
      if (nowMs - t >= THROTTLE_MS) lastPushAt.delete(k);
    }
  }

  pending.push({ playerId, title, body, data });
  if (!flushTimer) {
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flushPushes();
    }, FLUSH_MS);
    flushTimer.unref?.();
  }
}

async function flushPushes() {
  const batch = pending;
  pending = [];
  if (batch.length === 0) return;
  try {
    const players = await prisma.player.findMany({
      where: { id: { in: [...new Set(batch.map((p) => p.playerId))] } },
      select: { id: true, user: { select: { expoPushToken: true } } },
    });
    const tokenByPlayer = new Map(players.map((p) => [p.id, p.user.expoPushToken]));
    const messages: ExpoPushMessage[] = [];
    for (const p of batch) {
      const token = tokenByPlayer.get(p.playerId);
      if (!token || !Expo.isExpoPushToken(token)) continue;
      messages.push({
        to: token,
        sound: "default",
        title: p.title,
        body: p.body,
        data: p.data,
        priority: "high",
      });
    }
    for (const chunk of expo.chunkPushNotifications(messages)) {
      try {
        await expo.sendPushNotificationsAsync(chunk);
      } catch (err) {
        console.error("push chunk failed", err);
      }
    }
  } catch (err) {
    console.error("push flush failed", err);
  }
}
