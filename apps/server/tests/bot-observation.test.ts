import { describe, expect, it, vi } from "vitest";
import { DEFAULT_BOT_CONFIG } from "@warband/shared";
import type { BotController } from "@prisma/client";
import type { Tx } from "../src/lib/prisma";
import { observeBot } from "../src/bots/observe";
import { alliedIncomingSelect, ownIncomingSelect, publicVillageSelect, reportIntel, visibleIncoming, visibleReportIntel } from "../src/services/visibility";

vi.mock("../src/lib/prisma", () => ({ prisma: {} }));
const at = new Date("2026-09-29T12:00:00Z");
const summary = { id: "target", name: "Target", x: 2, y: 3 };
const scout = { id: "report", type: "SCOUT", createdAt: at, payload: {
  kind: "scout", target: summary, at: at.toISOString(), units: { SPEAR: 20 },
  buildings: { WALL: 3 }, resources: { wood: 100, clay: 200, iron: 300 }, loyalty: 90,
} };

describe("legal bot intelligence", () => {
  it("uses dated scout snapshots and decays confidence without manufacturing current intel", () => {
    const intel = reportIntel(scout, new Date(at.getTime() + 6 * 3_600_000));
    expect(intel).toMatchObject({ villageId: "target", observedAt: at, confidence: 0.5,
      units: { SPEAR: 20 }, resources: { wood: 100, clay: 200, iron: 300 }, buildings: { WALL: 3 }, loyalty: 90 });
    expect(reportIntel({ ...scout, payload: { ...scout.payload, kind: "scouted" } }, at)).toBeNull();
    expect(reportIntel(scout, new Date(at.getTime() - 1))).toBeNull();
  });

  it("reads battle defenders' survivors only from the attacker's own report", () => {
    const battle = { id: "battle", type: "BATTLE", createdAt: at, payload: {
      kind: "battle", perspective: "attacker", target: summary, wallLevel: 2,
      defender: { sent: { SPEAR: 100 }, survivors: { SPEAR: 40 } }, loot: { wood: 900 },
      loyalty: { hit: 25, after: 50 },
    } };
    expect(reportIntel(battle, at)).toMatchObject({ source: "BATTLE", units: { SPEAR: 40 }, buildings: { WALL: 2 }, loyalty: 50 });
    expect(reportIntel(battle, at)).not.toHaveProperty("resources");
    expect(reportIntel({ ...battle, payload: { ...battle.payload, perspective: "defender" } }, at)).toBeNull();
  });

  it("scopes bounded report reads to the observer and retains the newest target snapshot", async () => {
    const findMany = vi.fn().mockResolvedValue([scout, { ...scout, id: "older" }]);
    const result = await visibleReportIntel({ report: { findMany } } as unknown as Tx, "observer", at);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ playerId: "observer" }), take: 200 }));
    expect(result).toHaveLength(1);
    expect(result[0].reportId).toBe("report");
  });

  it("queries no incoming composition and requires alliance sharing consent", async () => {
    const findMany = vi.fn().mockResolvedValueOnce([{ id: "own", kind: "ATTACK", arrivesAt: at,
      targetVillageId: "target", targetVillage: summary, originVillage: { ...summary, id: "origin", player: { name: "Enemy" } },
    }]).mockResolvedValueOnce([{ id: "allied", arrivesAt: at,
      targetVillageId: "target", targetVillage: summary, originVillage: { player: { name: "Enemy" } },
    }]);
    const result = await visibleIncoming({ command: { findMany } } as unknown as Tx, "observer", "world", "alliance");
    expect(ownIncomingSelect).not.toHaveProperty("units");
    expect(alliedIncomingSelect).not.toHaveProperty("units");
    expect(result.incoming[0]).not.toHaveProperty("units");
    expect(result.alliedIncoming[0]).not.toHaveProperty("origin");
    expect(findMany.mock.calls[1][0].where.targetVillage).toEqual({ worldId: "world", player: { allianceId: "alliance", shareIncomingAttacks: true } });
    expect(findMany.mock.calls[0][0].where.targetVillage).toEqual({ playerId: "observer", worldId: "world" });
  });
});

function fixture() {
  const village = { id: "own-village", worldId: "world", playerId: "observer", name: "Home", x: 5, y: 6,
    points: 100, loyalty: 100, loyaltyUpdatedAt: at, wood: 100, clay: 100, iron: 100, resourcesUpdatedAt: at };
  const findVillages = vi.fn().mockImplementation(async (query: { select: object }) => "player" in query.select ? [{
    id: "enemy-village", name: "Enemy", x: 7, y: 6, points: 90, playerId: "enemy",
    player: { name: "Enemy player", allianceId: null, user: { accountKind: "COMPUTER" } },
  }] : [{ id: village.id, x: village.x, y: village.y }]);
  const empty = () => vi.fn().mockResolvedValue([]);
  const sum = () => vi.fn().mockResolvedValue({ _sum: { count: 0, merchantCount: 0 } });
  const db = {
    player: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "observer", worldId: "world", name: "Bot", allianceId: null,
      role: "MEMBER", coinsMinted: 1, protectionUntil: at, shareIncomingAttacks: false,
      allianceJoinCooldownUntil: null, lastAllianceCreatedAt: null }),
      findUnique: vi.fn().mockResolvedValue({ user: { accountKind: "COMPUTER" }, botController: { effectiveConfig: DEFAULT_BOT_CONFIG } }),
      findMany: vi.fn().mockResolvedValue([{ id: "enemy", points: 0, protectionUntil: at, user: { createdAt: at } }]),
    },
    village: { findMany: findVillages, findUnique: vi.fn().mockResolvedValue(village), count: vi.fn().mockResolvedValue(7) },
    world: { findUniqueOrThrow: vi.fn().mockResolvedValue({ id: "world", name: "World", speed: 1, size: 500, status: "OPEN" }) },
    building: { findMany: vi.fn().mockResolvedValue([{ type: "FARM", level: 5 }, { type: "WAREHOUSE", level: 2 }, { type: "MARKET", level: 2 }]) },
    villageUnit: { findMany: vi.fn().mockImplementation(async (q: {where: {villageId?: string; supportFromVillageId?: string | null}}) =>
      q.where.villageId ? [{ villageId: village.id, unitType: "SPEAR", count: 10, supportFromVillageId: null }] : []), groupBy: empty(), aggregate: sum() },
    command: { findMany: empty() }, commandUnit: { groupBy: empty(), aggregate: sum() },
    buildQueueItem: { findMany: empty() }, trainQueueItem: { findMany: empty(), groupBy: empty(), aggregate: sum() },
    tradeShipment: { findMany: empty(), aggregate: sum() }, tradeOffer: { findMany: empty() },
    allianceInvite: { findMany: empty() }, report: { findMany: vi.fn().mockResolvedValue([scout]) },
    alliance: { findMany: empty(), findUnique: vi.fn().mockResolvedValue({ id: "local", tag: "LOC", name: "Local", members: [] }) },
  };
  const bot = { id: "bot", playerId: "observer", worldId: "world", decisionSequence: 2,
    effectiveConfig: { ...DEFAULT_BOT_CONFIG, activity: { ...DEFAULT_BOT_CONFIG.activity, planningVillageLimit: 2 } },
  } as unknown as BotController;
  return { db, bot };
}

describe("bounded observation snapshot", () => {
  it("reads private state only for owned villages and uses public enemy projections", async () => {
    const { db, bot } = fixture();
    const result = await observeBot(bot, db as unknown as Tx);
    expect(result.villages[0].units).toEqual({ SPEAR: 10 });
    expect(result.targets[0]).toMatchObject({ id: "enemy-village", isBot: true });
    expect(result.targets[0]).not.toHaveProperty("user");
    expect(result.targets[0]).not.toHaveProperty("buildings");
    expect(db.village.findUnique).toHaveBeenCalledTimes(1);
    expect(db.village.findUnique.mock.calls[0][0].where).toEqual({ id: "own-village" });
    expect(db.building.findMany.mock.calls[0][0].where).toEqual({ villageId: "own-village" });
    const mapQuery = db.village.findMany.mock.calls[1][0];
    expect(mapQuery.select).toBe(publicVillageSelect);
    expect(mapQuery.take).toBe(400);
    expect(mapQuery.where).toEqual({ worldId: "world", OR: [{ x: { gte: -10, lte: 20 }, y: { gte: -9, lte: 21 } }] });
    for (const hidden of ["units", "buildings", "wood", "clay", "iron", "loyalty"]) expect(publicVillageSelect).not.toHaveProperty(hidden);
    expect(db.report.findMany.mock.calls[0][0].where.playerId).toBe("observer");
    expect(db.command.findMany.mock.calls[0][0].where.ownerPlayerId).toBe("observer");
  });

  it("rotates planning villages by the durable decision sequence", async () => {
    const { db, bot } = fixture();
    await observeBot(bot, db as unknown as Tx);
    expect(db.village.findMany.mock.calls[0][0]).toMatchObject({ where: { playerId: "observer", worldId: "world" }, skip: 4, take: 2 });
  });
  it("covers whole pages without hiding owned villages when the empire fits one page", async () => {
    const { db, bot } = fixture();
    const offsets: number[] = [];
    for (let decisionSequence = 0; decisionSequence < 4; decisionSequence++) {
      db.village.findMany.mockClear();
      await observeBot({ ...bot, decisionSequence }, db as unknown as Tx);
      offsets.push(db.village.findMany.mock.calls[0][0].skip);
    }
    expect(offsets).toEqual([0, 2, 4, 6]);
    bot.effectiveConfig = { ...DEFAULT_BOT_CONFIG, activity: { ...DEFAULT_BOT_CONFIG.activity, planningVillageLimit: 20 } };
    for (const decisionSequence of [1, 2, 15]) {
      db.village.findMany.mockClear();
      await observeBot({ ...bot, decisionSequence }, db as unknown as Tx);
      expect(db.village.findMany.mock.calls[0][0]).toMatchObject({ skip: 0, take: 20 });
    }
  });

  it("exposes human engagement permission without exposing consent lists or private timestamps", async () => {
    const { db, bot } = fixture();
    const humanId = "10000000-0000-4000-8000-000000000001";
    db.village.findMany.mockImplementation(async (query: { select: object }) => "player" in query.select ? [{
      id: "enemy-village", name: "Enemy", x: 7, y: 6, points: 90, playerId: humanId,
      player: { name: "Human player", allianceId: null, user: { accountKind: "HUMAN" } },
    }] : [{ id: "own-village", x: 5, y: 6 }]);
    db.world.findUniqueOrThrow.mockResolvedValue({ id: "world", name: "World", speed: 1, size: 500, status: "OPEN",
      botSettings: { humanOptInPlayerIds: [humanId], policy: { allowedTargetClasses: ["human"] } },
    });
    db.player.findMany.mockResolvedValue([{ id: humanId, points: 0, protectionUntil: new Date(0), user: { createdAt: new Date(0) } }]);
    bot.effectiveConfig = { ...DEFAULT_BOT_CONFIG, engagement: { ...DEFAULT_BOT_CONFIG.engagement, targetClasses: ["human"] } };
    const eligible = await observeBot(bot, db as unknown as Tx);
    expect(eligible.targets[0].canEngage).toBe(true);
    expect(eligible.targets[0]).not.toHaveProperty("protectionUntil");
    expect(eligible.targets[0]).not.toHaveProperty("createdAt");
    expect(eligible.world).not.toHaveProperty("botSettings");
    db.player.findMany.mockResolvedValue([{ id: humanId, points: 0, protectionUntil: new Date("2100-01-01"), user: { createdAt: new Date(0) } }]);
    expect((await observeBot(bot, db as unknown as Tx)).targets[0].canEngage).toBe(false);
  });

  it("rejects a controller whose player belongs to another world before private reads", async () => {
    const { db, bot } = fixture();
    await expect(observeBot({ ...bot, worldId: "other" }, db as unknown as Tx)).rejects.toThrow("another world");
    expect(db.village.findUnique).not.toHaveBeenCalled();
  });

  it("reads nearby public directories and exposes applications only to current officers", async () => {
    const { db, bot } = fixture();
    db.village.findMany.mockImplementation(async (query: { select: object }) => "player" in query.select ? [{
      id: "enemy-village", name: "Neighbour", x: 7, y: 6, points: 90, playerId: "enemy",
      player: { name: "Neighbour", allianceId: "local", user: { accountKind: "HUMAN" } },
    }] : [{ id: "own-village", x: 5, y: 6 }]);
    db.alliance.findMany.mockResolvedValue([{ id: "local", tag: "LOC", name: "Local",
      members: [{ points: 90 }], _count: { members: 1 } }]);
    const nearby = await observeBot(bot, db as unknown as Tx);
    expect(nearby.nearbyAlliances).toEqual([{ id: "local", tag: "LOC", name: "Local", members: 1, points: 90 }]);
    expect(db.alliance.findMany.mock.calls[0][0]).toMatchObject({ where: { worldId: "world", id: { in: ["local"] } }, take: 100 });
    expect(db.allianceInvite.findMany).toHaveBeenCalledTimes(1);
    db.player.findUniqueOrThrow.mockResolvedValue({ ...nearby.player, allianceId: "local", role: "MEMBER" });
    db.allianceInvite.findMany.mockClear();
    expect((await observeBot(bot, db as unknown as Tx)).allianceApplications).toEqual([]);
    expect(db.allianceInvite.findMany).toHaveBeenCalledTimes(1);
    db.player.findUniqueOrThrow.mockResolvedValue({ ...nearby.player, allianceId: "local", role: "OFFICER" });
    db.allianceInvite.findMany.mockClear();
    await observeBot(bot, db as unknown as Tx);
    expect(db.allianceInvite.findMany).toHaveBeenCalledTimes(2);
    expect(db.allianceInvite.findMany.mock.calls[1][0]).toMatchObject({ where: { allianceId: "local", kind: "APPLICATION",
      player: { worldId: "world", allianceId: null } }, select: { player: { select: { id: true, name: true, points: true } } }, take: 100 });
    expect(db).not.toHaveProperty("botController");
  });
});
