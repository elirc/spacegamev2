/**
 * Community features integration suite — trading, custom worlds, public
 * events, world chat, public profiles. Requires explicitly isolated Postgres
 * and Redis; infrastructure failures fail the required integration run.
 */
import "./support/require-integration";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { MERCHANTS_PER_LEVEL } from "@warband/shared";
import { gameTx, prisma } from "../src/lib/prisma";
import { redisConnection } from "../src/lib/redis";
import { gameQueue } from "../src/lib/queues";
import { sendCommand } from "../src/services/commands";
import { acceptOffer, availableMerchants, createOffer } from "../src/services/market";
import { createEvent, handleEventEnd, handleEventStart } from "../src/services/events";
import { handleCommandArrive, handleTradeArrive, handleTradeReturn } from "../src/workers/handlers";
import { buildApp } from "../src/app";

let app: FastifyInstance;
let worldId: string;

const uniq = () => Math.random().toString(36).slice(2, 10);

async function makePlayer(name = `c${uniq()}`) {
  const res = await app.inject({
    method: "POST",
    url: "/auth/register",
    // pin to the suite's world — other suites/runs may have created newer ones
    payload: { email: `${name}@test.dev`, password: "password123", playerName: name, worldId },
  });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  const player = await prisma.player.findUniqueOrThrow({
    where: { id: body.player.id },
    include: { villages: true },
  });
  return {
    playerId: player.id,
    userId: player.userId,
    village: player.villages[0],
    auth: { authorization: `Bearer ${body.accessToken}` },
  };
}

const setBuilding = (villageId: string, type: string, level: number) =>
  prisma.building.upsert({
    where: { villageId_type: { villageId, type } },
    create: { villageId, type, level },
    update: { level },
  });

const setResources = (villageId: string, wood: number, clay: number, iron: number) =>
  prisma.village.update({
    where: { id: villageId },
    data: { wood, clay, iron, resourcesUpdatedAt: new Date() },
  });

/** Trader with a level-3 market and a big warehouse. */
async function makeTrader() {
  const p = await makePlayer();
  await setBuilding(p.village.id, "MARKET", 3);
  await setBuilding(p.village.id, "WAREHOUSE", 25); // cap ≈142k, room for deliveries
  await setResources(p.village.id, 50000, 50000, 50000);
  return p;
}

async function forceShipmentArrive(shipmentId: string) {
  const shipment = await prisma.tradeShipment.findUniqueOrThrow({ where: { id: shipmentId } });
  const legMs = Math.max(60_000, shipment.arrivesAt.getTime() - shipment.departedAt.getTime());
  const arrivesAt = new Date(Date.now() - 1000);
  await prisma.tradeShipment.update({
    where: { id: shipmentId },
    data: { arrivesAt, departedAt: new Date(arrivesAt.getTime() - legMs) },
  });
  await handleTradeArrive(shipmentId);
}

beforeAll(async () => {
  await prisma.$queryRaw`SELECT 1`;
  await redisConnection.ping();
  app = await buildApp({ logger: false });
  const world = await prisma.world.create({ data: { name: `community-integration-${uniq()}` } });
  worldId = world.id;
});

afterAll(async () => {
  if (app) await app.close();
  await gameQueue.close().catch(() => undefined);
  redisConnection.disconnect();
  await prisma.$disconnect();
});

describe("trading (market)", () => {
  it("offer lifecycle: escrow on create, 3:1 ratio cap, cancel refunds", async () => {
    const p = await makeTrader();
    // lopsided offer rejected
    await expect(
      gameTx((tx) =>
        createOffer(tx, {
          playerId: p.playerId,
          villageId: p.village.id,
          offer: { wood: 10000, clay: 0, iron: 0 },
          ask: { wood: 0, clay: 100, iron: 0 },
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_RATIO" });

    const offer = await gameTx((tx) =>
      createOffer(tx, {
        playerId: p.playerId,
        villageId: p.village.id,
        offer: { wood: 3000, clay: 0, iron: 0 },
        ask: { wood: 0, clay: 2000, iron: 0 },
      }),
    );
    const afterCreate = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    expect(afterCreate.wood).toBeLessThanOrEqual(50000 - 3000 + 5); // escrowed

    const cancel = await app.inject({
      method: "DELETE",
      url: `/market/offers/${offer.id}`,
      headers: p.auth,
    });
    expect(cancel.statusCode).toBe(200);
    const afterCancel = await prisma.village.findUniqueOrThrow({ where: { id: p.village.id } });
    expect(afterCancel.wood).toBeGreaterThan(afterCreate.wood + 2990); // escrow returned
  });

  it("accepting an offer ships goods both ways; merchants deliver, return, and free up", async () => {
    const seller = await makeTrader();
    const buyer = await makeTrader();

    const offer = await gameTx((tx) =>
      createOffer(tx, {
        playerId: seller.playerId,
        villageId: seller.village.id,
        offer: { wood: 2500, clay: 0, iron: 0 },
        ask: { wood: 0, clay: 1500, iron: 0 },
      }),
    );
    const { payment, goods } = await gameTx((tx) =>
      acceptOffer(tx, { playerId: buyer.playerId, offerId: offer.id, villageId: buyer.village.id }),
    );
    // second accept must fail (atomic claim)
    await expect(
      gameTx((tx) =>
        acceptOffer(tx, { playerId: buyer.playerId, offerId: offer.id, villageId: buyer.village.id }),
      ),
    ).rejects.toMatchObject({ code: "ALREADY_RESOLVED" });

    const buyerBefore = await prisma.village.findUniqueOrThrow({ where: { id: buyer.village.id } });
    expect(buyerBefore.clay).toBeLessThanOrEqual(50000 - 1500 + 5); // ask paid

    // goods arrive at the buyer
    await forceShipmentArrive(goods.shipment.id);
    const buyerAfter = await prisma.village.findUniqueOrThrow({ where: { id: buyer.village.id } });
    expect(buyerAfter.wood).toBeGreaterThan(buyerBefore.wood + 2490);
    // TRADE report delivered
    const report = await prisma.report.findFirst({
      where: { playerId: buyer.playerId, type: "TRADE" },
    });
    expect(report).toBeTruthy();

    // payment arrives at the seller
    await forceShipmentArrive(payment.shipment.id);
    const sellerAfter = await prisma.village.findUniqueOrThrow({ where: { id: seller.village.id } });
    expect(sellerAfter.clay).toBeGreaterThan(50000 - 5); // 50000 − 0 + 1500 (capped noise aside)

    // merchants come home and free capacity
    const returning = await prisma.tradeShipment.findMany({
      where: { homeVillageId: seller.village.id, status: "RETURNING" },
    });
    expect(returning.length).toBeGreaterThan(0);
    for (const s of returning) {
      await handleTradeReturn(s.id);
      expect((await prisma.tradeShipment.findUniqueOrThrow({ where: { id: s.id } })).status).toBe("RETURNING");
      await prisma.tradeShipment.update({ where: { id: s.id }, data: { arrivesAt: new Date(Date.now() - 1) } });
      await handleTradeReturn(s.id);
    }
    const free = await gameTx((tx) =>
      availableMerchants(seller.village.id, 3, tx),
    );
    expect(free).toBe(MERCHANTS_PER_LEVEL * 3);
  });

  it("direct resource send to an ally delivers; merchants are capacity-limited", async () => {
    const sender = await makeTrader();
    const friend = await makePlayer();
    // 3 levels × 2 merchants × 1000 carry = 6000 max in flight
    const tooBig = await app.inject({
      method: "POST",
      url: `/villages/${sender.village.id}/market/send`,
      headers: sender.auth,
      payload: { targetVillageId: friend.village.id, wood: 9000, clay: 0, iron: 0 },
    });
    expect(tooBig.statusCode).toBe(409);
    expect(tooBig.json().code).toBe("NO_MERCHANTS");

    const ok = await app.inject({
      method: "POST",
      url: `/villages/${sender.village.id}/market/send`,
      headers: sender.auth,
      payload: { targetVillageId: friend.village.id, wood: 4000, clay: 0, iron: 0 },
    });
    expect(ok.statusCode).toBe(201);
    const shipmentId = ok.json().shipment.id as string;
    await forceShipmentArrive(shipmentId);
    const friendVillage = await prisma.village.findUniqueOrThrow({ where: { id: friend.village.id } });
    // level-1 warehouse caps at 1000 — delivery is capped, not lost silently
    expect(friendVillage.wood).toBeGreaterThan(500);
  });

  it("villages without a market cannot trade", async () => {
    const p = await makePlayer();
    const res = await app.inject({
      method: "POST",
      url: `/villages/${p.village.id}/market/offers`,
      headers: p.auth,
      payload: { offer: { wood: 100, clay: 0, iron: 0 }, ask: { wood: 0, clay: 100, iron: 0 } },
    });
    expect(res.statusCode).toBe(409);
  });
});

describe("public events & competitions", () => {
  it("BARB_HUNT: wins against barbarians score; event end pays prizes and grants the winner badge", async () => {
    const hunter = await makePlayer();
    await prisma.player.update({
      where: { id: hunter.playerId },
      data: { protectionUntil: new Date(Date.now() - 1000) },
    });
    await prisma.villageUnit.create({
      data: { villageId: hunter.village.id, unitType: "AXE", count: 500 },
    });

    const event = await createEvent({
      worldId,
      type: "BARB_HUNT",
      startsInMinutes: 0,
      durationHours: 1,
      prizeWood: 9000,
      prizeClay: 0,
      prizeIron: 0,
    });
    await handleEventStart(event.id);

    const barb = await prisma.village.findFirstOrThrow({ where: { worldId, playerId: null } });
    await prisma.villageUnit.deleteMany({ where: { villageId: barb.id } });
    const sent = await gameTx((tx) =>
      sendCommand(tx, {
        playerId: hunter.playerId,
        originVillageId: hunter.village.id,
        targetVillageId: barb.id,
        kind: "ATTACK",
        units: { AXE: 500 },
      }),
    );
    await prisma.command.update({
      where: { id: sent.command.id },
      data: { arrivesAt: new Date() },
    });
    await handleCommandArrive(sent.command.id);

    const score = await prisma.eventScore.findUnique({
      where: { eventId_playerId: { eventId: event.id, playerId: hunter.playerId } },
    });
    expect(score?.score).toBe(1);

    // standings visible over the API
    const events = await app.inject({ method: "GET", url: "/events", headers: hunter.auth });
    expect(events.statusCode).toBe(200);
    const row = events.json().events.find((e: { id: string }) => e.id === event.id);
    expect(row.myScore).toBe(1);

    // finish: winner gets 50% of the pool + a permanent badge + a report
    await prisma.event.update({ where: { id: event.id }, data: { endsAt: new Date(Date.now() - 1) } });
    await handleEventEnd(event.id);
    const badge = await prisma.playerBadge.findFirst({ where: { playerId: hunter.playerId } });
    expect(badge?.label).toContain("winner");
    const report = await prisma.report.findFirst({
      where: { playerId: hunter.playerId, type: "SYSTEM" },
      orderBy: { createdAt: "desc" },
    });
    expect((report?.payload as { kind?: string }).kind).toBe("event-result");
    // double-end is a no-op (idempotent)
    expect(await handleEventEnd(event.id)).toBeNull();
  });
});

describe("custom worlds", () => {
  it("admin creates a world; players join it, switch context, and are isolated", async () => {
    const p = await makePlayer();
    await prisma.user.update({ where: { id: p.userId }, data: { role: "ADMIN" } });

    const created = await app.inject({
      method: "POST",
      url: "/admin/worlds",
      headers: p.auth,
      payload: { name: `Speed World ${uniq()}`, speed: 2, size: 300 },
    });
    expect(created.statusCode).toBe(201);
    const newWorldId = created.json().world.id as string;

    const joined = await app.inject({
      method: "POST",
      url: `/worlds/${newWorldId}/join`,
      headers: p.auth,
      payload: { playerName: `alt${uniq()}` },
    });
    expect(joined.statusCode).toBe(201);

    // context switched automatically on join: /me now reports the new world
    const me = await app.inject({ method: "GET", url: "/me", headers: p.auth });
    expect(me.json().world.id).toBe(newWorldId);
    expect(me.json().world.speed).toBe(2);
    expect(me.json().villages).toHaveLength(1);

    const event = await createEvent({
      worldId: newWorldId, type: "POINTS_SPRINT", startsInMinutes: 1, durationHours: 1,
      prizeWood: 0, prizeClay: 0, prizeIron: 0,
    });
    expect((await app.inject({ method: "GET", url: `/events/${event.id}/standings`, headers: p.auth })).statusCode).toBe(200);

    // switch back to the original world
    const back = await app.inject({
      method: "POST",
      url: `/worlds/${worldId}/switch`,
      headers: p.auth,
    });
    expect(back.statusCode).toBe(200);
    const meBack = await app.inject({ method: "GET", url: "/me", headers: p.auth });
    expect(meBack.json().world.id).toBe(worldId);
    expect((await app.inject({ method: "GET", url: `/events/${event.id}/standings`, headers: p.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/events/missing-event/standings", headers: p.auth })).statusCode).toBe(404);

    // worlds list shows both memberships
    const worlds = await app.inject({ method: "GET", url: "/worlds", headers: p.auth });
    const rows = worlds.json().worlds as Array<{ id: string; joined: boolean }>;
    expect(rows.find((w) => w.id === newWorldId)?.joined).toBe(true);
    expect(rows.find((w) => w.id === worldId)?.joined).toBe(true);
  });
});

describe("world chat + public profiles", () => {
  it("world chat round-trips and rejects profanity", async () => {
    const p = await makePlayer();
    const posted = await app.inject({
      method: "POST",
      url: "/world-chat",
      headers: p.auth,
      payload: { body: "anyone want to trade clay for iron?" },
    });
    expect(posted.statusCode).toBe(201);
    const list = await app.inject({ method: "GET", url: "/world-chat", headers: p.auth });
    expect(list.json().messages[0].body).toContain("trade clay");

    const dirty = await app.inject({
      method: "POST",
      url: "/world-chat",
      headers: p.auth,
      payload: { body: "fuck this world" },
    });
    expect(dirty.statusCode).toBe(400);
  });

  it("public player profile exposes badges but nothing private", async () => {
    const a = await makePlayer();
    const b = await makePlayer();
    await prisma.playerBadge.create({
      data: { playerId: b.playerId, kind: "event:TEST", label: "🏆 Test winner" },
    });
    const res = await app.inject({
      method: "GET",
      url: `/players/${b.playerId}`,
      headers: a.auth, // someone ELSE's profile
    });
    expect(res.statusCode).toBe(200);
    const profile = res.json();
    expect(profile.badges).toHaveLength(1);
    expect(profile).not.toHaveProperty("coinsMinted");
    expect(profile).not.toHaveProperty("protectionUntil");
  });
});
