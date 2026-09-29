import { describe, expect, it } from "vitest";
import { BOT_BEHAVIOR_TEMPLATES, BUILDINGS, COIN_COST, DEFAULT_BOT_CONFIG, STARTING_BUILDINGS, UNITS,
  buildCostFor, buildTimeSecFor, farmCapacity, productionPerHour, trainTimeSec, unitCost, warehouseCapacity,
  type BotConfig, type BuildingType } from "@warband/shared";
import type { BotObservation, ObservedVillage } from "../src/bots/observation-types";
import type { BotState } from "../src/bots/types";
import { planBot } from "../src/bots/planner";
import { planEconomy, reservationFor, storageLevelFor } from "../src/bots/capabilities/economy";
import { planLogistics } from "../src/bots/capabilities/logistics";

const at = new Date("2026-09-29T12:00:00Z");
function village(id = "home", mature = false): ObservedVillage {
  const buildings = Object.fromEntries(Object.keys(BUILDINGS).map(type => [type, mature ?
    type === "HQ" ? 20 : type === "BARRACKS" ? 15 : type === "WAREHOUSE" ? 21 : type === "ACADEMY" ? 1 :
      ["TIMBER", "CLAY", "IRON"].includes(type) ? 25 : type === "FARM" ? 2 : type === "MARKET" ? 3 : 10 :
    STARTING_BUILDINGS.includes(type as BuildingType) ? 1 : 0])) as Record<BuildingType, number>;
  return { id, worldId: "world", playerId: "bot", name: id, x: 0, y: 0, points: mature ? 3000 : 26,
    loyalty: 100, wood: 500, clay: 500, iron: 500, resourcesUpdatedAt: at, worldSpeed: 1, buildings,
    rules: structuredClone(DEFAULT_BOT_CONFIG.mechanics), units: {}, stationed: [], supportSent: [], marching: [],
    buildQueue: [], trainQueue: [], populationUsed: 0, populationCapacity: farmCapacity(buildings.FARM),
    warehouseCapacity: warehouseCapacity(buildings.WAREHOUSE), freeMerchants: buildings.MARKET * 2 };
}
function observation(v = village()): BotObservation {
  return { at, player: { id: "bot", name: "Bot", worldId: "world", allianceId: null, role: "MEMBER", coinsMinted: 0,
    livingNobles: 0, protectionUntil: new Date(0), shareIncomingAttacks: false,
    allianceJoinCooldownUntil: null, lastAllianceCreatedAt: null },
    world: { id: "world", name: "Test", speed: 1, size: 1000, status: "OPEN" },
    villages: [v], villageCount: 1, nextVillageCursor: null, targets: [], intel: [], incoming: [], alliedIncoming: [],
    marketOffers: [], shipments: [], alliance: null, invites: [] };
}
function config(): BotConfig { const c = structuredClone(DEFAULT_BOT_CONFIG); c.randomness.intensity = 0; return c; }

describe("economic development and saving", () => {
  it("derives actual Academy, coin and noble storage thresholds and custom capacity", () => {
    expect(storageLevelFor(BUILDINGS.ACADEMY.baseCost)).toBe(17);
    expect(storageLevelFor(COIN_COST)).toBe(18);
    expect(storageLevelFor(UNITS.NOBLE.cost)).toBe(21);
    expect(storageLevelFor(COIN_COST, 2)).toBe(15);
    expect(storageLevelFor({ wood: 1_000_000, clay: 0, iron: 0 })).toBeNull();
  });
  it("keeps expensive coins and nobles reserved while cheaper troop batches remain affordable", () => {
    const v = village("home", true), o = observation(v), c = config();
    Object.assign(v, { wood: 27999, clay: 29999, iron: 24999 });
    const saved = planBot(o, c, {}, 1);
    expect(saved.intents).toEqual([]);
    expect(saved.waitReason).toContain("coin:saving-resources");
    expect(reservationFor(saved.state, v.id)).toEqual(COIN_COST);
    Object.assign(v, COIN_COST);
    const coin = planBot(o, c, saved.state, 2);
    expect(coin.intents[0]?.kind).toBe("MINT");
    o.player.coinsMinted = 1;
    Object.assign(v, { wood: 39999, clay: 49999, iron: 59999 });
    const nobleSaving = planBot(o, c, coin.state, 3);
    expect(nobleSaving.intents).toEqual([]);
    expect(reservationFor(nobleSaving.state, v.id)).toEqual(UNITS.NOBLE.cost);
    Object.assign(v, UNITS.NOBLE.cost);
    expect(planBot(o, c, nobleSaving.state, 4).intents[0]).toMatchObject({ kind: "TRAIN", unitType: "NOBLE", count: 1 });
  });
  it("waits for real prerequisites and queued storage instead of issuing illegal builds or minting", () => {
    const v = village("home", true), o = observation(v);
    v.buildings.ACADEMY = 0; v.buildings.HQ = 19;
    v.buildQueue = [{ id: "hq", buildingType: "HQ", targetLevel: 20, startsAt: at, completesAt: new Date(+at + 60000) }];
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    let result = planEconomy(o, config(), {}, 1);
    expect(result.candidates).toEqual([]);
    expect(result.waitReason).toContain("prerequisite-queued:HQ");
    v.buildings.HQ = 20; v.buildings.ACADEMY = 1; v.buildings.WAREHOUSE = 17;
    v.warehouseCapacity = warehouseCapacity(17);
    v.buildQueue = [{ id: "storage", buildingType: "WAREHOUSE", targetLevel: 18, startsAt: at, completesAt: new Date(+at + 60000) }];
    result = planEconomy(o, config(), result.state, 2);
    expect(result.candidates).toEqual([]);
    expect(result.waitReason).toContain("warehouse-under-construction");
  });
  it("replans expired savings with finite expiry and explicit progress diagnostics", () => {
    const o = observation(village("home", true));
    const first = planEconomy(o, config(), {}, 1);
    const goal = (first.state.economyGoals as Record<string, any>).home;
    expect(Date.parse(goal.expiresAt)).toBeGreaterThan(+at);
    o.at = new Date(Date.parse(goal.expiresAt) + 1);
    o.villages[0].wood += 100;
    const next = planEconomy(o, config(), first.state, 2);
    const renewed = (next.state.economyGoals as Record<string, any>).home;
    expect(renewed.renewals).toBe(1);
    expect(renewed.progress).toBeGreaterThan(goal.progress);
    expect(renewed.lastProgressAt).toBe(o.at.toISOString());
    expect(next.waitReason).toContain("replanned-expired-goal");
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(+o.at);
  });
  it("recovers empty essential infrastructure and exposes bounded page roles", () => {
    const v = village(); v.buildings.TIMBER = 0;
    const o = observation(v); o.nextVillageCursor = "next";
    const result = planEconomy(o, config(), {}, 1);
    expect(result.candidates[0].intent).toMatchObject({ kind: "BUILD", buildingType: "TIMBER" });
    expect(result.state.villageRoles).toEqual({ home: "capital" });
    expect(result.state.villageCursor).toBe("next");
  });

  // This simulation applies the public game's costs, prerequisites, sequential
  // queues and hourly production. It is a progression acceptance test, rather
  // than an assertion of the planner's preferred intermediate build order.
  it.each(Object.keys(BOT_BEHAVIOR_TEMPLATES).flatMap(archetype => ["frontier", "river", "mountain"].map(seed => ({ archetype, seed }))))("reaches a paid noble from a normal start: $archetype / $seed", ({ archetype, seed }) => {
    const c = config(); c.behavior = structuredClone(BOT_BEHAVIOR_TEMPLATES[archetype as keyof typeof BOT_BEHAVIOR_TEMPLATES]);
    c.randomness.seed = seed; c.randomness.intensity = 0.25;
    const o = observation(); const v = o.villages[0]; let state: BotState = {};
    let minted = false, academy = false, noble = false;
    for (let hour = 0; hour < 16000 && !noble; hour++) {
      o.at = new Date(+at + hour * 3600_000);
      for (const item of v.buildQueue.filter(q => +q.completesAt <= +o.at)) v.buildings[item.buildingType as BuildingType] = item.targetLevel;
      v.buildQueue = v.buildQueue.filter(q => +q.completesAt > +o.at);
      for (const item of v.trainQueue.filter(q => +q.completesAt <= +o.at)) {
        const type = item.unitType as keyof typeof UNITS; v.units[type] = (v.units[type] ?? 0) + item.count;
      }
      v.trainQueue = v.trainQueue.filter(q => +q.completesAt > +o.at);
      v.warehouseCapacity = warehouseCapacity(v.buildings.WAREHOUSE);
      v.populationCapacity = farmCapacity(v.buildings.FARM);
      v.freeMerchants = v.buildings.MARKET * 2;
      for (const [resource, producer] of [["wood", "TIMBER"], ["clay", "CLAY"], ["iron", "IRON"]] as const)
        v[resource] = Math.min(v.warehouseCapacity, v[resource] + productionPerHour(v.buildings[producer]));
      const result = planBot(o, c, state, hour); state = result.state;
      expect(result.intents.length).toBeLessThanOrEqual(c.activity.maxActionsPerDecision);
      const action = result.intents[0]; if (!action) continue;
      let cost;
      if (action.kind === "BUILD") {
        const targetLevel = v.buildings[action.buildingType] + v.buildQueue.filter(q => q.buildingType === action.buildingType).length + 1;
        for (const [type, level] of Object.entries(BUILDINGS[action.buildingType].requires)) expect(v.buildings[type as BuildingType]).toBeGreaterThanOrEqual(level!);
        expect(v.buildQueue.length).toBeLessThan(v.rules.buildQueueSlots);
        cost = buildCostFor(action.buildingType, targetLevel);
        const startsAt = v.buildQueue.at(-1)?.completesAt ?? o.at;
        v.buildQueue.push({ id: String(hour), buildingType: action.buildingType, targetLevel, startsAt,
          completesAt: new Date(+startsAt + Math.max(1, buildTimeSecFor(action.buildingType, targetLevel, v.buildings.HQ)) * 1000) });
        if (action.buildingType === "ACADEMY") academy = true;
      } else if (action.kind === "MINT") {
        expect(v.buildings.ACADEMY).toBe(1); cost = COIN_COST; o.player.coinsMinted++; minted = true;
      } else if (action.kind === "TRAIN") {
        cost = unitCost({ [action.unitType]: action.count });
        expect(v.populationUsed + UNITS[action.unitType].pop * action.count).toBeLessThanOrEqual(v.populationCapacity);
        v.populationUsed += UNITS[action.unitType].pop * action.count;
        const startsAt = v.trainQueue.at(-1)?.completesAt ?? o.at;
        v.trainQueue.push({ id: String(hour), unitType: action.unitType, count: action.count, startsAt,
          completesAt: new Date(+startsAt + trainTimeSec(UNITS[action.unitType].baseTrainSec, action.count, v.buildings.BARRACKS) * 1000) });
        if (action.unitType === "NOBLE") { o.player.livingNobles++; noble = true; }
      } else if (action.kind === "CREATE_OFFER") {
        cost = action.offer;
        o.marketOffers.push({ id: String(hour), villageId: v.id, createdAt: o.at,
          offerWood: action.offer.wood, offerClay: action.offer.clay, offerIron: action.offer.iron,
          askWood: action.ask.wood, askClay: action.ask.clay, askIron: action.ask.iron,
          village: { id: v.id, name: v.name, x: v.x, y: v.y, points: v.points, playerId: "bot", ownerName: "Bot", allianceId: null, isBot: true } });
      } else if (action.kind === "CANCEL_OFFER") {
        const offer = o.marketOffers.find(item => item.id === action.offerId)!;
        v.wood = Math.min(v.warehouseCapacity, v.wood + offer.offerWood);
        v.clay = Math.min(v.warehouseCapacity, v.clay + offer.offerClay);
        v.iron = Math.min(v.warehouseCapacity, v.iron + offer.offerIron);
        o.marketOffers = o.marketOffers.filter(item => item.id !== action.offerId);
        continue;
      } else throw new Error(`Unexpected action in isolated village: ${action.kind}`);
      for (const resource of ["wood", "clay", "iron"] as const) {
        expect(v[resource]).toBeGreaterThanOrEqual(cost[resource]); v[resource] -= cost[resource];
      }
    }
    expect({ academy, minted, noble }).toEqual({ academy: true, minted: true, noble: true });
  }, 20_000);
});

describe("deterministic bounded planning and legal logistics", () => {
  it("replaces a lost capital immediately and bounds uncertainty to a page cycle", () => {
    const o = observation(village("replacement", true));
    const state = { capitalVillageId: "lost", capitalLastSeenAt: +at };
    expect(planBot(o, config(), state, 1).state.capitalVillageId).toBe("replacement");
    o.villageCount = 4;
    let next: BotState = state;
    for (let page = 1; page <= 5; page++) next = planBot(o, config(), next, page).state;
    expect(next.capitalVillageId).toBe("replacement");
  });
  it("releases impossible storage reservations so ordinary recruitment can continue", () => {
    const v = village("home", true), o = observation(v);
    v.buildings.WAREHOUSE = BUILDINGS.WAREHOUSE.maxLevel;
    v.warehouseCapacity = 20000;
    Object.assign(v, { wood: 20000, clay: 20000, iron: 20000 });
    const result = planBot(o, config(), {}, 1);
    expect(reservationFor(result.state, v.id)).toEqual({ wood: 0, clay: 0, iron: 0 });
    expect(result.intents[0]?.kind).toBe("TRAIN");
  });
  it.each(["military", "scouting", "expansion", "economy"] as const)("%s weight changes the chosen strategy", weight => {
    const v = village("home", true), o = observation(v), c = config();
    v.buildings.TIMBER = 16;
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    o.player.livingNobles = 1; o.player.coinsMinted = 1;
    v.units = { AXE: 200, SPEAR: 100, SCOUT: 2, NOBLE: 1 };
    o.targets = [{ id: "target", name: "Target", x: 1, y: 0, points: 10, playerId: null, ownerName: null, allianceId: null, isBot: false, canEngage: true }];
    if (weight !== "scouting") o.intel = [{ villageId: "target", reportId: "intel", source: "SCOUT", observedAt: at, confidence: 1, units: {}, buildings: { WALL: 0 } }];
    if (weight === "military") {
      o.targets = []; v.units = {}; c.behavior.militaryComposition.SCOUT = 0;
      c.behavior.offensePreference = 1; c.behavior.defensePreference = 1;
    }
    c.behavior.weights[weight] = 0;
    const low = planBot(o, c, {}, 1).intents[0];
    c.behavior.weights[weight] = 10;
    const high = planBot(o, c, {}, 1).intents[0];
    expect(high).not.toEqual(low);
    expect(weight === "economy" ? high?.kind : low?.kind).toBe("BUILD");
    expect(weight === "economy" ? low?.kind : high?.kind).toBe(weight === "military" ? "TRAIN" : "COMMAND");
  });
  it("defense weight favors garrisoning a capture without suppressing visible emergencies", () => {
    const v = village("home", true), colony = village("colony", true), o = observation(v), c = config();
    v.buildings.TIMBER = 16; v.units = { SPEAR: 100, SCOUT: 2 };
    colony.buildings.MARKET = 10; colony.loyalty = 25;
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    Object.assign(colony, { wood: 0, clay: 0, iron: 0 });
    o.villages.push(colony); o.villageCount = 2; o.player.livingNobles = 1;
    const state = { capitalVillageId: "home", capitalLastSeenAt: +at };
    c.behavior.weights.defense = 0;
    expect(planBot(o, c, state, 1).intents[0]?.kind).toBe("BUILD");
    c.behavior.weights.defense = 10;
    expect(planBot(o, c, state, 1).intents[0]).toMatchObject({ kind: "COMMAND", commandKind: "SUPPORT" });
    c.behavior.weights.defense = 0; c.behavior.weights.economy = 10;
    o.incoming = [{ id: "attack", kind: "ATTACK", targetVillageId: colony.id, target: colony, attackerName: "Enemy", arrivesAt: new Date(+at + 3600000) }];
    expect(planBot(o, c, state, 1).intents[0]).toMatchObject({ kind: "COMMAND", commandKind: "SUPPORT" });
  });
  it.each(["weight", "spending"])("logistics %s changes building versus supplying a developing village", control => {
    const v = village("home", true), colony = village("colony"), o = observation(v), c = config();
    c.behavior.logisticsPreference = 1;
    v.buildings.TIMBER = 16; v.units = { SCOUT: 2 };
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    Object.assign(colony, { wood: 0, clay: 0, iron: 0 });
    o.villages.push(colony); o.villageCount = 2; o.player.livingNobles = 1;
    const state = { capitalVillageId: "home", capitalLastSeenAt: +at };
    if (control === "weight") c.behavior.weights.logistics = 0;
    else c.behavior.spending = { economy: 1, military: 0, logistics: 0 };
    expect(planBot(o, c, state, 1).intents[0]?.kind).toBe("BUILD");
    if (control === "weight") c.behavior.weights.logistics = 10;
    else c.behavior.spending = { economy: 0, military: 0, logistics: 1 };
    expect(planBot(o, c, state, 1).intents[0]?.kind).toBe("SEND_RESOURCES");
  });
  it("economy and military spending shares choose development versus recruitment", () => {
    const v = village("home", true), o = observation(v), c = config();
    v.buildings.TIMBER = 16;
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    o.player.livingNobles = 1;
    c.behavior.militaryComposition.SCOUT = 0;
    c.behavior.weights.military = 9; c.behavior.offensePreference = 1; c.behavior.defensePreference = 1;
    c.behavior.spending = { economy: 1, military: 0, logistics: 0 };
    expect(planBot(o, c, {}, 1).intents[0]?.kind).toBe("BUILD");
    c.behavior.spending = { economy: 0, military: 1, logistics: 0 };
    expect(planBot(o, c, {}, 1).intents[0]?.kind).toBe("TRAIN");
  });
  it("does not let quickly returning raids starve an affordable development goal", () => {
    const v = village("home", true), o = observation(v), c = config();
    c.behavior = structuredClone(BOT_BEHAVIOR_TEMPLATES.conqueror);
    v.buildings.TIMBER = 16;
    Object.assign(v, { wood: 60000, clay: 60000, iron: 60000 });
    v.units = { SCOUT: 10, AXE: 1000, SPEAR: 1000, SWORD: 1000, LIGHT_CAV: 1000 };
    o.player.livingNobles = 1;
    o.targets = [{ id: "nearby", name: "Nearby", x: 1, y: 0, points: 26, playerId: null, ownerName: null, allianceId: null, isBot: false }];
    o.intel = [{ villageId: "nearby", reportId: "scout", source: "SCOUT", observedAt: at, confidence: 1, units: {}, buildings: { WALL: 0 } }];
    const first = planBot(o, c, {}, 1);
    expect(first.intents[0]).toMatchObject({ kind: "COMMAND", commandKind: "ATTACK" });
    // All raiders have legally returned; the same raid remains continuously viable.
    o.at = new Date(+at + c.activity.intervalSeconds * 1000);
    expect(planBot(o, c, first.state, 2).intents[0]).toMatchObject({ kind: "BUILD", buildingType: "TIMBER" });
  });
  it("is pure and replayable, pauses safely and never spends two actions from one snapshot", () => {
    const o = observation(), c = config(), state = { otherCapability: "retained" };
    const before = structuredClone({ o, c, state });
    const first = planBot(o, c, state, 10);
    expect(planBot(o, c, state, 10)).toEqual(first);
    expect({ o, c, state }).toEqual(before);
    expect(first.intents.length).toBe(1);
    c.activity.paused = true;
    expect(planBot(o, c, state, 11).intents).toEqual([]);
  });
  it("rotates equally ready villages", () => {
    const o = observation(); o.villages.push(village("second"), village("third"), village("fourth")); o.villageCount = 4;
    let state: BotState = {};
    const visited = new Set();
    for (let sequence = 1; sequence <= 4; sequence++) {
      state = planBot(o, config(), state, sequence).state;
      visited.add(state.lastActionVillageId);
    }
    expect(visited).toEqual(new Set(o.villages.map(v => v.id)));
  });
  it("transfers only unreserved surplus within merchant and destination capacity", () => {
    const source = village("source", true), target = village("target", true);
    Object.assign(source, { wood: 10000, clay: 10000, iron: 10000, freeMerchants: 1 });
    Object.assign(target, { wood: 0, clay: 10000, iron: 10000 });
    const o = observation(source); o.villages.push(target); o.villageCount = 2;
    const state = { economyReservations: { source: { wood: 9500, clay: 10000, iron: 10000 }, target: { wood: 5000, clay: 0, iron: 0 } } };
    const result = planLogistics(o, config(), state, 1);
    expect(result.candidates.find(v => v.intent.kind === "SEND_RESOURCES")?.intent).toMatchObject({ wood: 500, clay: 0, iron: 0 });
    o.shipments.push({ id: "incoming", fromVillageId: "other", toVillageId: "target", homeVillageId: "other",
      merchantCount: 5, status: "MARCHING", arrivesAt: new Date(+at + 1000), wood: 5000, clay: 0, iron: 0 });
    expect(planLogistics(o, config(), state, 2).candidates.filter(v => v.intent.kind === "SEND_RESOURCES")).toEqual([]);
  });
  it("accepts useful affordable exchanges, creates balanced offers and cancels stale escrow", () => {
    const v = village("home", true); Object.assign(v, { wood: 0, clay: 10000, iron: 10000 });
    const o = observation(v);
    const state = { economyReservations: { home: { wood: 5000, clay: 1000, iron: 1000 } } };
    const created = planLogistics(o, config(), state, 1).candidates.find(c => c.intent.kind === "CREATE_OFFER");
    expect(created?.intent.kind).toBe("CREATE_OFFER");
    o.marketOffers.push({ id: "offer", villageId: "seller", offerWood: 1000, offerClay: 0, offerIron: 0,
      askWood: 0, askClay: 1000, askIron: 0, createdAt: at,
      village: { id: "seller", name: "Seller", x: 0, y: 0, points: 1000, playerId: "seller-owner", ownerName: "Seller", allianceId: null, isBot: false } });
    expect(planLogistics(o, config(), state, 2).candidates.some(c => c.intent.kind === "ACCEPT_OFFER")).toBe(true);
    o.marketOffers[0].askWood = 1;
    expect(planLogistics(o, config(), state, 3).candidates.some(c => c.intent.kind === "ACCEPT_OFFER")).toBe(false);
    o.marketOffers[0].villageId = v.id; o.marketOffers[0].village.playerId = "bot";
    expect(planLogistics(o, config(), state, 4).candidates.find(c => c.intent.kind === "CANCEL_OFFER")?.intent).toMatchObject({ offerId: "offer" });
  });
});
