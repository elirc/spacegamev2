import type { FastifyInstance } from "fastify";
import {
  BUILDINGS,
  buildCostFor,
  buildTimeSecFor,
  buildSchema,
  farmCapacity,
  getQueueSlots,
  productionPerHour,
  pushTokenSchema,
  renameVillageSchema,
  trainSchema,
  totalPop,
  warehouseCapacity,
  type BuildingType,
  type UnitCounts,
} from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { scheduleGameJob } from "../lib/queues";
import { authenticate } from "../plugins/auth";
import { queueBuild, cancelBuild, applyCancelBuildJobs } from "../services/construction";
import { GameError, peekVillages } from "../services/economy";
import { queueTrain } from "../services/training";
import { mintCoin } from "../services/conquest";
import { onTutorialEvent } from "../services/tutorial";
import { parse, sendError } from "./helpers";

/**
 * Read-only view: no transaction, no row lock, no writes. Views used to run
 * settleResources (FOR UPDATE + UPDATE) which made every poll a write that
 * contended with battle resolution — and let strangers grief-lock a village
 * by spamming its URL.
 *
 * Batched: ~10 queries TOTAL for any number of villages. The per-village
 * shape (~13 queries each) made /villages the single largest steady-state DB
 * load in the app — a 10-village account polling every 5s was ~130 queries.
 */
async function villageViews(villageIds: string[], playerId: string) {
  if (villageIds.length === 0) return [];
  const settled = await peekVillages(villageIds, prisma);
  if (settled.length !== villageIds.length || settled.some((v) => v.playerId !== playerId)) {
    throw new GameError("FORBIDDEN", "Not your village");
  }
  const [buildQueue, trainQueue, units, supportOut, commandsOut, commandsIn, returning] =
    await Promise.all([
      prisma.buildQueueItem.findMany({
        where: { villageId: { in: villageIds } },
        orderBy: { completesAt: "asc" },
      }),
      prisma.trainQueueItem.findMany({
        where: { villageId: { in: villageIds } },
        orderBy: { completesAt: "asc" },
      }),
      prisma.villageUnit.findMany({
        where: { villageId: { in: villageIds } },
        include: { supportFromVillage: { select: { id: true, name: true, playerId: true } } },
      }),
      // own support stationed in OTHER villages — population is billed home
      prisma.villageUnit.findMany({
        where: { supportFromVillageId: { in: villageIds } },
        select: { supportFromVillageId: true, unitType: true, count: true, village: { select: { id: true, name: true, x: true, y: true } } },
      }),
      prisma.command.findMany({
        where: { originVillageId: { in: villageIds }, status: "MARCHING", kind: { not: "RETURN" } },
        include: { units: true, targetVillage: { select: { id: true, name: true, x: true, y: true } } },
      }),
      prisma.command.findMany({
        // incoming hostiles are always visible in v1 (Doc 01 §6.4); composition never included
        where: { targetVillageId: { in: villageIds }, status: "MARCHING", kind: { in: ["ATTACK", "SUPPORT"] } },
        select: {
          id: true, kind: true, arrivesAt: true, targetVillageId: true,
          originVillage: { select: { id: true, name: true, x: true, y: true, player: { select: { name: true } } } },
        },
      }),
      prisma.command.findMany({
        where: { targetVillageId: { in: villageIds }, status: "MARCHING", kind: "RETURN" },
        include: { units: true },
      }),
    ]);

  const groupBy = <T>(rows: T[], key: (row: T) => string) => {
    const map = new Map<string, T[]>();
    for (const row of rows) {
      const k = key(row);
      const list = map.get(k) ?? [];
      list.push(row);
      map.set(k, list);
    }
    return map;
  };
  const buildByVillage = groupBy(buildQueue, (r) => r.villageId);
  const trainByVillage = groupBy(trainQueue, (r) => r.villageId);
  const unitsByVillage = groupBy(units, (r) => r.villageId);
  const supportOutByVillage = groupBy(supportOut, (r) => r.supportFromVillageId ?? "");
  const outByVillage = groupBy(commandsOut, (r) => r.originVillageId);
  const inByVillage = groupBy(commandsIn, (r) => r.targetVillageId);
  const returningByVillage = groupBy(returning, (r) => r.targetVillageId);

  return settled.map((village) => {
    const vUnits = unitsByVillage.get(village.id) ?? [];
    const vOut = outByVillage.get(village.id) ?? [];
    const vReturning = returningByVillage.get(village.id) ?? [];
    const vTrain = trainByVillage.get(village.id) ?? [];

    // population: own garrison at home + own support elsewhere + marching
    // (outbound non-RETURN and inbound RETURN) + queued training — mirrors
    // services/economy usedPopulation
    const popCounts: UnitCounts = {};
    const add = (unitType: string, count: number) => {
      popCounts[unitType as keyof UnitCounts] =
        (popCounts[unitType as keyof UnitCounts] ?? 0) + count;
    };
    for (const u of vUnits) if (!u.supportFromVillageId) add(u.unitType, u.count);
    for (const u of supportOutByVillage.get(village.id) ?? []) add(u.unitType, u.count);
    for (const cmd of vOut) for (const u of cmd.units) add(u.unitType, u.count);
    for (const cmd of vReturning) for (const u of cmd.units) add(u.unitType, u.count);
    for (const t of vTrain) add(t.unitType, t.count);

    return {
      ...village,
      wood: Math.floor(village.wood),
      clay: Math.floor(village.clay),
      iron: Math.floor(village.iron),
      capacity: warehouseCapacity(village.buildings.WAREHOUSE),
      popUsed: totalPop(popCounts),
      popCap: farmCapacity(village.buildings.FARM),
      rates: {
        wood: productionPerHour(village.buildings.TIMBER, village.worldSpeed),
        clay: productionPerHour(village.buildings.CLAY, village.worldSpeed),
        iron: productionPerHour(village.buildings.IRON, village.worldSpeed),
      },
      buildQueue: buildByVillage.get(village.id) ?? [],
      trainQueue: vTrain,
      units: vUnits,
      supportSent: [...groupBy(supportOutByVillage.get(village.id) ?? [], (s) => s.village.id).values()].map((stacks) => ({
        village: stacks[0].village,
        originVillageId: village.id,
        units: stacks.map((s) => ({ unitType: s.unitType, count: s.count })),
      })),
      commandsOut: vOut,
      commandsIn: inByVillage.get(village.id) ?? [],
      returning: vReturning,
    };
  });
}

async function villageView(villageId: string, playerId: string) {
  const [view] = await villageViews([villageId], playerId);
  return view;
}

export function villageRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/villages", async (req, reply) => {
    try {
      const villages = await prisma.village.findMany({
        where: { playerId: req.playerId },
        select: { id: true },
      });
      const views = await villageViews(villages.map((v) => v.id), req.playerId);
      return reply.send({ villages: views });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/villages/:id", async (req, reply) => {
    try {
      return reply.send(await villageView(req.params.id, req.playerId));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Building catalog for the UI: costs/times/requirements for next level.
  // Needs only buildings + build queue + world speed — ONE query, not the
  // full village view.
  app.get<{ Params: { id: string } }>("/villages/:id/build-options", async (req, reply) => {
    try {
      const village = await prisma.village.findUnique({
        where: { id: req.params.id },
        select: {
          playerId: true,
          buildings: { select: { type: true, level: true } },
          buildQueue: { select: { buildingType: true } },
          world: { select: { speed: true } },
        },
      });
      if (!village || village.playerId !== req.playerId) {
        throw new GameError("FORBIDDEN", "Not your village");
      }
      const levels = {} as Record<BuildingType, number>;
      for (const type of Object.keys(BUILDINGS) as BuildingType[]) levels[type] = 0;
      for (const b of village.buildings) levels[b.type as BuildingType] = b.level;

      const options = (Object.keys(BUILDINGS) as BuildingType[]).map((type) => {
        const config = BUILDINGS[type];
        const queued = village.buildQueue.filter((q) => q.buildingType === type).length;
        const targetLevel = levels[type] + queued + 1;
        const requirementsMet = Object.entries(config.requires).every(
          ([reqType, reqLevel]) => levels[reqType as BuildingType] >= (reqLevel ?? 0),
        );
        return {
          type,
          currentLevel: levels[type],
          targetLevel: targetLevel <= config.maxLevel ? targetLevel : null,
          maxLevel: config.maxLevel,
          cost: targetLevel <= config.maxLevel ? buildCostFor(type, targetLevel) : null,
          timeSec: targetLevel <= config.maxLevel
            ? buildTimeSecFor(type, targetLevel, levels.HQ, village.world.speed)
            : null,
          requires: config.requires,
          requirementsMet,
        };
      });
      return reply.send({
        options,
        queueSlots: getQueueSlots({ premiumUntil: req.premiumUntil }),
        queueUsed: village.buildQueue.length,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/build", async (req, reply) => {
    try {
      const body = parse(buildSchema, req.body);
      const result = await gameTx(async (tx) => {
        const r = await queueBuild(
          req.params.id,
          body.type,
          { playerId: req.playerId, premiumUntil: req.premiumUntil },
          tx,
        );
        await onTutorialEvent(req.playerId, req.params.id, { kind: "build", buildingType: body.type }, tx);
        return r;
      });
      // Post-commit: don't 500 a build that already committed (a retry would
      // queue and pay for a SECOND upgrade) — reconcile re-schedules the job.
      await scheduleGameJob("build.complete", result.item.id, result.delayMs).catch((err) =>
        req.log.error({ err }, "build scheduling failed; reconcile will recover"),
      );
      return reply.code(201).send({ item: result.item });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { itemId: string } }>("/build-queue/:itemId", async (req, reply) => {
    try {
      const result = await gameTx((tx) => cancelBuild(req.params.itemId, req.playerId, tx));
      // Post-commit: the cancel (and its refund) already committed
      await applyCancelBuildJobs(result).catch((err) =>
        req.log.error({ err }, "cancel-build job sync failed; reconcile will recover"),
      );
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/train", async (req, reply) => {
    try {
      const body = parse(trainSchema, req.body);
      const result = await gameTx(async (tx) => {
        const village = await tx.village.findUnique({
          where: { id: req.params.id },
          select: { playerId: true },
        });
        if (!village || village.playerId !== req.playerId) {
          throw new GameError("FORBIDDEN", "Not your village");
        }
        const r = await queueTrain(req.params.id, body.unitType, body.count, tx, req.playerId);
        await onTutorialEvent(
          req.playerId,
          req.params.id,
          { kind: "train", unitType: body.unitType, count: body.count },
          tx,
        );
        return r;
      });
      // Post-commit: same reasoning as /build — the training already committed.
      await scheduleGameJob("train.complete", result.item.id, result.delayMs).catch((err) =>
        req.log.error({ err }, "train scheduling failed; reconcile will recover"),
      );
      return reply.code(201).send({ item: result.item });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Doc 03 §8
  app.post<{ Params: { id: string } }>("/villages/:id/mint-coin", async (req, reply) => {
    try {
      const coins = await gameTx(async (tx) => {
        const village = await tx.village.findUnique({
          where: { id: req.params.id },
          select: { playerId: true },
        });
        if (!village || village.playerId !== req.playerId) {
          throw new GameError("FORBIDDEN", "Not your village");
        }
        return mintCoin(req.params.id, req.playerId, tx);
      });
      return reply.send({ coinsMinted: coins });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/villages/:id", async (req, reply) => {
    try {
      const body = parse(renameVillageSchema, req.body);
      const updated = await prisma.village.updateMany({
        where: { id: req.params.id, playerId: req.playerId },
        data: { name: body.name },
      });
      if (updated.count === 0) throw new GameError("FORBIDDEN", "Not your village");
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/me/push-token", async (req, reply) => {
    try {
      const body = parse(pushTokenSchema, req.body);
      if (!req.sessionId) throw new GameError("SESSION_UPGRADE", "Sign in again to enable notifications");
      await prisma.pushDevice.upsert({
        where: { token: body.expoPushToken },
        create: { token: body.expoPushToken, sessionId: req.sessionId },
        update: { sessionId: req.sessionId },
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
