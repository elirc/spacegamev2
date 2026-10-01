import type { FastifyInstance } from "fastify";
import { recallSupportSchema, sendCommandSchema } from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { removeGameJob, scheduleGameJob } from "../lib/queues";
import { emitToAlliance, emitToPlayer } from "../lib/socket";
import { pushToPlayer } from "../lib/push";
import { authenticate } from "../plugins/auth";
import { cancelCommand, recallSupport, sendCommand } from "../services/commands";
import { onTutorialEvent } from "../services/tutorial";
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
      const { result, defender } = await gameTx(async (tx) => {
        const result = await sendCommand(tx, {
          playerId: req.playerId,
          originVillageId: body.originVillageId,
          targetVillageId: body.targetVillageId,
          kind: body.kind,
          units: body.units,
        });
        const target = await tx.village.findUniqueOrThrow({
          where: { id: body.targetVillageId },
          select: {
            playerId: true, name: true, id: true,
            player: { select: { id: true, name: true, allianceId: true, shareIncomingAttacks: true } },
          },
        });
        await onTutorialEvent(req.playerId, body.originVillageId, {
          kind: "command",
          commandKind: body.kind,
          targetIsBarbarian: target.playerId === null,
        }, tx);
        return { result, defender: target.player };
      });

      // Post-commit: a Redis hiccup must not 500 a command that already
      // marched — the user's retry would send a SECOND army. Reconcile recovers.
      await scheduleGameJob(
        result.jobName as "command.arrive" | "command.return",
        result.command.id,
        result.delayMs,
      ).catch((err) => req.log.error({ err }, "command scheduling failed; reconcile will recover"));

      // Defender experience (Doc 01 §6.4): incoming attacks are always visible;
      // arrival time is shown, composition never is.
      if (body.kind === "ATTACK" && defender) {
        const attacker = await prisma.player.findUnique({
          where: { id: req.playerId },
          select: { name: true },
        });
        const payload = {
          commandId: result.command.id,
          targetVillageId: body.targetVillageId,
          arrivesAt: result.command.arrivesAt.toISOString(),
          originPlayerName: attacker?.name ?? "Unknown",
        };
        emitToPlayer(defender.id, "command:incoming", payload);
        void pushToPlayer(
          defender.id,
          "⚔️ Incoming attack!",
          `An attack arrives at ${new Date(result.command.arrivesAt).toUTCString()}`,
          { screen: "village", villageId: body.targetVillageId },
        );
        // Doc 02 §6 — shared incoming-attack visibility (war room fan-out)
        if (defender.shareIncomingAttacks && defender.allianceId) {
          emitToAlliance(defender.allianceId, "alliance:incoming-attack", payload);
        }
      }

      return reply.code(201).send({
        command: {
          id: result.command.id,
          kind: result.command.kind,
          arrivesAt: result.command.arrivesAt,
        },
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { id: string } }>("/commands/:id", async (req, reply) => {
    try {
      const { cancelledJobId, ret } = await gameTx((tx) =>
        cancelCommand(req.params.id, req.playerId, tx),
      );
      // Post-commit: the cancel already committed — don't 500 on Redis. A
      // missed removal is harmless (the arrive handler sees CANCELLED and
      // no-ops); a missed return-schedule is re-added by reconcile.
      await removeGameJob(cancelledJobId).catch((err) =>
        req.log.error({ err }, "cancelled-job removal failed; arrive handler will no-op"),
      );
      await scheduleGameJob("command.return", ret.command.id, ret.delayMs).catch((err) =>
        req.log.error({ err }, "return scheduling failed; reconcile will recover"),
      );
      return reply.send({ ok: true, returnsAt: ret.command.arrivesAt });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Withdraw support you stationed elsewhere (Doc 02 §5)
  app.post("/commands/recall-support", async (req, reply) => {
    try {
      const body = parse(recallSupportSchema, req.body);
      const ret = await gameTx((tx) =>
        recallSupport(tx, {
          playerId: req.playerId,
          hostVillageId: body.villageId,
          originVillageId: body.originVillageId,
          units: body.units,
        }),
      );
      await scheduleGameJob("command.return", ret.command.id, ret.delayMs).catch((err) =>
        req.log.error({ err }, "recall scheduling failed; reconcile will recover"),
      );
      return reply.send({ ok: true, returnsAt: ret.command.arrivesAt });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
