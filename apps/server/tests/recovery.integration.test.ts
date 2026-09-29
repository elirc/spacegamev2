import "./support/require-integration";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { productionPerHour } from "@warband/shared";
import { prisma, gameTx } from "../src/lib/prisma";
import { gameQueue } from "../src/lib/queues";
import { redisConnection } from "../src/lib/redis";
import { atGameTime } from "../src/lib/time";
import { createVillage } from "../src/services/worldgen";
import { createCommand } from "../src/services/commands";
import { peekVillage, settleResources } from "../src/services/economy";
import { handleBuildComplete, handleCommandArrive, handleTrainComplete, handleTradeArrive, handleTradeReturn } from "../src/workers/handlers";
import { resolveOverdue } from "../src/reconcile";
import { processBotOutbox } from "../src/services/outbox";
import { cancelBuild } from "../src/services/construction";

const epoch = new Date("2035-01-01T00:00:00Z");
const hour = 3_600_000;
const at = (hours: number) => new Date(epoch.getTime() + hours * hour);
let worldId: string;
let coordinate: number;
async function village() {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@recovery.test`, passwordHash: "disabled" } });
  const player = await prisma.player.create({ data: { userId: user.id, worldId, name: randomUUID(), protectionUntil: new Date(0) } });
  const result = await gameTx(tx => createVillage(tx, { playerId: player.id, worldId, x: coordinate++, y: 1, name: "Recovery" }));
  await prisma.village.update({ where: { id: result.id }, data: { wood: 0, clay: 0, iron: 0, resourcesUpdatedAt: epoch, loyaltyUpdatedAt: epoch } });
  return result;
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
  worldId = (await prisma.world.create({ data: { name: randomUUID(), speed: 1 } })).id;
  coordinate = 1;
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
afterAll(async () => { await gameQueue.close(); redisConnection.disconnect(); await prisma.$disconnect(); });

describe("committed timer recovery", () => {
  it("replays queued production levels at each boundary even when the last job runs first", async () => {
    const v = await village();
    const first = await prisma.buildQueueItem.create({ data: { villageId: v.id, buildingType: "TIMBER", targetLevel: 2, startsAt: epoch, completesAt: at(1), jobId: randomUUID() } });
    const last = await prisma.buildQueueItem.create({ data: { villageId: v.id, buildingType: "TIMBER", targetLevel: 3, startsAt: at(1), completesAt: at(2), jobId: randomUUID() } });
    vi.setSystemTime(at(3));
    await handleBuildComplete(last.id);
    const view = await peekVillage(v.id, prisma);
    expect(view.wood).toBeCloseTo(productionPerHour(1, 1) + productionPerHour(2, 1) + productionPerHour(3, 1), 7);
    expect(await prisma.buildQueueItem.count({ where: { id: { in: [first.id, last.id] } } })).toBe(0);
    expect(await prisma.botOutbox.count({ where: { kind: "SOCKET_EVENT", payload: { path: ["playerId"], equals: v.playerId! } } })).toBe(2);
    await handleBuildComplete(first.id);
    expect((await peekVillage(v.id, prisma)).wood).toBeCloseTo(view.wood, 7);
  });

  it("an earlier scout sees pre-upgrade buildings and its return starts at arrival during recovery", async () => {
    const origin = await village(); const target = await village();
    const scout = await gameTx(tx => createCommand(tx, { kind: "SCOUT", originVillageId: origin.id, targetVillageId: target.id, ownerPlayerId: origin.playerId, units: { SCOUT: 1 }, travelMs: hour }));
    await prisma.buildQueueItem.create({ data: { villageId: target.id, buildingType: "TIMBER", targetLevel: 2, startsAt: epoch, completesAt: at(2), jobId: randomUUID() } });
    vi.setSystemTime(at(5));
    await resolveOverdue();
    const report = await prisma.report.findFirstOrThrow({ where: { playerId: origin.playerId!, type: "SCOUT" } });
    expect(report.createdAt).toEqual(scout.command.arrivesAt);
    expect(report.payload).toMatchObject({ at: at(1).toISOString(), buildings: { TIMBER: 1 } });
    const ret = await prisma.command.findFirstOrThrow({ where: { kind: "RETURN", targetVillageId: origin.id } });
    expect(ret.departedAt).toEqual(scout.command.arrivesAt);
    expect(ret.status).toBe("RESOLVED");
    expect(await prisma.villageUnit.findFirst({ where: { villageId: origin.id, unitType: "SCOUT" } })).toMatchObject({ count: 1 });
  });

  it("a later build worker resolves earlier arrivals before applying the upgrade", async () => {
    const origin = await village(); const target = await village();
    await gameTx(tx => createCommand(tx, { kind: "SCOUT", originVillageId: origin.id, targetVillageId: target.id, ownerPlayerId: origin.playerId, units: { SCOUT: 1 }, travelMs: hour }));
    const build = await prisma.buildQueueItem.create({ data: { villageId: target.id, buildingType: "TIMBER", targetLevel: 2, startsAt: epoch, completesAt: at(2), jobId: randomUUID() } });
    vi.setSystemTime(at(3));
    await handleBuildComplete(build.id);
    const report = await prisma.report.findFirstOrThrow({ where: { playerId: origin.playerId!, type: "SCOUT" } });
    expect(report.payload).toMatchObject({ buildings: { TIMBER: 1 } });
  });

  it("trade return time is based on its committed arrival and early handlers change nothing", async () => {
    const origin = await village(); const target = await village();
    const trade = await prisma.tradeShipment.create({ data: { fromVillageId: origin.id, toVillageId: target.id, homeVillageId: origin.id, merchantCount: 1, wood: 40, departedAt: epoch, arrivesAt: at(1), jobId: randomUUID() } });
    const build = await prisma.buildQueueItem.create({ data: { villageId: target.id, buildingType: "TIMBER", targetLevel: 2, startsAt: epoch, completesAt: at(1), jobId: randomUUID() } });
    const train = await prisma.trainQueueItem.create({ data: { villageId: target.id, unitType: "SPEAR", count: 2, startsAt: epoch, completesAt: at(1), jobId: randomUUID() } });
    const cmd = await gameTx(tx => createCommand(tx, { kind: "SUPPORT", originVillageId: origin.id, targetVillageId: target.id, ownerPlayerId: origin.playerId, units: { SPEAR: 3 }, travelMs: hour }));
    await handleBuildComplete(build.id); await handleTrainComplete(train.id); await handleCommandArrive(cmd.command.id); await handleTradeArrive(trade.id); await handleTradeReturn(trade.id);
    expect(await prisma.buildQueueItem.count({ where: { id: build.id } })).toBe(1);
    expect(await prisma.trainQueueItem.count({ where: { id: train.id } })).toBe(1);
    expect(await prisma.command.findUnique({ where: { id: cmd.command.id } })).toMatchObject({ status: "MARCHING" });
    expect(await prisma.tradeShipment.findUnique({ where: { id: trade.id } })).toMatchObject({ status: "MARCHING" });
    vi.setSystemTime(at(3));
    await resolveOverdue();
    expect(await prisma.tradeShipment.findUnique({ where: { id: trade.id } })).toMatchObject({ status: "DONE", arrivesAt: at(2) });
  });

  it("a late event cannot rewind resource or loyalty anchors and credit elapsed time twice", async () => {
    const v = await village();
    vi.setSystemTime(at(2));
    const first = await gameTx(tx => settleResources(v.id, tx));
    const late = await atGameTime(at(1), () => gameTx(tx => settleResources(v.id, tx)));
    expect(late.resourcesUpdatedAt).toEqual(at(2));
    expect(late.wood).toBe(first.wood);
    expect((await gameTx(tx => settleResources(v.id, tx))).wood).toBe(first.wood);
  });

  it("live settlement before late workers integrates production and warehouse boundaries exactly once", async () => {
    const v = await village();
    await prisma.village.update({ where: { id: v.id }, data: { wood: 995 } });
    const warehouse = await prisma.buildQueueItem.create({ data: { villageId: v.id, buildingType: "WAREHOUSE", targetLevel: 2, startsAt: epoch, completesAt: at(1), jobId: randomUUID() } });
    const timber = await prisma.buildQueueItem.create({ data: { villageId: v.id, buildingType: "TIMBER", targetLevel: 2, startsAt: at(1), completesAt: at(2), jobId: randomUUID() } });
    vi.setSystemTime(at(3));
    const expected = 1000 + productionPerHour(1, 1) + productionPerHour(2, 1);
    expect((await peekVillage(v.id, prisma)).wood).toBeCloseTo(expected, 7);
    const live = await gameTx(tx => settleResources(v.id, tx));
    expect(live.wood).toBeCloseTo(expected, 7);
    await expect(gameTx(tx => cancelBuild(warehouse.id, v.playerId!, tx))).rejects.toMatchObject({ code: "ALREADY_COMPLETED" });
    expect((await prisma.village.findUniqueOrThrow({ where: { id: v.id } })).wood).toBeCloseTo(expected, 7);
    await handleBuildComplete(warehouse.id);
    expect((await prisma.village.findUniqueOrThrow({ where: { id: v.id } })).wood).toBeCloseTo(expected, 7);
    await handleBuildComplete(timber.id);
    expect((await gameTx(tx => settleResources(v.id, tx))).wood).toBeCloseTo(expected, 7);
  });

  it("commits return scheduling durably when Redis delivery fails and retries without repeating the arrival", async () => {
    const origin = await village(); const target = await village();
    const scout = await gameTx(tx => createCommand(tx, { kind: "SCOUT", originVillageId: origin.id, targetVillageId: target.id, ownerPlayerId: origin.playerId, units: { SCOUT: 1 }, travelMs: hour }));
    vi.setSystemTime(at(1));
    vi.spyOn(gameQueue, "add").mockRejectedValueOnce(new Error("Simulated Redis outage after commit"));
    await handleCommandArrive(scout.command.id);
    expect(await prisma.command.findUnique({ where: { id: scout.command.id } })).toMatchObject({ status: "RESOLVED" });
    const ret = await prisma.command.findFirstOrThrow({ where: { kind: "RETURN", targetVillageId: origin.id } });
    const effect = await prisma.botOutbox.findFirstOrThrow({ where: { kind: "SCHEDULE_JOB", payload: { path: ["entityId"], equals: ret.id } } });
    expect(effect).toMatchObject({ status: "PENDING", attempts: 1 });
    vi.setSystemTime(new Date(at(1).getTime() + 2000));
    expect(await processBotOutbox(10, [effect.id])).toBe(1);
    expect(await gameQueue.getJob(ret.jobId)).toBeTruthy();
    await handleCommandArrive(scout.command.id);
    expect(await prisma.command.count({ where: { kind: "RETURN", targetVillageId: origin.id } })).toBe(1);
  });
});
