import { describe, expect, it } from "vitest";
import { DEFAULT_BOT_CONFIG, type BotConfig } from "@warband/shared";
import { planMilitary } from "../src/bots/capabilities/military";
import { readCampaigns } from "../src/bots/capabilities/campaigns";
import { planBot } from "../src/bots/planner";
import type { BotObservation, ObservedVillage, TargetIntel } from "../src/bots/observe";
import type { BotState } from "../src/bots/types";

const at = new Date("2026-09-29T12:00:00Z");
function village(id = "home", x = 0): ObservedVillage {
  return { id, playerId: "me", worldId: "world", name: id, x, y: 0, points: 1000,
    loyalty: 100, wood: 50000, clay: 50000, iron: 50000, resourcesUpdatedAt: at, worldSpeed: 1,
    buildings: { HQ: 20, TIMBER: 20, CLAY: 20, IRON: 20, WAREHOUSE: 20, FARM: 20, BARRACKS: 15, ACADEMY: 1, MARKET: 10, WALL: 10 },
    rules: { ...DEFAULT_BOT_CONFIG.mechanics }, units: { AXE: 500, SPEAR: 100, SCOUT: 2, NOBLE: 1 },
    stationed: [], supportSent: [], marching: [], buildQueue: [], trainQueue: [],
    populationUsed: 704, populationCapacity: 4800, warehouseCapacity: 100000, freeMerchants: 10,
  };
}
function observation(): BotObservation {
  return { at, player: { id: "me", name: "Me", worldId: "world", allianceId: null, role: "MEMBER",
    coinsMinted: 1, livingNobles: 1, protectionUntil: new Date(0), shareIncomingAttacks: false,
    allianceJoinCooldownUntil: null, lastAllianceCreatedAt: null },
    world: { id: "world", name: "World", speed: 1, size: 500, status: "OPEN" }, villages: [village()], villageCount: 1,
    nextVillageCursor: null, targets: [{ id: "target", name: "Target", x: 1, y: 0, points: 100, playerId: null,
      ownerName: null, allianceId: null, isBot: false, canEngage: true }], intel: [], incoming: [], alliedIncoming: [],
    marketOffers: [], shipments: [], alliance: null, invites: [],
  };
}
const intelligence = (patch: Partial<TargetIntel> = {}): TargetIntel => ({ villageId: "target", reportId: "scout-1", source: "SCOUT",
  observedAt: at, confidence: 1, units: { SPEAR: 10 }, buildings: { WALL: 0 }, loyalty: 100, ...patch });
const commands = (o: BotObservation, config: BotConfig = DEFAULT_BOT_CONFIG, state: BotState = {}) =>
  planMilitary(o, config, state, 1).candidates.map(c => c.intent).filter(i => i.kind === "COMMAND");

describe("scouting and legal force decisions", () => {
  it("scouts unknown and stale defenders instead of treating absence as zero", () => {
    const o = observation();
    expect(commands(o)).toMatchObject([{ commandKind: "SCOUT", units: { SCOUT: 1 }, targetPlayerId: null }]);
    o.intel = [intelligence({ confidence: 0.3, observedAt: new Date(at.getTime() - 10 * 3_600_000) })];
    expect(commands(o)).toMatchObject([{ commandKind: "SCOUT" }]);
    o.villages[0].units.SCOUT = 0;
    expect(commands(o)).toEqual([]);
  });

  it("does not attack yourself, allies, prohibited targets, or humans without consent eligibility", () => {
    const o = observation();
    o.intel = [intelligence()];
    o.targets[0].playerId = "me";
    expect(commands(o)).toEqual([]);
    o.player.allianceId = "ally";
    o.targets[0] = { ...o.targets[0], playerId: "them", allianceId: "ally", isBot: true };
    expect(commands(o)).toEqual([]);
    o.targets[0] = { ...o.targets[0], allianceId: null, isBot: false, canEngage: undefined };
    const config = { ...DEFAULT_BOT_CONFIG, engagement: { ...DEFAULT_BOT_CONFIG.engagement, targetClasses: ["human"] as const as unknown as BotConfig["engagement"]["targetClasses"] } };
    expect(commands(o, config)).toEqual([]);
    o.targets[0].canEngage = true;
    expect(commands(o, config)).toMatchObject([{ commandKind: "ATTACK", targetPlayerId: "them" }]);
    o.targets[0].canEngage = false;
    expect(commands(o, config)).toEqual([]);
  });

  it("keeps reserves, never launches stationed support, and refuses a losing battle", () => {
    const o = observation();
    o.intel = [intelligence()];
    o.villages[0].stationed = [{ villageId: "home", unitType: "LIGHT_CAV", count: 9999, supportFromVillageId: "ally" }];
    const attack = commands(o)[0];
    expect(attack).toMatchObject({ commandKind: "ATTACK", units: { AXE: 400, SPEAR: 40, NOBLE: 1 } });
    expect(attack.units).not.toHaveProperty("LIGHT_CAV");
    o.intel = [intelligence({ units: { SPEAR: 100000 }, buildings: { WALL: 20 } })];
    expect(commands(o)).toEqual([]);
    expect(planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).waitReason).toContain("preserving a noble");
  });

  it("produces deterministic proposals without mutating input state or observations", () => {
    const o = observation();
    const before = JSON.stringify(o);
    const state = { retained: "yes" };
    const first = planMilitary(o, DEFAULT_BOT_CONFIG, state, 77);
    expect(planMilitary(o, DEFAULT_BOT_CONFIG, state, 77)).toEqual(first);
    expect(JSON.stringify(o)).toBe(before);
    expect(state).toEqual({ retained: "yes" });
    expect(first.state.retained).toBe("yes");
  });
});

describe("durable conquest campaign", () => {
  it("commits only a selected proposal and keeps a loyalty target ahead of nearer alternatives", () => {
    const o = observation(), config = structuredClone(DEFAULT_BOT_CONFIG);
    o.villages[0].buildings.TIMBER = 16;
    expect(readCampaigns(planMilitary(o, config, {}, 1).state)).toEqual([]);
    const build = planBot(o, config, {}, 1);
    expect(build.intents[0].kind).toBe("BUILD");
    expect(readCampaigns(build.state)).toEqual([]);
    config.behavior.weights.scouting = 10;
    const scout = planBot(o, config, {}, 2);
    expect(scout.intents[0]).toMatchObject({ commandKind: "SCOUT" });
    expect(readCampaigns(scout.state)[0].targetId).toBe("target");
    o.targets[0].x = 10;
    o.targets.push({ ...o.targets[0], id: "closer", x: 1 });
    o.intel = [intelligence({ loyalty: 25 }), intelligence({ villageId: "closer" })];
    expect(commands(o, config, scout.state).find(i => i.commandKind === "ATTACK")).toMatchObject({ targetVillageId: "target" });
  });
  it("scouts, waits on outbound and returning commitments, repeats loyalty attacks, then reinforces a capture", () => {
    const o = observation();
    const scouting = planBot(o, DEFAULT_BOT_CONFIG, {}, 1);
    expect(readCampaigns(scouting.state)[0].stage).toBe("assembling");
    const march = { id: "command", kind: "SCOUT", originVillageId: "home", targetVillageId: "target", departedAt: at,
      arrivesAt: new Date(at.getTime() + 60000), units: [{ unitType: "SCOUT", count: 1 }] };
    o.villages[0].marching = [march];
    const waiting = planMilitary(o, DEFAULT_BOT_CONFIG, scouting.state, 2);
    expect(readCampaigns(waiting.state)[0].stage).toBe("scouting");
    expect(commands(o, DEFAULT_BOT_CONFIG, scouting.state)).toEqual([]);
    o.intel = [intelligence()];
    o.villages[0].marching = [{ ...march, kind: "RETURN", originVillageId: "target", targetVillageId: "home" }];
    const returning = planMilitary(o, DEFAULT_BOT_CONFIG, waiting.state, 3);
    expect(readCampaigns(returning.state)[0].stage).toBe("returning");
    expect(commands(o, DEFAULT_BOT_CONFIG, waiting.state)).toEqual([]);
    o.villages[0].marching = [];
    const attack = planMilitary(o, DEFAULT_BOT_CONFIG, returning.state, 4);
    expect(attack.candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "ATTACK" && c.intent.units.NOBLE === 1)).toBe(true);
    o.villages[0].marching = [{ ...march, kind: "ATTACK", units: [{ unitType: "NOBLE", count: 1 }, { unitType: "AXE", count: 400 }] }];
    const marching = planMilitary(o, DEFAULT_BOT_CONFIG, attack.state, 5);
    expect(readCampaigns(marching.state)[0].stage).toBe("marching");
    o.intel = [intelligence({ source: "BATTLE", reportId: "battle-1", loyalty: 70, units: {} })];
    o.villages[0].marching = [];
    const repeat = planMilitary(o, DEFAULT_BOT_CONFIG, marching.state, 6);
    expect(repeat.candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "ATTACK")).toBe(true);
    expect(readCampaigns(repeat.state)[0]).toMatchObject({ lastReportId: "battle-1", targetId: "target" });
    o.targets[0].playerId = "me";
    const captured = planMilitary(o, DEFAULT_BOT_CONFIG, repeat.state, 7);
    expect(readCampaigns(captured.state)[0].stage).toBe("captured");
    expect(captured.candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "SUPPORT" && c.intent.targetVillageId === "target")).toBe(true);
    expect(captured.candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "ATTACK")).toBe(false);
  });

  it("abandons a campaign when target ownership changes to a different player", () => {
    const o = observation();
    const state = planBot(o, DEFAULT_BOT_CONFIG, {}, 1).state;
    o.targets[0] = { ...o.targets[0], playerId: "new-owner", isBot: true, canEngage: false };
    const result = planMilitary(o, DEFAULT_BOT_CONFIG, state, 2);
    expect(readCampaigns(result.state)).toEqual([]);
    expect(commands(o, DEFAULT_BOT_CONFIG, state)).toEqual([]);
  });
});

describe("visible threat defense", () => {
  it("retaliation changes safe target preference using only a visible hostile origin", () => {
    const o = observation(), config = structuredClone(DEFAULT_BOT_CONFIG);
    o.villages[0].units.NOBLE = 0;
    o.villages.push(village("defend", 20)); o.villageCount = 2;
    o.targets.push({ ...o.targets[0], id: "aggressor", x: 3 });
    o.intel = [intelligence(), intelligence({ villageId: "aggressor" })];
    o.incoming = [{ id: "attack", kind: "ATTACK", targetVillageId: "defend", target: o.villages[1], origin: o.targets[1], attackerName: "Enemy", arrivesAt: new Date(+at + 60000) }];
    config.behavior.retaliation = 0;
    expect(commands(o, config).find(i => i.commandKind === "ATTACK")).toMatchObject({ targetVillageId: "target" });
    config.behavior.retaliation = 1;
    expect(commands(o, config).find(i => i.commandKind === "ATTACK")).toMatchObject({ targetVillageId: "aggressor" });
    o.incoming[0].origin = undefined;
    expect(commands(o, config).find(i => i.commandKind === "ATTACK")).toMatchObject({ targetVillageId: "target" });
  });
  it("fits smaller troop batches to spending surplus and lets urgent defense use savings", () => {
    const o = observation(), config = structuredClone(DEFAULT_BOT_CONFIG), v = o.villages[0];
    v.units = {}; Object.assign(v, { wood: 500, clay: 500, iron: 500 });
    o.player.livingNobles = 0;
    const reservation = { economyReservations: { home: { wood: 300, clay: 300, iron: 300 } } };
    const recruits = planMilitary(o, config, reservation, 1).candidates.filter(c => c.intent.kind === "TRAIN");
    expect(recruits.length).toBeGreaterThan(0);
    expect(recruits.every(c => c.intent.kind === "TRAIN" && c.intent.count < 20)).toBe(true);
    o.incoming = [{ id: "attack", kind: "ATTACK", targetVillageId: v.id, target: v, attackerName: "Enemy", arrivesAt: new Date(+at + 86400000) }];
    const defense = planBot(o, config, {}, 2);
    expect(defense.intents[0]).toMatchObject({ kind: "TRAIN" });
    expect(defense.intents[0].reason).toContain("before a visible incoming");
  });
  it("reinforces before arrival, retains donor reserves, and keeps a threatened origin home", () => {
    const o = observation();
    o.villages.push(village("defend", 1));
    o.incoming = [{ id: "threat", kind: "ATTACK", targetVillageId: "defend", target: o.villages[1], attackerName: "Unknown army",
      arrivesAt: new Date(at.getTime() + 60 * 60_000) }];
    const result = planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1);
    const support = result.candidates.find(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "SUPPORT");
    expect(support).toMatchObject({ score: 120, priority: "urgent", intent: { originVillageId: "home", targetVillageId: "defend", units: { SPEAR: 50 } } });
    expect(result.candidates.some(c => c.intent.kind === "COMMAND" && c.intent.originVillageId === "defend")).toBe(false);
    o.incoming[0].arrivesAt = new Date(at.getTime() + 60000);
    expect(planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "SUPPORT")).toBe(false);
  });

  it("recalls stranded support without pretending it is launchable at home", () => {
    const o = observation();
    o.villages[0].supportSent = [{ villageId: "target", supportFromVillageId: "home", unitType: "SWORD", count: 20 }];
    const recall = planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).candidates.find(c => c.intent.kind === "RECALL_SUPPORT");
    expect(recall?.intent).toMatchObject({ hostVillageId: "target", originVillageId: "home" });
    expect(o.villages[0].units.SWORD).toBeUndefined();
  });

  it("does not repeatedly send reinforcements when its support is already committed", () => {
    const o = observation();
    const colony = village("colony", 1);
    colony.loyalty = 25;
    colony.units = {};
    o.villages.push(colony);
    o.villages[0].supportSent = [{ villageId: "colony", supportFromVillageId: "home", unitType: "SPEAR", count: 40 }];
    expect(planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).candidates.some(c => c.intent.kind === "COMMAND" && c.intent.commandKind === "SUPPORT")).toBe(false);
  });

  it("recruits non-noble troops only within population and queue capacity", () => {
    const o = observation();
    o.villages[0].units = {};
    const train = planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).candidates.filter(c => c.intent.kind === "TRAIN");
    expect(train.length).toBeGreaterThan(0);
    expect(train.every(c => c.intent.kind === "TRAIN" && c.intent.unitType !== "NOBLE" && c.intent.count <= 20)).toBe(true);
    o.villages[0].populationUsed = o.villages[0].populationCapacity;
    expect(planMilitary(o, DEFAULT_BOT_CONFIG, {}, 1).candidates.some(c => c.intent.kind === "TRAIN")).toBe(false);
  });
});
