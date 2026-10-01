/**
 * Dead-push-token pruning (src/lib/push.ts).
 *
 * Expo tickets come back in message order; a DeviceNotRegistered ticket must
 * null out exactly that user's expoPushToken while other errors (e.g.
 * MessageRateExceeded) and successes leave tokens alone. The Expo SDK is
 * mocked; users/players are real DB rows. Needs Postgres; self-skips when
 * infra is down.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const expoMock = vi.hoisted(() => {
  const sendPushNotificationsAsync = vi.fn(async (chunk: Array<{ to: string }>) =>
    chunk.map((_msg, i) =>
      i === 1
        ? { status: "error", details: { error: "DeviceNotRegistered" } }
        : i === 2
          ? { status: "error", details: { error: "MessageRateExceeded" } }
          : { status: "ok" },
    ),
  );
  const chunkPushNotifications = vi.fn((messages: unknown[]) => [messages]);
  class Expo {
    static isExpoPushToken = (_token: string) => true;
    chunkPushNotifications = chunkPushNotifications;
    sendPushNotificationsAsync = sendPushNotificationsAsync;
  }
  return { Expo, sendPushNotificationsAsync, chunkPushNotifications };
});
// must be declared before ../src/lib/push is imported (it does `new Expo()` at load)
vi.mock("expo-server-sdk", () => ({ Expo: expoMock.Expo }));

import { prisma } from "../src/lib/prisma";
import { pushToPlayer } from "../src/lib/push";

let infraUp = false;
beforeEach((ctx) => {
  if (!infraUp) ctx.skip();
});

const uniq = () => Math.random().toString(36).slice(2, 10);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanup = { userIds: [] as string[], playerIds: [] as string[], worldIds: [] as string[] };

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    infraUp = true;
  } catch {
    console.warn("push unit tests skipped: Postgres not reachable");
  }
});

afterAll(async () => {
  if (infraUp) {
    try {
      await prisma.player.deleteMany({ where: { id: { in: cleanup.playerIds } } });
      await prisma.user.deleteMany({ where: { id: { in: cleanup.userIds } } });
      await prisma.world.deleteMany({ where: { id: { in: cleanup.worldIds } } });
    } catch (err) {
      console.warn("push unit test cleanup failed", err);
    }
  }
  await prisma.$disconnect();
});

describe("push dead-token pruning", () => {
  it("DeviceNotRegistered prunes that user's token; ok and other errors keep theirs", async () => {
    const world = await prisma.world.create({
      data: { name: `push-${uniq()}`, status: "CLOSED" },
    });
    cleanup.worldIds.push(world.id);

    const tokens = [0, 1, 2].map((i) => `ExponentPushToken[push-test-${i}-${uniq()}]`);
    const users = [] as Array<{ id: string }>;
    const players = [] as Array<{ id: string }>;
    for (let i = 0; i < 3; i++) {
      const user = await prisma.user.create({
        data: {
          email: `push-${uniq()}@test.dev`,
          passwordHash: "x",
          sessions: { create: { expiresAt: new Date(Date.now() + 60000), devices: { create: { token: tokens[i] } } } },
        },
      });
      const player = await prisma.player.create({
        data: {
          userId: user.id,
          worldId: world.id,
          name: `push${i}${uniq().slice(0, 6)}`,
          protectionUntil: new Date(),
        },
      });
      users.push(user);
      players.push(player);
      cleanup.userIds.push(user.id);
      cleanup.playerIds.push(player.id);
    }

    // three pushes inside one flush window (throttle is per player+title —
    // distinct titles anyway); batch order = call order = ticket order
    await pushToPlayer(players[0].id, "Construction complete", "test body 0");
    await pushToPlayer(players[1].id, "Training complete", "test body 1");
    await pushToPlayer(players[2].id, "Incoming attack", "test body 2");

    // flush timer is 250ms; then the async DB prune runs — poll briefly
    await sleep(400);
    let prunedToken = await prisma.pushDevice.findUnique({ where: { token: tokens[1] } });
    for (let i = 0; i < 20 && prunedToken !== null; i++) {
      await sleep(100);
      prunedToken = await prisma.pushDevice.findUnique({ where: { token: tokens[1] } });
    }

    // one flush, one 3-message chunk, in call order
    expect(expoMock.sendPushNotificationsAsync).toHaveBeenCalledTimes(1);
    const chunk = expoMock.sendPushNotificationsAsync.mock.calls[0][0];
    expect(chunk).toHaveLength(3);
    expect(chunk.map((m) => m.to)).toEqual(tokens);

    // ticket 1 (DeviceNotRegistered) → user 2's token pruned
    expect(prunedToken).toBeNull();
    // ok (user 1) and MessageRateExceeded (user 3) keep their tokens
    expect(await prisma.pushDevice.findUnique({ where: { token: tokens[0] } })).not.toBeNull();
    expect(await prisma.pushDevice.findUnique({ where: { token: tokens[2] } })).not.toBeNull();
    expect(chunk[0]).toMatchObject({ data: { worldId: world.id } });
  });
});
