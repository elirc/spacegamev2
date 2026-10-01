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
      select: { id: true, worldId: true, user: { select: { bannedAt: true, sessions: { where: { expiresAt: { gt: new Date() } }, select: { devices: { select: { token: true } } } } } } },
    });
    const byPlayer = new Map(players.map((p) => [p.id, p]));
    const messages: ExpoPushMessage[] = [];
    for (const p of batch) {
      const player = byPlayer.get(p.playerId);
      if (!player || player.user.bannedAt) continue;
      for (const { token } of player.user.sessions.flatMap((s) => s.devices)) {
        if (!Expo.isExpoPushToken(token)) continue;
        messages.push({
        to: token,
        sound: "default",
        title: p.title,
        body: p.body,
        data: { ...p.data, worldId: player.worldId },
        priority: "high",
      });
      }
    }
    const deadTokens = new Set<string>();
    for (const chunk of expo.chunkPushNotifications(messages)) {
      try {
        // tickets come back in message order — inspect them so dead tokens
        // are pruned instead of being re-sent on every future flush forever
        const tickets = await expo.sendPushNotificationsAsync(chunk);
        tickets.forEach((ticket, i) => {
          if (
            ticket.status === "error" &&
            ticket.details?.error === "DeviceNotRegistered"
          ) {
            deadTokens.add(chunk[i].to as string);
          }
        });
      } catch (err) {
        console.error("push chunk failed", err);
      }
    }
    if (deadTokens.size > 0) {
      await prisma.pushDevice.deleteMany({
        where: { token: { in: [...deadTokens] } },
      });
      console.log(`push: pruned ${deadTokens.size} dead push token(s)`);
    }
  } catch (err) {
    console.error("push flush failed", err);
  }
}
