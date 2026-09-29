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
  warehouseCapacity,
  type BuildingType,
} from "@warband/shared";
import { prisma } from "../lib/prisma";
import { authenticate } from "../plugins/auth";
import { GameError, peekVillage, usedPopulation } from "../services/economy";
import { executePlayerAction } from "../services/actions";
import { parse, sendError } from "./helpers";
import { adjustedCost } from "../services/rules";

/**
 * Read-only view: no transaction, no row lock, no writes. Views used to run
 * settleResources (FOR UPDATE + UPDATE) which made every poll a write that
 * contended with battle resolution — and let strangers grief-lock a village
 * by spamming its URL. Ownership is checked before any heavier reads.
 */
async function villageView(villageId: string, playerId: string) {
  const owner = await prisma.village.findUnique({
    where: { id: villageId },
    select: { playerId: true },
  });
  if (!owner || owner.playerId !== playerId) {
    throw new GameError("FORBIDDEN", "Not your village");
  }
  const [village, buildQueue, trainQueue, units, commandsOut, commandsIn, returning, used] =
    await Promise.all([
      peekVillage(villageId, prisma),
      prisma.buildQueueItem.findMany({ where: { villageId }, orderBy: { completesAt: "asc" } }),
      prisma.trainQueueItem.findMany({ where: { villageId }, orderBy: { completesAt: "asc" } }),
      prisma.villageUnit.findMany({
        where: { villageId },
        include: { supportFromVillage: { select: { id: true, name: true, playerId: true } } },
      }),
      prisma.command.findMany({
        where: { originVillageId: villageId, status: "MARCHING", kind: { not: "RETURN" } },
        include: { units: true, targetVillage: { select: { id: true, name: true, x: true, y: true } } },
      }),
      prisma.command.findMany({
        // incoming hostiles are always visible in v1 (Doc 01 §6.4); composition never included
        where: { targetVillageId: villageId, status: "MARCHING", kind: { in: ["ATTACK", "SUPPORT"] } },
        select: {
          id: true, kind: true, arrivesAt: true,
          originVillage: { select: { id: true, name: true, x: true, y: true, player: { select: { name: true } } } },
        },
      }),
      prisma.command.findMany({
        where: { targetVillageId: villageId, status: "MARCHING", kind: "RETURN" },
        include: { units: true },
      }),
      usedPopulation(villageId, prisma),
    ]);
  return {
    ...village,
    wood: Math.floor(village.wood),
    clay: Math.floor(village.clay),
    iron: Math.floor(village.iron),
    capacity: Math.floor(warehouseCapacity(village.buildings.WAREHOUSE) * village.rules.warehouseCapacity),
    popUsed: used,
    popCap: Math.floor(farmCapacity(village.buildings.FARM) * village.rules.farmCapacity),
    rates: {
      wood: productionPerHour(village.buildings.TIMBER, village.worldSpeed) * village.rules.production,
      clay: productionPerHour(village.buildings.CLAY, village.worldSpeed) * village.rules.production,
      iron: productionPerHour(village.buildings.IRON, village.worldSpeed) * village.rules.production,
    },
    buildQueue,
    trainQueue,
    units,
    commandsOut,
    commandsIn,
    returning,
  };
}

export function villageRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.get("/villages", async (req, reply) => {
    try {
      const villages = await prisma.village.findMany({
        where: { playerId: req.playerId },
        select: { id: true },
      });
      const views = [];
      for (const v of villages) views.push(await villageView(v.id, req.playerId));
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

  // Building catalog for the UI: costs/times/requirements for next level
  app.get<{ Params: { id: string } }>("/villages/:id/build-options", async (req, reply) => {
    try {
      const view = await villageView(req.params.id, req.playerId);
      const options = (Object.keys(BUILDINGS) as BuildingType[]).map((type) => {
        const config = BUILDINGS[type];
        const queued = view.buildQueue.filter((q) => q.buildingType === type).length;
        const targetLevel = view.buildings[type] + queued + 1;
        const requirementsMet = Object.entries(config.requires).every(
          ([reqType, reqLevel]) => view.buildings[reqType as BuildingType] >= (reqLevel ?? 0),
        );
        return {
          type,
          currentLevel: view.buildings[type],
          targetLevel: targetLevel <= config.maxLevel ? targetLevel : null,
          maxLevel: config.maxLevel,
          cost: targetLevel <= config.maxLevel ? adjustedCost(buildCostFor(type, targetLevel), view.rules.buildCost) : null,
          timeSec: targetLevel <= config.maxLevel
            ? Math.max(1, buildTimeSecFor(type, targetLevel, view.buildings.HQ, view.worldSpeed * view.rules.construction))
            : null,
          requires: config.requires,
          requirementsMet,
        };
      });
      return reply.send({
        options,
        queueSlots: view.rules.buildQueueSlots === 2 ? getQueueSlots({ premiumUntil: req.premiumUntil }) : view.rules.buildQueueSlots,
        queueUsed: view.buildQueue.length,
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/build", async (req, reply) => {
    try {
      const body = parse(buildSchema, req.body);
      return reply.code(201).send(await executePlayerAction(req.playerId, {
        kind: "BUILD", villageId: req.params.id, buildingType: body.type,
      }, req.premiumUntil));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { itemId: string } }>("/build-queue/:itemId", async (req, reply) => {
    try {
      return reply.send(await executePlayerAction(req.playerId, { kind: "CANCEL_BUILD", queueItemId: req.params.itemId }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/villages/:id/train", async (req, reply) => {
    try {
      const body = parse(trainSchema, req.body);
      return reply.code(201).send(await executePlayerAction(req.playerId, {
        kind: "TRAIN", villageId: req.params.id, unitType: body.unitType, count: body.count,
      }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Doc 03 §8
  app.post<{ Params: { id: string } }>("/villages/:id/mint-coin", async (req, reply) => {
    try {
      return reply.send(await executePlayerAction(req.playerId, { kind: "MINT", villageId: req.params.id }));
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
      await prisma.user.update({
        where: { id: req.userId },
        data: { expoPushToken: body.expoPushToken },
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
