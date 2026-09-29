import { describe, expect, it } from "vitest";
import { DEFAULT_BOT_CONFIG } from "@warband/shared";
import { planCooperation } from "../src/bots/capabilities/cooperation";
import { defenseCandidates } from "../src/bots/capabilities/defense";
import type { BotObservation } from "../src/bots/observation-types";

const at = new Date("2026-09-29T12:00:00Z");
const config = () => structuredClone(DEFAULT_BOT_CONFIG);
function observation(): BotObservation {
  return { at, player: { id: "me", name: "Me", worldId: "world", allianceId: null, role: "MEMBER",
    coinsMinted: 0, livingNobles: 0, protectionUntil: new Date(0), shareIncomingAttacks: false,
    allianceJoinCooldownUntil: null, lastAllianceCreatedAt: null },
    world: { id: "world", name: "World", speed: 1, size: 500, status: "OPEN", alliancesAllowed: true },
    villages: [{ id: "home", worldId: "world", playerId: "me", name: "Home", x: 0, y: 0, points: 500,
      loyalty: 100, wood: 2000, clay: 2000, iron: 2000, resourcesUpdatedAt: at, worldSpeed: 1,
      buildings: { HQ: 1, TIMBER: 1, CLAY: 1, IRON: 1, WAREHOUSE: 10, FARM: 10, BARRACKS: 1, ACADEMY: 0, MARKET: 1, WALL: 1 },
      units: { SPEAR: 100 }, stationed: [], supportSent: [], marching: [], buildQueue: [], trainQueue: [],
      populationUsed: 100, populationCapacity: 1000, warehouseCapacity: 10000, freeMerchants: 2,
      rules: structuredClone(DEFAULT_BOT_CONFIG.mechanics) }], villageCount: 1, nextVillageCursor: null,
    targets: [{ id: "near", playerId: "neighbour", name: "Near", ownerName: "Neighbour", x: 1, y: 0,
      points: 100, allianceId: null, isBot: false }], intel: [], incoming: [], alliedIncoming: [], marketOffers: [],
    shipments: [], alliance: null, invites: [], nearbyAlliances: [], allianceApplications: [] };
}
function allied(o: BotObservation) {
  o.player.allianceId = "local";
  o.alliance = { id: "local", tag: "LOC", name: "Local", members: [{ id: "me", name: "Me", points: 500, role: "MEMBER" }] };
  o.targets[0].allianceId = "local";
}
const actions = (o: BotObservation, c = config(), state = {}) => planCooperation(o, c, state, 1).candidates.map(c => c.intent);

describe("autonomous legitimate alliances", () => {
  it("honors both policy switches and drops previous cooperative goals", () => {
    const o = observation(); allied(o);
    const c = config(); c.engagement.alliances = false;
    expect(planCooperation(o, c, { cooperationGoals: [{ allianceId: "local" }] }, 1)).toMatchObject({ candidates: [], state: { cooperationGoals: [] } });
    o.world.alliancesAllowed = false;
    expect(actions(o)).toEqual([]);
  });
  it("accepts its own invitation but waits for a pending application and join cooldown", () => {
    const o = observation();
    o.invites = [{ id: "invite", allianceId: "local", kind: "INVITE", expiresAt: new Date(+at + 3600000),
      alliance: { id: "local", tag: "LOC", name: "Local" } }];
    expect(actions(o)).toMatchObject([{ kind: "ALLIANCE_ACCEPT", inviteId: "invite" }]);
    o.invites[0].alliance.members = 40;
    expect(actions(o)).toEqual([]);
    o.invites[0].alliance.members = 2;
    o.player.allianceJoinCooldownUntil = new Date(+at + 1000);
    expect(actions(o)).toEqual([]);
    o.player.allianceJoinCooldownUntil = null; o.invites[0].kind = "APPLICATION";
    expect(actions(o, config(), { allianceSeekingSince: new Date(0).toISOString() })).toEqual([]);
  });
  it("joins nearby human or computer alliances by distance without a universal bot alliance", () => {
    const o = observation();
    o.targets[0].allianceId = "human-local";
    o.targets.push({ ...o.targets[0], id: "remote", playerId: "computer", x: 12, allianceId: "bot-remote", isBot: true });
    o.nearbyAlliances = [
      { id: "bot-remote", tag: "BOT", name: "Remote", members: 2, points: 5000 },
      { id: "human-local", tag: "LOC", name: "Nearby", members: 2, points: 500 },
    ];
    expect(actions(o)).toMatchObject([{ kind: "ALLIANCE_APPLY", allianceId: "human-local" }]);
    o.nearbyAlliances[1].members = 40;
    expect(actions(o)).toMatchObject([{ allianceId: "bot-remote" }]);
  });
  it("waits before founding, respects weekly creation cooldown and derives independent names", () => {
    const o = observation(), c = config(); c.behavior.cooperation = 1;
    const first = planCooperation(o, c, {}, 1);
    expect(first.candidates).toEqual([]);
    o.at = new Date(+at + 9 * 3600000);
    const founded = actions(o, c, first.state)[0];
    expect(founded).toMatchObject({ kind: "ALLIANCE_CREATE" });
    o.player.lastAllianceCreatedAt = at;
    expect(actions(o, c, first.state)).toEqual([]);
    o.player.lastAllianceCreatedAt = null; o.player.id = "different";
    const other = actions(o, c, first.state)[0];
    expect(other).not.toEqual(founded);
    o.targets = [];
    expect(actions(o, c, first.state)).toEqual([]);
  });
  it("accepts only current alliance applications with officer authority and available capacity", () => {
    const o = observation(); allied(o);
    o.allianceApplications = [{ id: "app", allianceId: "local", expiresAt: new Date(+at + 3600000), player: { id: "willing", name: "Willing", points: 5 } }];
    expect(actions(o)).toEqual([]);
    o.player.role = "OFFICER";
    expect(actions(o)).toMatchObject([{ kind: "ALLIANCE_ACCEPT", inviteId: "app" }]);
    o.alliance!.members = Array.from({ length: 40 }, (_, i) => ({ id: String(i), name: "Member", points: 5, role: "MEMBER" }));
    expect(actions(o)).toEqual([]);
  });
});

describe("visible cooperative goals", () => {
  it("persists shared incoming defense goals and reinforces in time without consuming home reserves", () => {
    const o = observation(); allied(o);
    o.alliedIncoming = [{ id: "attack", kind: "ATTACK", targetVillageId: "near", target: o.targets[0], attackerName: "Enemy", arrivesAt: new Date(+at + 3600000) }];
    const first = planCooperation(o, config(), {}, 1);
    const support = defenseCandidates(o, config(), []);
    expect(first.state.cooperationGoals).toMatchObject([{ kind: "defend", allianceId: "local", targetId: "near" }]);
    expect(support[0].intent).toMatchObject({ kind: "COMMAND", commandKind: "SUPPORT", units: { SPEAR: 50 } });
    o.at = new Date(+at + 1000);
    expect(planCooperation(o, config(), first.state, 2).state.cooperationGoals).toEqual(first.state.cooperationGoals);
    o.player.allianceId = null; o.alliance = null;
    expect(planCooperation(o, config(), first.state, 3).state.cooperationGoals).toEqual([]);
    expect(defenseCandidates(o, config(), [])).toEqual([]);
  });
  it("supplies public allied requests only from unreserved affordable surplus", () => {
    const o = observation(); allied(o);
    o.marketOffers = [{ id: "request", villageId: "near", createdAt: at, village: o.targets[0],
      offerWood: 0, offerClay: 500, offerIron: 0, askWood: 500, askClay: 0, askIron: 0 }];
    const first = planCooperation(o, config(), {}, 1);
    expect(first.candidates[0].intent).toMatchObject({ kind: "ACCEPT_OFFER", offerId: "request" });
    expect(first.state.cooperationGoals).toMatchObject([{ kind: "trade", targetId: "near" }]);
    expect(actions(o, config(), { economyReservations: { home: { wood: 2000, clay: 0, iron: 0 } } })).toEqual([]);
    o.marketOffers[0].village.allianceId = "unrelated";
    expect(planCooperation(o, config(), first.state, 2).state.cooperationGoals).toEqual([]);
  });
});
