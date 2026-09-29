import {
  UNITS,
  allocateStackLosses,
  computeLoot,
  resolveBattle,
  slowestSpeed,
  totalCarry,
  travelTimeMs,
  type UnitCounts,
  type UnitType,
  type BuildingType,
} from "@warband/shared";
import { gameTx, prisma, type Tx } from "../lib/prisma";
import { type GameJobName } from "../lib/queues";
import { atGameTime, now } from "../lib/time";
import { depositResources, settleResources } from "../services/economy";
import { recomputePoints } from "../services/construction";
import { addUnits } from "../services/training";
import { createCommand, expelAllSupport } from "../services/commands";
import { decideCapture, rollLoyaltyHit } from "../services/conquest";
import { createReport } from "../services/reports";
import { spawnPlayerVillage } from "../services/worldgen";
import { completeEventEnd, completeEventStart, handleEventEnd, handleEventStart, recordEventProgress } from "../services/events";
import { rulesForPlayer, storedRules } from "../services/rules";
import { enqueueOutbox, processBotOutbox } from "../services/outbox";
import { nextPendingTimer, type PendingTimer } from "../services/pending-timers";

/** Side effects that must run only after the transaction commits. */
interface Effects {
  outboxIds: string[];
  jobs: Array<{ name: GameJobName; entityId: string; delayMs: number }>;
  removeJobs: string[];
  emits: Array<{ playerId?: string; allianceId?: string; event: string; payload: unknown }>;
  pushes: Array<{ playerId: string; title: string; body: string; data?: Record<string, unknown> }>;
}

const newEffects = (): Effects => ({ outboxIds: [], jobs: [], removeJobs: [], emits: [], pushes: [] });

async function persistEffects(tx: Tx, fx: Effects) {
  for (const jobId of fx.removeJobs) fx.outboxIds.push((await enqueueOutbox(tx, "REMOVE_JOB", { jobId })).id);
  for (const job of fx.jobs) fx.outboxIds.push((await enqueueOutbox(tx, "SCHEDULE_JOB", {
    name: job.name, entityId: job.entityId, dueAt: new Date(Date.now() + Math.max(0, job.delayMs)).toISOString(),
  })).id);
  for (const event of fx.emits) fx.outboxIds.push((await enqueueOutbox(tx, "SOCKET_EVENT", event)).id);
  for (const push of fx.pushes) fx.outboxIds.push((await enqueueOutbox(tx, "PUSH_NOTIFICATION", push)).id);
}

async function applyEffects(fx: Effects) {
  if (fx.outboxIds.length) await processBotOutbox(fx.outboxIds.length, fx.outboxIds)
    .catch(error => console.error("Committed worker effects await outbox retry", error));
}

const unitsToCounts = (rows: Array<{ unitType: string; count: number }>): UnitCounts => {
  const counts: UnitCounts = {};
  for (const row of rows) {
    counts[row.unitType as UnitType] = (counts[row.unitType as UnitType] ?? 0) + row.count;
  }
  return counts;
};

const sumCounts = (counts: UnitCounts) =>
  Object.values(counts).reduce((s, c) => s + (c ?? 0), 0);

// ── build.complete ───────────────────────────────────────────────────────────

async function completeBuild(itemId: string) {
  let fx = newEffects();
  const done = await gameTx(async (tx) => {
    fx = newEffects(); // a transaction retry discards effects from the failed attempt
    const item = await tx.buildQueueItem.findUnique({ where: { id: itemId } });
    if (!item) return null; // already handled — idempotent (Doc 01 §10.2)
    if (item.completesAt.getTime() > now().getTime()) return null; // rescheduled/cancelled
    const village = await settleResources(item.villageId, tx);
    const fresh = await tx.buildQueueItem.findUnique({ where: { id: itemId } });
    if (!fresh || fresh.completesAt.getTime() > now().getTime()) return null;

    // A later job may win the worker race after downtime. Complete predecessors
    // under the same village lock so an older level cannot later downgrade it.
    const due = [fresh];
    for (const queued of due) {
      const claimed = await tx.buildQueueItem.deleteMany({ where: { id: queued.id, completesAt: { lte: now() } } });
      if (claimed.count === 0) continue;
      const level = Math.max(village.buildings[queued.buildingType as BuildingType] ?? 0, queued.targetLevel);
      await tx.building.upsert({
        where: { villageId_type: { villageId: village.id, type: queued.buildingType } },
        create: { villageId: village.id, type: queued.buildingType, level }, update: { level },
      });
      village.buildings[queued.buildingType as BuildingType] = level;
      if (village.playerId) {
        fx.emits.push({ playerId: village.playerId, event: "build:completed", payload: { villageId: village.id, type: queued.buildingType, level } });
        fx.pushes.push({ playerId: village.playerId, title: "Construction complete",
          body: `${queued.buildingType} is now level ${level} in ${village.name}`, data: { screen: "village", villageId: village.id } });
      }
    }
    await recomputePoints(item.villageId, tx);
    if (village.playerId) await enqueueOutbox(tx, "BOT_WAKE", { playerId: village.playerId, reason: "build-complete" });
    await persistEffects(tx, fx);
    return item;
  });
  if (done) await applyEffects(fx);
}

// ── train.complete ───────────────────────────────────────────────────────────

async function completeTrain(itemId: string) {
  let fx = newEffects();
  const done = await gameTx(async (tx) => {
    fx = newEffects(); // a transaction retry discards effects from the failed attempt
    const item = await tx.trainQueueItem.findUnique({ where: { id: itemId } });
    if (!item) return null;
    if (item.completesAt.getTime() > now().getTime()) return null;
    const village = await settleResources(item.villageId, tx);
    const fresh = await tx.trainQueueItem.findUnique({ where: { id: itemId } });
    if (!fresh || fresh.completesAt.getTime() > now().getTime()) return null;

    const claimed = await tx.trainQueueItem.deleteMany({ where: { id: itemId } });
    if (claimed.count === 0) return null;
    await addUnits(item.villageId, item.unitType, item.count, null, tx);

    if (village.playerId) {
      await enqueueOutbox(tx, "BOT_WAKE", { playerId: village.playerId, reason: "train-complete" });
      fx.emits.push({
        playerId: village.playerId,
        event: "train:completed",
        payload: { villageId: item.villageId, unitType: item.unitType, count: item.count },
      });
      fx.pushes.push({
        playerId: village.playerId,
        title: "Training complete",
        body: `${item.count}× ${item.unitType} ready in ${village.name}`,
        data: { screen: "village", villageId: item.villageId },
      });
    }
    await persistEffects(tx, fx);
    return item;
  });
  if (done) await applyEffects(fx);
}

// ── command.arrive ───────────────────────────────────────────────────────────

/**
 * Same-tick determinism (Doc 01 §10.5): before touching this command, resolve
 * every due command on the same target — RETURNS INCLUDED — in
 * (arrivesAt, departedAt, id) order.
 *
 * This is safe at worker concurrency > 1: a later command's job cannot jump
 * the queue because every job first walks the due list in order, and each
 * attempt to resolve an earlier command blocks on that command's row lock
 * (the atomic status claim) until whoever claimed it commits. Two jobs for
 * the same village therefore always apply effects in due-list order; jobs
 * for different villages don't interact at all.
 */
export async function handleCommandArrive(commandId: string) {
  const command = await prisma.command.findUnique({
    where: { id: commandId },
    select: { targetVillageId: true, arrivesAt: true, status: true },
  });
  if (!command || command.status !== "MARCHING" || command.arrivesAt.getTime() > Date.now()) return;
  await resolveDueAtVillage(command.targetVillageId, command.arrivesAt);
}

export async function handleCommandReturn(commandId: string) {
  const command = await prisma.command.findUnique({
    where: { id: commandId },
    select: { targetVillageId: true, arrivesAt: true, status: true },
  });
  if (!command || command.status !== "MARCHING" || command.arrivesAt.getTime() > Date.now()) return;
  await resolveDueAtVillage(command.targetVillageId, command.arrivesAt);
}

async function resolveDueAtVillage(villageId: string, upTo: Date) {
  const cutoff = new Date(Math.min(upTo.getTime(), Date.now()));
  for (;;) {
    const timer = await nextPendingTimer(cutoff, villageId);
    if (!timer) return;
    if (timer.name === "event.start") await handleEventStart(timer.id);
    else if (timer.name === "event.end") await handleEventEnd(timer.id);
    else await resolveCommittedTimer(timer);
  }
}

export async function handleBuildComplete(itemId: string) {
  const item = await prisma.buildQueueItem.findUnique({ where: { id: itemId } });
  if (!item || item.completesAt.getTime() > Date.now()) return;
  await resolveDueAtVillage(item.villageId, item.completesAt);
}

export async function handleTrainComplete(itemId: string) {
  const item = await prisma.trainQueueItem.findUnique({ where: { id: itemId } });
  if (!item || item.completesAt.getTime() > Date.now()) return;
  await resolveDueAtVillage(item.villageId, item.completesAt);
}

export async function handleTradeArrive(shipmentId: string) {
  const item = await prisma.tradeShipment.findUnique({ where: { id: shipmentId } });
  if (!item || item.status !== "MARCHING" || item.arrivesAt.getTime() > Date.now()) return;
  await resolveDueAtVillage(item.toVillageId, item.arrivesAt);
}

/** Internal dispatch uses persisted time; wall-clock eligibility stays separate. */
export async function resolveCommittedTimer(timer: PendingTimer) {
  return atGameTime(timer.at, async () => {
    switch (timer.name) {
      case "build.complete": return completeBuild(timer.id);
      case "train.complete": return completeTrain(timer.id);
      case "command.arrive": return resolveArrival(timer.id);
      case "command.return": return resolveReturn(timer.id);
      case "trade.arrive": return arriveTrade(timer.id);
      case "trade.return": return handleTradeReturn(timer.id);
      case "event.start": return completeEventStart(timer.id);
      case "event.end": return completeEventEnd(timer.id);
    }
  });
}

async function resolveArrival(commandId: string) {
  let fx = newEffects();
  const resolved = await gameTx(async (tx) => {
    fx = newEffects(); // a transaction retry discards effects from the failed attempt
    // atomic claim — the idempotency gate
    const claimed = await tx.command.updateMany({
      where: { id: commandId, status: "MARCHING", kind: { not: "RETURN" }, arrivesAt: { lte: now() } },
      data: { status: "RESOLVED" },
    });
    if (claimed.count === 0) return false;

    const command = await tx.command.findUniqueOrThrow({
      where: { id: commandId },
      include: {
        units: true,
        originVillage: { select: { id: true, name: true, x: true, y: true, playerId: true } },
      },
    });
    const target = await settleResources(command.targetVillageId, tx);
    const attackerUnits = unitsToCounts(command.units);
    const attackerPlayerId = command.ownerPlayerId;
    if (attackerPlayerId) await enqueueOutbox(tx, "BOT_WAKE", { playerId: attackerPlayerId, reason: "command-arrival" });
    if (target.playerId) await enqueueOutbox(tx, "BOT_WAKE", { playerId: target.playerId, reason: "command-arrival" });
    const attackRules = storedRules(command.ruleSnapshot) ?? await rulesForPlayer(attackerPlayerId, tx);
    const targetPlayer = target.playerId
      ? await tx.player.findUnique({
          where: { id: target.playerId },
          select: { id: true, name: true, allianceId: true, shareIncomingAttacks: true, user: { select: { accountKind: true } } },
        })
      : null;
    const attackerPlayer = attackerPlayerId
      ? await tx.player.findUnique({
          where: { id: attackerPlayerId },
          select: { id: true, name: true, allianceId: true },
        })
      : null;

    const targetSummary = { id: target.id, name: target.name, x: target.x, y: target.y };
    const originSummary = {
      id: command.originVillage.id,
      name: command.originVillage.name,
      x: command.originVillage.x,
      y: command.originVillage.y,
    };

    if (command.kind === "SCOUT") {
      const garrison = await tx.villageUnit.findMany({ where: { villageId: target.id } });
      if (attackerPlayerId) {
        const report = await createReport(attackerPlayerId, "SCOUT", {
          kind: "scout",
          target: targetSummary,
          at: now().toISOString(),
          resources: { wood: Math.floor(target.wood), clay: Math.floor(target.clay), iron: Math.floor(target.iron) },
          buildings: target.buildings,
          loyalty: target.loyalty,
          units: unitsToCounts(garrison),
        }, tx);
        fx.emits.push({ playerId: attackerPlayerId, event: "report:new", payload: { reportId: report.id, type: "SCOUT" } });
        fx.emits.push({ playerId: attackerPlayerId, event: "command:resolved", payload: { commandId, reportId: report.id } });
      }
      if (targetPlayer) {
        // SPEC-GAP: counter-espionage unspecified — defender learns they were
        // scouted (and by whom) but scouts always succeed and survive in v1
        const report = await createReport(targetPlayer.id, "SCOUT", {
          kind: "scouted",
          by: attackerPlayer?.name ?? "Unknown",
          origin: originSummary,
          target: targetSummary,
          at: now().toISOString(),
        }, tx);
        fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: report.id, type: "SCOUT" } });
      }
      // scouts head home
      const ret = await createCommand(tx, {
        kind: "RETURN",
        originVillageId: target.id,
        targetVillageId: command.originVillageId,
        ownerPlayerId: attackerPlayerId,
        units: attackerUnits,
        travelMs: travelTimeMs(
          { x: target.x, y: target.y },
          { x: originSummary.x, y: originSummary.y },
          slowestSpeed(attackerUnits),
          target.worldSpeed * attackRules.armyMovement,
        ),
        ruleSnapshot: attackRules,
      });
      fx.jobs.push({ name: "command.return", entityId: ret.command.id, delayMs: ret.delayMs });
      await persistEffects(tx, fx);
      return true;
    }

    if (command.kind === "SUPPORT") {
      for (const [unitType, count] of Object.entries(attackerUnits)) {
        await addUnits(target.id, unitType, count ?? 0, command.originVillageId, tx, { ownerPlayerId: attackerPlayerId, rules: attackRules });
      }
      if (attackerPlayerId) {
        const report = await createReport(attackerPlayerId, "SUPPORT", {
          kind: "support-arrived",
          target: targetSummary,
          units: attackerUnits,
          at: now().toISOString(),
        }, tx);
        fx.emits.push({ playerId: attackerPlayerId, event: "report:new", payload: { reportId: report.id, type: "SUPPORT" } });
      }
      if (targetPlayer && targetPlayer.id !== attackerPlayerId) {
        const report = await createReport(targetPlayer.id, "SUPPORT", {
          kind: "support-received",
          from: attackerPlayer?.name ?? "Unknown",
          origin: originSummary,
          units: attackerUnits,
          at: now().toISOString(),
        }, tx);
        fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: report.id, type: "SUPPORT" } });
      }
      await persistEffects(tx, fx);
      return true;
    }

    // ── ATTACK ──
    const defenderStacks = await tx.villageUnit.findMany({
      where: { villageId: target.id },
      include: { supportFromVillage: { select: { id: true, playerId: true } } },
    });
    const defenderUnits = unitsToCounts(defenderStacks);
    const wallLevel = target.buildings.WALL;
    const luck = (Math.random() * 2 - 1) * 0.15;
    const defenderRules = await Promise.all(defenderStacks.map(async stack => {
      if (!stack.supportFromVillageId) return target.rules;
      return storedRules(stack.ruleSnapshot) ?? await rulesForPlayer(stack.ownerPlayerId ?? stack.supportFromVillage?.playerId ?? null, tx);
    }));
    const battle = resolveBattle(attackerUnits, defenderUnits, wallLevel, luck, {
      attack: attackRules.combatAttack,
      defenderStacks: defenderStacks.map((stack, index) => ({ units: { [stack.unitType]: stack.count }, defense: defenderRules[index].combatDefense })),
    });

    // apply defender losses per stack (same fraction across all stacks/types)
    const allocatedLosses = allocateStackLosses(defenderStacks, battle.defenderLosses);
    const supportLossByPlayer = new Map<string, UnitCounts>();
    for (const stack of defenderStacks) {
      const lost = allocatedLosses[stack.id] ?? 0;
      if (lost <= 0) continue;
      if (lost >= stack.count) await tx.villageUnit.delete({ where: { id: stack.id } });
      else await tx.villageUnit.update({ where: { id: stack.id }, data: { count: stack.count - lost } });
      const supporterId = stack.ownerPlayerId ?? stack.supportFromVillage?.playerId;
      if (supporterId && supporterId !== target.playerId) {
        const cur = supportLossByPlayer.get(supporterId) ?? {};
        cur[stack.unitType as UnitType] = (cur[stack.unitType as UnitType] ?? 0) + lost;
        supportLossByPlayer.set(supporterId, cur);
      }
    }

    // loot
    let loot = { wood: 0, clay: 0, iron: 0 };
    const survivors = battle.attackerSurvivors;
    if (battle.attackerWon && sumCounts(survivors) > 0) {
      loot = computeLoot(totalCarry(survivors), {
        wood: target.wood,
        clay: target.clay,
        iron: target.iron,
      });
      await tx.village.update({
        where: { id: target.id },
        data: {
          wood: target.wood - loot.wood,
          clay: target.clay - loot.clay,
          iron: target.iron - loot.iron,
        },
      });
    }

    // event progress: loot race + barbarian hunt
    if (attackerPlayerId && battle.attackerWon) {
      await recordEventProgress(
        target.worldId,
        attackerPlayerId,
        "LOOT",
        loot.wood + loot.clay + loot.iron,
        tx,
      );
      if (target.playerId === null) {
        await recordEventProgress(target.worldId, attackerPlayerId, "BARB_WIN", 1, tx);
      }
    }

    // conquest (Doc 03 §4)
    const survivingNobles = survivors.NOBLE ?? 0;
    const loyaltyHit = rollLoyaltyHit(Math.random());
    const capture = decideCapture({
      attackerWon: battle.attackerWon,
      survivingNobles,
      targetIsOwnVillage: attackerPlayerId != null && target.playerId === attackerPlayerId,
      currentLoyalty: target.loyalty,
      loyaltyHit,
    });
    if (capture.loyaltyHit > 0 || capture.captured) {
      await tx.village.update({
        where: { id: target.id },
        data: { loyalty: capture.newLoyalty, loyaltyUpdatedAt: now() },
      });
    }

    let capturedByName: string | null = null;
    if (capture.captured && attackerPlayerId) {
      // consume one surviving noble as governor
      survivors.NOBLE = survivingNobles - 1;
      // previous owner's remaining garrison is destroyed; foreign support goes home
      await tx.villageUnit.deleteMany({
        where: { villageId: target.id, supportFromVillageId: null },
      });
      const expelled = await expelAllSupport(tx, target.id);
      for (const e of expelled) {
        fx.jobs.push({ name: "command.return", entityId: e.command.id, delayMs: e.delayMs });
      }
      // zero out the train queue; build queue keeps running for the new owner
      const trainItems = await tx.trainQueueItem.findMany({ where: { villageId: target.id } });
      fx.removeJobs.push(...trainItems.map((t) => t.jobId));
      await tx.trainQueueItem.deleteMany({ where: { villageId: target.id } });

      await tx.village.update({ where: { id: target.id }, data: { playerId: attackerPlayerId } });
      await recomputePoints(target.id, tx);
      if (targetPlayer) {
        await tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${targetPlayer.id} FOR UPDATE`;
        const points = await tx.village.aggregate({ where: { playerId: targetPlayer.id }, _sum: { points: true } });
        await tx.player.update({ where: { id: targetPlayer.id }, data: { points: points._sum.points ?? 0 } });
      }
      capturedByName = attackerPlayer?.name ?? "Unknown";

      if (targetPlayer) {
        const remaining = await tx.village.count({ where: { playerId: targetPlayer.id } });
        const lostReport = await createReport(targetPlayer.id, "CONQUEST", {
          kind: "village-lost",
          village: targetSummary,
          by: capturedByName,
          at: now().toISOString(),
        }, tx);
        fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: lostReport.id, type: "CONQUEST" } });
        fx.emits.push({ playerId: targetPlayer.id, event: "village:lost", payload: { villageId: target.id } });
        fx.pushes.push({
          playerId: targetPlayer.id,
          title: "Village lost!",
          body: `${target.name} has been conquered by ${capturedByName}`,
          data: { screen: "reports" },
        });
        if (targetPlayer.allianceId) {
          fx.emits.push({ allianceId: targetPlayer.allianceId, event: "alliance:village-lost", payload: { village: targetSummary, by: capturedByName } });
        }
        // rimming (Doc 03 §4.4): last village lost → respawn on the world edge
        const worldSettings = (await tx.world.findUniqueOrThrow({ where: { id: target.worldId }, select: { botSettings: true } })).botSettings as Record<string, unknown>;
        if (remaining === 0 && targetPlayer.user.accountKind === "COMPUTER" && worldSettings.defeatPolicy !== "respawn") {
          await enqueueOutbox(tx, "BOT_DEFEATED", { playerId: targetPlayer.id });
        } else if (remaining === 0) {
          const respawn = await spawnPlayerVillage(tx, {
            worldId: target.worldId,
            playerId: targetPlayer.id,
            playerName: targetPlayer.name,
            atEdge: true,
          });
          await tx.player.update({
            where: { id: targetPlayer.id },
            data: { rimmedCount: { increment: 1 } },
          });
          await recomputePoints(respawn.id, tx);
          const rimReport = await createReport(targetPlayer.id, "SYSTEM", {
            kind: "rimmed",
            body: "Your last village has fallen. You have been given a fresh start on the edge of the world, with 24h protection.",
            village: { id: respawn.id, name: respawn.name, x: respawn.x, y: respawn.y },
          }, tx);
          // 24h protection for rimmed players (Doc 03 §4)
          await tx.player.update({
            where: { id: targetPlayer.id },
            data: { protectionUntil: new Date(now().getTime() + 24 * 3_600_000) },
          });
          fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: rimReport.id, type: "SYSTEM" } });
        }
      }
      if (attackerPlayer?.allianceId) {
        fx.emits.push({ allianceId: attackerPlayer.allianceId, event: "alliance:village-captured", payload: { village: targetSummary, by: capturedByName } });
      }
    }

    // survivors march home with the loot
    if (sumCounts(survivors) > 0) {
      const ret = await createCommand(tx, {
        kind: "RETURN",
        originVillageId: target.id,
        targetVillageId: command.originVillageId,
        ownerPlayerId: attackerPlayerId,
        units: survivors,
        travelMs: travelTimeMs(
          { x: target.x, y: target.y },
          { x: originSummary.x, y: originSummary.y },
          slowestSpeed(survivors),
          target.worldSpeed * attackRules.armyMovement,
        ),
        loot,
        ruleSnapshot: attackRules,
      });
      fx.jobs.push({ name: "command.return", entityId: ret.command.id, delayMs: ret.delayMs });
    }

    // reports (Doc 01 §2.5.6) — full JSON snapshots, auditable forever
    const battleCommon = {
      kind: "battle",
      at: now().toISOString(),
      origin: originSummary,
      target: targetSummary,
      attackerName: attackerPlayer?.name ?? "Barbarians",
      defenderName: targetPlayer?.name ?? "Barbarians",
      attackerWon: battle.attackerWon,
      luck: battle.luck,
      wallLevel,
      loyalty: capture.loyaltyHit > 0
        ? { hit: capture.loyaltyHit, after: capture.newLoyalty, captured: capture.captured }
        : null,
    };
    if (attackerPlayerId) {
      const report = await createReport(attackerPlayerId, "BATTLE", {
        ...battleCommon,
        perspective: "attacker",
        attacker: { sent: attackerUnits, losses: battle.attackerLosses, survivors },
        defender: { sent: defenderUnits, losses: battle.defenderLosses, survivors: battle.defenderSurvivors },
        loot,
        captured: capture.captured,
      }, tx);
      fx.emits.push({ playerId: attackerPlayerId, event: "command:resolved", payload: { commandId, reportId: report.id } });
      fx.emits.push({ playerId: attackerPlayerId, event: "report:new", payload: { reportId: report.id, type: "BATTLE" } });
      fx.pushes.push({
        playerId: attackerPlayerId,
        title: battle.attackerWon ? "Victory!" : "Defeat",
        body: `Your attack on ${target.name} has ${battle.attackerWon ? "succeeded" : "failed"}`,
        data: { screen: "report", reportId: report.id },
      });
    }
    if (targetPlayer && !capture.captured) {
      // Doc 01 §2.5: defender's report hides attacker survivor counts unless
      // the defender scouted. SPEC-GAP: v1 always hides survivors AND losses
      // (losses would reveal survivors by subtraction); sent counts are shown.
      const report = await createReport(targetPlayer.id, "BATTLE", {
        ...battleCommon,
        perspective: "defender",
        attacker: { sent: attackerUnits },
        defender: { sent: defenderUnits, losses: battle.defenderLosses, survivors: battle.defenderSurvivors },
        loot,
      }, tx);
      fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: report.id, type: "BATTLE" } });
      fx.emits.push({ playerId: targetPlayer.id, event: "village:attacked", payload: { villageId: target.id, reportId: report.id } });
      fx.pushes.push({
        playerId: targetPlayer.id,
        title: "Your village was attacked",
        body: `${attackerPlayer?.name ?? "An enemy"} attacked ${target.name}`,
        data: { screen: "report", reportId: report.id },
      });
    }
    // condensed reports for support owners (Doc 02 §5)
    for (const [supporterId, losses] of supportLossByPlayer) {
      if (supporterId === attackerPlayerId) continue;
      const report = await createReport(supporterId, "SUPPORT", {
        kind: "support-losses",
        target: targetSummary,
        losses,
        attackerWon: battle.attackerWon,
        at: now().toISOString(),
      }, tx);
      fx.emits.push({ playerId: supporterId, event: "report:new", payload: { reportId: report.id, type: "SUPPORT" } });
    }
    await persistEffects(tx, fx);
    return true;
  });
  if (resolved) await applyEffects(fx);
}

// ── trade.arrive / trade.return ──────────────────────────────────────────────

async function arriveTrade(shipmentId: string) {
  let fx = newEffects();
  const resolved = await gameTx(async (tx) => {
    fx = newEffects(); // a transaction retry discards effects from the failed attempt
    const claimed = await tx.tradeShipment.updateMany({
      where: { id: shipmentId, status: "MARCHING", arrivesAt: { lte: now() } },
      data: { status: "RETURNING" },
    });
    if (claimed.count === 0) return false;

    const shipment = await tx.tradeShipment.findUniqueOrThrow({
      where: { id: shipmentId },
      include: {
        fromVillage: { select: { id: true, name: true, playerId: true } },
        toVillage: { select: { id: true, name: true, playerId: true } },
      },
    });
    await depositResources(shipment.toVillageId, {
      wood: shipment.wood,
      clay: shipment.clay,
      iron: shipment.iron,
    }, tx);

    // merchants walk home — same distance, same duration as the way out
    const legMs = Math.max(1000, shipment.arrivesAt.getTime() - shipment.departedAt.getTime());
    const returnsAt = new Date(shipment.arrivesAt.getTime() + legMs);
    await tx.tradeShipment.update({
      where: { id: shipmentId },
      data: { arrivesAt: returnsAt },
    });
    fx.jobs.push({ name: "trade.return", entityId: shipmentId, delayMs: returnsAt.getTime() - Date.now() });

    if (shipment.toVillage.playerId) {
      const report = await createReport(shipment.toVillage.playerId, "TRADE", {
        kind: "delivery",
        from: shipment.fromVillage.name,
        to: shipment.toVillage.name,
        wood: Math.floor(shipment.wood),
        clay: Math.floor(shipment.clay),
        iron: Math.floor(shipment.iron),
        at: now().toISOString(),
      }, tx);
      fx.emits.push({ playerId: shipment.toVillage.playerId, event: "report:new", payload: { reportId: report.id, type: "TRADE" } });
      fx.emits.push({ playerId: shipment.toVillage.playerId, event: "resources:sync", payload: { villageId: shipment.toVillageId } });
    }
    await persistEffects(tx, fx);
    return true;
  });
  if (resolved) await applyEffects(fx);
}

export async function handleTradeReturn(shipmentId: string) {
  await gameTx(async (tx) => {
    await tx.tradeShipment.updateMany({
      where: { id: shipmentId, status: "RETURNING", arrivesAt: { lte: now() } },
      data: { status: "DONE" },
    });
  });
}

// ── command.return ───────────────────────────────────────────────────────────

async function resolveReturn(commandId: string) {
  let fx = newEffects();
  const resolved = await gameTx(async (tx) => {
    fx = newEffects(); // a transaction retry discards effects from the failed attempt
    const claimed = await tx.command.updateMany({
      where: { id: commandId, status: "MARCHING", kind: "RETURN", arrivesAt: { lte: now() } },
      data: { status: "RESOLVED" },
    });
    if (claimed.count === 0) return false;

    const command = await tx.command.findUniqueOrThrow({
      where: { id: commandId },
      include: { units: true },
    });
    const home = await settleResources(command.targetVillageId, tx);
    if (home.playerId) await enqueueOutbox(tx, "BOT_WAKE", { playerId: home.playerId, reason: "command-return" });

    // Doc 03 §4: commands returning to a village lost meanwhile are destroyed
    if (home.playerId !== command.ownerPlayerId) {
      if (command.ownerPlayerId) {
        const report = await createReport(command.ownerPlayerId, "SYSTEM", {
          kind: "return-disbanded",
          body: `Your returning army found ${home.name} in enemy hands and disbanded.`,
          village: { id: home.id, name: home.name, x: home.x, y: home.y },
        }, tx);
        fx.emits.push({ playerId: command.ownerPlayerId, event: "report:new", payload: { reportId: report.id, type: "SYSTEM" } });
      }
      await persistEffects(tx, fx);
      return true;
    }

    for (const u of command.units) {
      await addUnits(home.id, u.unitType, u.count, null, tx);
    }
    if (command.lootWood || command.lootClay || command.lootIron) {
      // deposit is capped at warehouse capacity inside depositResources
      await depositResources(home.id, {
        wood: command.lootWood,
        clay: command.lootClay,
        iron: command.lootIron,
      }, tx);
    }
    if (home.playerId) {
      fx.emits.push({
        playerId: home.playerId,
        event: "resources:sync",
        payload: { villageId: home.id },
      });
    }
    await persistEffects(tx, fx);
    return true;
  });
  if (resolved) await applyEffects(fx);
}
