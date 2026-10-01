/**
 * resolveOverdue per-item error isolation (src/reconcile.ts).
 *
 * One permanently-failing overdue item must not abort the sweep: items behind
 * it (later commands, builds) still get their handler invoked, and the return
 * value counts only successes. Handlers are vi.mock'ed so we can force one
 * command to fail deterministically; the rows themselves are real DB rows.
 *
 * Needs Postgres + Redis (reconcile imports the BullMQ queue and
 * ensureUpcomingEvents schedules jobs); self-skips when infra is down.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const handlerMocks = vi.hoisted(() => ({
  handleBuildComplete: vi.fn(async (_id: string) => {}),
  handleTrainComplete: vi.fn(async (_id: string) => {}),
  handleCommandArrive: vi.fn(async (_id: string) => {}),
  handleCommandReturn: vi.fn(async (_id: string) => {}),
  handleTradeArrive: vi.fn(async (_id: string) => {}),
  handleTradeReturn: vi.fn(async (_id: string) => {}),
}));
// must be declared before reconcile is imported — reconcile.ts binds these
vi.mock("../src/workers/handlers", () => handlerMocks);

import { prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { resolveOverdue } from "../src/reconcile";

let infraUp = false;
beforeEach((ctx) => {
  if (!infraUp) ctx.skip();
});

const uniq = () => Math.random().toString(36).slice(2, 10);

// rows created by this file, removed in afterAll even when an assertion fails
const cleanup = {
  commandIds: [] as string[],
  buildItemIds: [] as string[],
  villageIds: [] as string[],
  worldIds: [] as string[],
};

beforeAll(async () => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    await redisConnection.ping();
    infraUp = true;
  } catch {
    console.warn("reconcile unit tests skipped: Postgres/Redis not reachable");
  }
});

afterAll(async () => {
  if (infraUp) {
    try {
      await prisma.command.deleteMany({ where: { id: { in: cleanup.commandIds } } });
      await prisma.buildQueueItem.deleteMany({ where: { id: { in: cleanup.buildItemIds } } });
      await prisma.villageUnit.deleteMany({ where: { villageId: { in: cleanup.villageIds } } });
      await prisma.village.deleteMany({ where: { id: { in: cleanup.villageIds } } });
      await prisma.world.deleteMany({ where: { id: { in: cleanup.worldIds } } });
    } catch (err) {
      console.warn("reconcile unit test cleanup failed", err);
    }
  }
  await gameQueue.close().catch(() => undefined);
  await redisConnection.quit().catch(() => undefined);
  await prisma.$disconnect();
});

/** Mirror of resolveOverdue's queries (same take caps) to predict its count. */
async function countOverdue(cutoff: Date, batch = 1000) {
  const [builds, trains, commands, shipments, starts, ends] = await Promise.all([
    prisma.buildQueueItem.findMany({
      where: { completesAt: { lte: cutoff } }, select: { id: true }, take: batch,
    }),
    prisma.trainQueueItem.findMany({
      where: { completesAt: { lte: cutoff } }, select: { id: true }, take: batch,
    }),
    prisma.command.findMany({
      where: { status: "MARCHING", arrivesAt: { lte: cutoff } }, select: { id: true }, take: batch,
    }),
    prisma.tradeShipment.findMany({
      where: { status: { in: ["MARCHING", "RETURNING"] }, arrivesAt: { lte: cutoff } },
      select: { id: true },
      take: batch,
    }),
    prisma.event.findMany({
      where: { status: "SCHEDULED", startsAt: { lte: cutoff } }, select: { id: true },
    }),
    prisma.event.findMany({
      where: { status: "ACTIVE", endsAt: { lte: cutoff } }, select: { id: true },
    }),
  ]);
  return (
    builds.length + trains.length + commands.length + shipments.length + starts.length + ends.length
  );
}

describe("resolveOverdue per-item isolation", () => {
  it("a throwing command handler does not stop later commands or builds, and failures are not counted", async () => {
    // isolated world (CLOSED so ensureUpcomingEvents ignores it) + two villages
    const world = await prisma.world.create({
      data: { name: `reconcile-${uniq()}`, status: "CLOSED" },
    });
    cleanup.worldIds.push(world.id);
    const makeVillage = async (name: string) => {
      for (let attempt = 0; ; attempt++) {
        try {
          const v = await prisma.village.create({
            data: {
              worldId: world.id,
              name,
              x: Math.floor(Math.random() * 400) + 50,
              y: Math.floor(Math.random() * 400) + 50,
            },
          });
          cleanup.villageIds.push(v.id);
          return v;
        } catch (err) {
          if ((err as { code?: string }).code === "P2002" && attempt < 10) continue;
          throw err;
        }
      }
    };
    const origin = await makeVillage("Reconcile origin");
    const target = await makeVillage("Reconcile target");

    // two overdue MARCHING commands; the FAILING one is due first, so the
    // ordered sweep hits it before the healthy one
    const cmdFail = await prisma.command.create({
      data: {
        kind: "ATTACK", originVillageId: origin.id, targetVillageId: target.id,
        ownerPlayerId: null, arrivesAt: new Date(Date.now() - 60_000),
        departedAt: new Date(Date.now() - 120_000), jobId: `test-reconcile-${uniq()}`,
      },
    });
    const cmdOk = await prisma.command.create({
      data: {
        kind: "ATTACK", originVillageId: origin.id, targetVillageId: target.id,
        ownerPlayerId: null, arrivesAt: new Date(Date.now() - 30_000),
        departedAt: new Date(Date.now() - 120_000), jobId: `test-reconcile-${uniq()}`,
      },
    });
    const buildItem = await prisma.buildQueueItem.create({
      data: {
        villageId: origin.id, buildingType: "TIMBER", targetLevel: 2,
        startsAt: new Date(Date.now() - 90_000), completesAt: new Date(Date.now() - 45_000),
        jobId: `test-reconcile-${uniq()}`,
      },
    });
    cleanup.commandIds.push(cmdFail.id, cmdOk.id);
    cleanup.buildItemIds.push(buildItem.id);

    // pre-drain: settle any residue overdue events (real handlers) so the
    // count below is stable — mocked build/train/command/trade handlers are
    // no-ops, so those rows stay overdue and are re-counted deterministically
    await resolveOverdue();

    // now poison exactly one command
    handlerMocks.handleCommandArrive.mockImplementation(async (id: string) => {
      if (id === cmdFail.id) throw new Error("poisoned command (test)");
    });
    for (const mock of Object.values(handlerMocks)) mock.mockClear();

    const expectedFound = await countOverdue(new Date());
    const resolved = await resolveOverdue();

    // both commands were attempted despite the first one throwing
    const arriveIds = handlerMocks.handleCommandArrive.mock.calls.map((c) => c[0]);
    expect(arriveIds).toContain(cmdFail.id);
    expect(arriveIds).toContain(cmdOk.id);
    expect(arriveIds.indexOf(cmdFail.id)).toBeLessThan(arriveIds.indexOf(cmdOk.id));
    // ...and the build behind the poisoned command was still processed
    expect(handlerMocks.handleBuildComplete.mock.calls.map((c) => c[0])).toContain(buildItem.id);

    // the failed item is not counted as progress
    expect(resolved).toBe(expectedFound - 1);
  });
});
