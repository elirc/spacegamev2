import type { FastifyInstance } from "fastify";
import { recallSupportSchema, sendCommandSchema } from "@warband/shared";
import { authenticate } from "../plugins/auth";
import { executePlayerAction } from "../services/actions";
import { parse, sendError } from "./helpers";

// Anti-bot rate limit (Doc 05 §4): sustained command spam gets soft-blocked.
// 30 commands per rolling minute is far beyond any human farm cadence.
const commandWindow = new Map<string, number[]>();
const commandAllowed = (playerId: string) => {
  const nowMs = Date.now();
  // bound the map — without eviction every player who ever sent a command
  // keeps an entry for the life of the process
  if (commandWindow.size > 10_000) {
    for (const [key, ts] of commandWindow) {
      if (ts.length === 0 || nowMs - ts[ts.length - 1] >= 60_000) commandWindow.delete(key);
    }
  }
  const times = (commandWindow.get(playerId) ?? []).filter((t) => nowMs - t < 60_000);
  if (times.length >= 30) return false;
  times.push(nowMs);
  commandWindow.set(playerId, times);
  return true;
};

export function commandRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  app.post("/commands", async (req, reply) => {
    try {
      if (!commandAllowed(req.playerId)) {
        return reply
          .code(429)
          .send({ code: "RATE_LIMITED", message: "Too many commands — slow down" });
      }
      const body = parse(sendCommandSchema, req.body);
      const result = await executePlayerAction(req.playerId, {
        kind: "COMMAND", originVillageId: body.originVillageId, targetVillageId: body.targetVillageId,
        commandKind: body.kind, units: body.units,
      }, req.premiumUntil);
      return reply.code(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/commands/:id", async (req, reply) => {
    try {
      return reply.send(await executePlayerAction(req.playerId, { kind: "CANCEL_COMMAND", commandId: req.params.id }));
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Withdraw support you stationed elsewhere (Doc 02 §5)
  app.post("/commands/recall-support", async (req, reply) => {
    try {
      const body = parse(recallSupportSchema, req.body);
      return reply.send(await executePlayerAction(req.playerId, {
        kind: "RECALL_SUPPORT", hostVillageId: body.villageId, originVillageId: body.originVillageId,
        ...(body.units ? { units: body.units } : {}),
      }));
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
