import { botConfigSchema, merchantsForLevel, totalPop, warehouseCapacity, type UnitCounts } from "@warband/shared";
import type { BotController } from "@prisma/client";
import { prisma, type Tx } from "../lib/prisma";
import { GameError, peekVillage, populationCap } from "../services/economy";
import { publicVillage, publicVillageSelect, visibleIncoming, visibleReportIntel } from "../services/visibility";
import type { BotObservation, ObservedVillage } from "./observation-types";
import { parseWorldBotSettings } from "./config";
export type * from "./observation-types";

const unitSelect = { villageId: true, unitType: true, count: true, supportFromVillageId: true } as const;

async function observeVillage(id: string, playerId: string, db: Tx): Promise<ObservedVillage> {
  const village = await peekVillage(id, db);
  if (village.playerId !== playerId) throw new GameError("OBSERVATION_CHANGED", "Village ownership changed while observing");
  const marchWhere = { status: "MARCHING", ownerPlayerId: playerId, OR: [
    { originVillageId: id, kind: { not: "RETURN" } }, { targetVillageId: id, kind: "RETURN" },
  ] };
  const [stationed, supportSent, marching, buildQueue, trainQueue, merchantsOut, homePopulation, marchPopulation, queuedPopulation] = await Promise.all([
    db.villageUnit.findMany({ where: { villageId: id }, select: unitSelect, take: 1000 }),
    db.villageUnit.findMany({ where: { supportFromVillageId: id, OR: [{ ownerPlayerId: playerId }, { ownerPlayerId: null }] }, select: unitSelect, take: 1000 }),
    db.command.findMany({ where: marchWhere, select: {
      id: true, kind: true, originVillageId: true, targetVillageId: true, departedAt: true, arrivesAt: true,
      units: { select: { unitType: true, count: true } },
    }, orderBy: [{ arrivesAt: "asc" }, { id: "asc" }], take: 200 }),
    db.buildQueueItem.findMany({ where: { villageId: id }, select: {
      id: true, buildingType: true, targetLevel: true, startsAt: true, completesAt: true,
    }, orderBy: [{ completesAt: "asc" }, { id: "asc" }], take: 100 }),
    db.trainQueueItem.findMany({ where: { villageId: id }, select: {
      id: true, unitType: true, count: true, startsAt: true, completesAt: true,
    }, orderBy: [{ completesAt: "asc" }, { id: "asc" }], take: 200 }),
    db.tradeShipment.aggregate({ where: { homeVillageId: id, status: { not: "DONE" } }, _sum: { merchantCount: true } }),
    db.villageUnit.groupBy({ by: ["unitType"], where: { AND: [{ OR: [{ ownerPlayerId: playerId }, { ownerPlayerId: null }] }], OR: [
      { villageId: id, supportFromVillageId: null }, { supportFromVillageId: id },
    ] }, _sum: { count: true } }),
    db.commandUnit.groupBy({ by: ["unitType"], where: { command: marchWhere }, _sum: { count: true } }),
    db.trainQueueItem.groupBy({ by: ["unitType"], where: { villageId: id }, _sum: { count: true } }),
  ]);
  // Home troops have their own small query so many foreign supports cannot crowd
  // them out of the bounded stationed projection.
  const home = await db.villageUnit.findMany({ where: { villageId: id, supportFromVillageId: null }, select: { unitType: true, count: true } });
  const units: UnitCounts = {};
  for (const u of home) units[u.unitType as keyof UnitCounts] = (units[u.unitType as keyof UnitCounts] ?? 0) + u.count;
  const population: UnitCounts = {};
  for (const u of [...homePopulation, ...marchPopulation, ...queuedPopulation]) {
    population[u.unitType as keyof UnitCounts] = (population[u.unitType as keyof UnitCounts] ?? 0) + (u._sum.count ?? 0);
  }
  return { ...village, units, stationed, supportSent, marching, buildQueue, trainQueue,
    populationUsed: totalPop(population), populationCapacity: populationCap(village.buildings.FARM, village.rules.farmCapacity),
    warehouseCapacity: Math.floor(warehouseCapacity(village.buildings.WAREHOUSE) * village.rules.warehouseCapacity),
    freeMerchants: Math.max(0, merchantsForLevel(village.buildings.MARKET) - (merchantsOut._sum.merchantCount ?? 0)),
  };
}

/** Read-only permission boundary. Planners receive this value, never the DB. */
export async function observeBot(bot: BotController, db?: Tx): Promise<BotObservation> {
  // Consistency prevents conquest between the ownership lookup and private reads.
  // Injected transaction clients support isolated tests and an existing snapshot.
  if (!db) return prisma.$transaction(tx => observeBot(bot, tx), { isolationLevel: "RepeatableRead", timeout: 30_000 });
  const at = new Date();
  const config = botConfigSchema.parse(bot.effectiveConfig);
  const player = await db.player.findUniqueOrThrow({ where: { id: bot.playerId }, select: {
    id: true, name: true, worldId: true, allianceId: true, role: true, points: true, coinsMinted: true,
    protectionUntil: true, shareIncomingAttacks: true, allianceJoinCooldownUntil: true, lastAllianceCreatedAt: true,
  } });
  if (player.worldId !== bot.worldId) throw new GameError("BOT_WORLD_MISMATCH", "Bot player belongs to another world");
  const [world, villageCount] = await Promise.all([
    db.world.findUniqueOrThrow({ where: { id: bot.worldId }, select: { id: true, name: true, speed: true, size: true, status: true, botSettings: true } }),
    db.village.count({ where: { worldId: bot.worldId, playerId: bot.playerId } }),
  ]);
  const limit = config.activity.planningVillageLimit;
  // Sequence-driven rotation persists across process restarts without observer writes.
  const pages = Math.max(1, Math.ceil(villageCount / limit));
  const offset = (Math.max(0, bot.decisionSequence) % pages) * limit;
  const owned = await db.village.findMany({ where: { worldId: bot.worldId, playerId: bot.playerId },
    select: { id: true, x: true, y: true }, orderBy: { id: "asc" }, skip: offset, take: limit });
  const villages: ObservedVillage[] = [];
  // Bound simultaneous work as well as result counts for large empires.
  for (let i = 0; i < owned.length; i += 4) {
    villages.push(...await Promise.all(owned.slice(i, i + 4).map(v => observeVillage(v.id, bot.playerId, db))));
  }
  const [targets, intel, incoming, offers, shipments, alliance, invites, noblesHome, noblesMarch, noblesQueued] = await Promise.all([
    owned.length ? db.village.findMany({ where: { worldId: bot.worldId, OR: owned.map(v => ({
      x: { gte: v.x - 15, lte: v.x + 15 }, y: { gte: v.y - 15, lte: v.y + 15 },
    })) }, select: publicVillageSelect, orderBy: { id: "asc" }, take: 400 }) : [],
    visibleReportIntel(db, bot.playerId, at),
    visibleIncoming(db, bot.playerId, bot.worldId, player.allianceId),
    db.tradeOffer.findMany({ where: { worldId: bot.worldId, status: "OPEN" }, select: {
      id: true, villageId: true, offerWood: true, offerClay: true, offerIron: true,
      askWood: true, askClay: true, askIron: true, createdAt: true, village: { select: publicVillageSelect },
    }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100 }),
    db.tradeShipment.findMany({ where: { status: { not: "DONE" }, OR: [
      { fromVillage: { playerId: bot.playerId, worldId: bot.worldId } },
      { toVillage: { playerId: bot.playerId, worldId: bot.worldId } },
    ] }, select: { id: true, fromVillageId: true, toVillageId: true, homeVillageId: true,
      merchantCount: true, wood: true, clay: true, iron: true, status: true, arrivesAt: true },
    orderBy: [{ arrivesAt: "asc" }, { id: "asc" }], take: 200 }),
    player.allianceId ? db.alliance.findUnique({ where: { id: player.allianceId }, select: {
      id: true, tag: true, name: true, members: { select: { id: true, name: true, role: true, points: true }, take: 40 },
    } }) : null,
    db.allianceInvite.findMany({ where: { playerId: bot.playerId, expiresAt: { gt: at }, alliance: { worldId: bot.worldId } },
      select: { id: true, allianceId: true, kind: true, expiresAt: true, alliance: { select: { id: true, tag: true, name: true, _count: { select: { members: true } } } } },
      orderBy: { expiresAt: "asc" }, take: 100 }),
    db.villageUnit.aggregate({ where: { village: { playerId: bot.playerId }, unitType: "NOBLE", supportFromVillageId: null }, _sum: { count: true } }),
    db.commandUnit.aggregate({ where: { unitType: "NOBLE", command: { status: "MARCHING", ownerPlayerId: bot.playerId } }, _sum: { count: true } }),
    db.trainQueueItem.aggregate({ where: { village: { playerId: bot.playerId }, unitType: "NOBLE" }, _sum: { count: true } }),
  ]);
  const settings = parseWorldBotSettings(world.botSettings);
  const nearbyIds = [...new Set(targets.flatMap(t => t.player?.allianceId ? [t.player.allianceId] : []))];
  const [directory, allianceApplications] = await Promise.all([
    config.engagement.alliances && nearbyIds.length ? db.alliance.findMany({
      where: { worldId: bot.worldId, id: { in: nearbyIds } }, select: {
        id: true, tag: true, name: true, members: { select: { points: true }, take: 40 },
        _count: { select: { members: true } },
      }, orderBy: { id: "asc" }, take: 100,
    }) : [],
    config.engagement.alliances && player.allianceId && ["LEADER", "OFFICER"].includes(player.role) ?
      db.allianceInvite.findMany({ where: { allianceId: player.allianceId, kind: "APPLICATION", expiresAt: { gt: at },
        player: { worldId: bot.worldId, allianceId: null,
          OR: [{ allianceJoinCooldownUntil: null }, { allianceJoinCooldownUntil: { lte: at } }] } }, select: {
        id: true, allianceId: true, expiresAt: true, player: { select: { id: true, name: true, points: true } },
      }, orderBy: [{ expiresAt: "asc" }, { id: "asc" }], take: 100 }) : [],
  ]);
  const targetPlayerIds = [...new Set(targets.flatMap(t => t.playerId ? [t.playerId] : []))];
  const eligibility = targetPlayerIds.length ? await db.player.findMany({
    where: { id: { in: targetPlayerIds }, worldId: bot.worldId },
    select: { id: true, points: true, protectionUntil: true, user: { select: { createdAt: true } } }, take: 400,
  }) : [];
  const permission = new Map(eligibility.map(p => [p.id, p]));
  const publicTargets = targets.map(row => {
    const target = publicVillage(row);
    const category = !target.playerId ? "neutral" : target.isBot ? "bot" : "human";
    const owner = target.playerId ? permission.get(target.playerId) : null;
    let canEngage = config.engagement.targetClasses.includes(category) && settings.policy.allowedTargetClasses.includes(category) &&
      target.playerId !== player.id && !(player.allianceId && target.allianceId === player.allianceId);
    if (target.playerId) canEngage = canEngage && !!owner && !(owner.protectionUntil.getTime() > at.getTime() && owner.points < 500);
    if (category === "human") {
      const consentRequired = config.engagement.humanOptInRequired || settings.policy.humanOptInRequired;
      const graceMs = Math.max(config.engagement.humanGraceHours, settings.policy.humanGraceHours) * 3_600_000;
      canEngage = canEngage && (!consentRequired || settings.humanOptInPlayerIds.includes(target.playerId!)) &&
        !!owner && owner.user.createdAt.getTime() + graceMs <= at.getTime();
    }
    return { ...target, canEngage };
  });
  const { botSettings: _privateSettings, ...publicWorld } = world;
  return { at, player: { ...player, livingNobles: (noblesHome._sum.count ?? 0) + (noblesMarch._sum.count ?? 0) + (noblesQueued._sum.count ?? 0) },
    world: { ...publicWorld, alliancesAllowed: settings.policy.allowAlliances }, villages, villageCount, nextVillageCursor: owned.at(-1)?.id ?? null,
    targets: publicTargets, intel, ...incoming,
    marketOffers: offers.map(o => ({ ...o, village: publicVillage(o.village) })), shipments, alliance,
    invites: invites.map(i => ({ ...i, alliance: { id: i.alliance.id, tag: i.alliance.tag, name: i.alliance.name, members: i.alliance._count.members } })),
    nearbyAlliances: directory.map(a => ({ id: a.id, tag: a.tag, name: a.name, members: a._count.members,
      points: a.members.reduce((sum, member) => sum + member.points, 0) })), allianceApplications,
  };
}
