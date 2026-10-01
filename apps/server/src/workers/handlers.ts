import {
  LUCK_RANGE,
  computeLoot,
  resolveBattle,
  slowestSpeed,
  totalCarry,
  travelTimeMs,
  type UnitCounts,
  type UnitType,
} from "@warband/shared";
import { gameTx, prisma } from "../lib/prisma";
import { now } from "../lib/time";
import { depositResources, settleResources } from "../services/economy";
import { recomputePlayerPoints, recomputePoints } from "../services/construction";
import { addUnits } from "../services/training";
import { createCommand, expelAllSupport } from "../services/commands";
import { decideCapture, rollLoyaltyHit } from "../services/conquest";
import { createReport } from "../services/reports";
import { spawnPlayerVillage } from "../services/worldgen";
import { recordEventProgress } from "../services/events";

import { effectsTx } from '../lib/outbox';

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

export async function handleBuildComplete(itemId: string) {

  await effectsTx(async (tx, fx) => {
    const item = await tx.buildQueueItem.findUnique({ where: { id: itemId } });
    if (!item) return null; // already handled — idempotent (Doc 01 §10.2)
    if (item.completesAt.getTime() > Date.now() + 1500) return null; // rescheduled/cancelled

    // atomic claim: the reconcile sweep runs these handlers concurrently with
    // the worker — deleteMany returns 0 for the loser instead of throwing
    const claimed = await tx.buildQueueItem.deleteMany({ where: { id: itemId } });
    if (claimed.count === 0) return null;
    const village = await settleResources(item.villageId, tx);
    await tx.building.upsert({
      where: { villageId_type: { villageId: item.villageId, type: item.buildingType } },
      create: { villageId: item.villageId, type: item.buildingType, level: item.targetLevel },
      update: { level: item.targetLevel },
    });
    await recomputePoints(item.villageId, tx);

    if (village.playerId) {
      fx.emits.push({
        playerId: village.playerId,
        event: "build:completed",
        payload: { villageId: item.villageId, type: item.buildingType, level: item.targetLevel },
      });
      fx.pushes.push({
        playerId: village.playerId,
        title: "Construction complete",
        body: `${item.buildingType} is now level ${item.targetLevel} in ${village.name}`,
        data: { screen: "village", villageId: item.villageId },
      });
    }
    return item;
  });

}

// ── train.complete ───────────────────────────────────────────────────────────

export async function handleTrainComplete(itemId: string) {

  await effectsTx(async (tx, fx) => {
    const item = await tx.trainQueueItem.findUnique({ where: { id: itemId } });
    if (!item) return null;
    if (item.completesAt.getTime() > Date.now() + 1500) return null;

    const claimed = await tx.trainQueueItem.deleteMany({ where: { id: itemId } });
    if (claimed.count === 0) return null;
    const village = await settleResources(item.villageId, tx);
    await addUnits(item.villageId, item.unitType, item.count, null, tx);

    if (village.playerId) {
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
    return item;
  });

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
  if (!command || command.status !== "MARCHING") return;
  await resolveDueAtVillage(command.targetVillageId, command.arrivesAt);
}

export async function handleCommandReturn(commandId: string) {
  const command = await prisma.command.findUnique({
    where: { id: commandId },
    select: { targetVillageId: true, arrivesAt: true, status: true },
  });
  if (!command || command.status !== "MARCHING") return;
  await resolveDueAtVillage(command.targetVillageId, command.arrivesAt);
}

async function resolveDueAtVillage(villageId: string, upTo: Date) {
  const due = await prisma.command.findMany({
    where: {
      targetVillageId: villageId,
      status: "MARCHING",
      arrivesAt: { lte: upTo },
    },
    orderBy: [{ arrivesAt: "asc" }, { departedAt: "asc" }, { id: "asc" }],
    select: { id: true, kind: true },
  });
  for (const cmd of due) {
    if (cmd.kind === "RETURN") await resolveReturn(cmd.id);
    else await resolveArrival(cmd.id);
  }
}

async function resolveArrival(commandId: string) {

  await effectsTx(async (tx, fx) => {
    // atomic claim — the idempotency gate
    const claimed = await tx.command.updateMany({
      where: { id: commandId, status: "MARCHING" },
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
    const targetPlayer = target.playerId
      ? await tx.player.findUnique({
          where: { id: target.playerId },
          select: { id: true, name: true, allianceId: true, shareIncomingAttacks: true },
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
          target.worldSpeed,
        ),
      });
      fx.jobs.push({ name: "command.return", entityId: ret.command.id, delayMs: ret.delayMs });
      return true;
    }

    if (command.kind === "SUPPORT") {
      for (const [unitType, count] of Object.entries(attackerUnits)) {
        await addUnits(target.id, unitType, count ?? 0, command.originVillageId, tx);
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
      return true;
    }

    // ── ATTACK ──
    // An attack landing on a village the attacker captured MID-FLIGHT (the
    // standard noble-train pattern: wave 1 captures, wave 2 lands seconds
    // later) must bounce, not battle: resolving it would loot the attacker's
    // own resources into a cap-free RETURN (the exact exploit the send-time
    // self-attack block closes) and kill any allied support rushed in.
    if (attackerPlayerId && target.playerId === attackerPlayerId) {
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
          target.worldSpeed,
        ),
      });
      fx.jobs.push({ name: "command.return", entityId: ret.command.id, delayMs: ret.delayMs });
      const report = await createReport(attackerPlayerId, "SYSTEM", {
        kind: "attack-bounced",
        body: `${target.name} is already yours — your army turned around without fighting.`,
        village: targetSummary,
        at: now().toISOString(),
      }, tx);
      fx.emits.push({ playerId: attackerPlayerId, event: "command:resolved", payload: { commandId, reportId: report.id } });
      fx.emits.push({ playerId: attackerPlayerId, event: "report:new", payload: { reportId: report.id, type: "SYSTEM" } });
      return true;
    }

    const defenderStacks = await tx.villageUnit.findMany({
      where: { villageId: target.id },
      include: { supportFromVillage: { select: { id: true, playerId: true } } },
    });
    const defenderUnits = unitsToCounts(defenderStacks);
    const wallLevel = target.buildings.WALL;
    const luck = (Math.random() * 2 - 1) * LUCK_RANGE; // shared constant, not a copy
    const battle = resolveBattle(attackerUnits, defenderUnits, wallLevel, luck);

    // Apply the EXACT per-type losses shared computed (battle.defenderLosses —
    // the same numbers the reports show), distributed across stacks by largest
    // remainder. Recomputing the ratio^1.5 curve here and rounding per stack
    // (the previous shape) could drift ±1 from the reported losses when a unit
    // type was split across several support stacks.
    const supportLossByPlayer = new Map<string, UnitCounts>();
    const stacksByType = new Map<string, typeof defenderStacks>();
    for (const stack of defenderStacks) {
      const group = stacksByType.get(stack.unitType) ?? [];
      group.push(stack);
      stacksByType.set(stack.unitType, group);
    }
    for (const [unitType, group] of stacksByType) {
      const totalLost = battle.defenderLosses[unitType as UnitType] ?? 0;
      if (totalLost <= 0) continue;
      const typeTotal = group.reduce((s, g) => s + g.count, 0);
      // largest-remainder apportionment: floors first, then +1 to the largest
      // fractional remainders until the type's losses are fully assigned
      const shares = group.map((stack) => {
        const exact = typeTotal > 0 ? (stack.count * totalLost) / typeTotal : 0;
        return { stack, base: Math.min(stack.count, Math.floor(exact)), frac: exact % 1 };
      });
      let remaining = totalLost - shares.reduce((s, x) => s + x.base, 0);
      shares.sort((a, b) => b.frac - a.frac);
      for (const share of shares) {
        if (remaining <= 0) break;
        if (share.base < share.stack.count) {
          share.base += 1;
          remaining -= 1;
        }
      }
      for (const { stack, base: lost } of shares) {
        if (lost <= 0) continue;
        if (lost >= stack.count) await tx.villageUnit.delete({ where: { id: stack.id } });
        else await tx.villageUnit.update({ where: { id: stack.id }, data: { count: stack.count - lost } });
        const supporterId = stack.supportFromVillage?.playerId;
        if (supporterId && supporterId !== target.playerId) {
          const cur = supportLossByPlayer.get(supporterId) ?? {};
          cur[stack.unitType as UnitType] = (cur[stack.unitType as UnitType] ?? 0) + lost;
          supportLossByPlayer.set(supporterId, cur);
        }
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

    const capturedByName = capture.captured ? (attackerPlayer?.name ?? "Unknown") : null;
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
      // Support this village had stationed ELSEWHERE dies with the regime
      // change: VillageUnit has no owner column — ownership is derived via
      // supportFromVillage.playerId — so leaving the rows would let the
      // conqueror recall (steal) the old owner's troops, mis-attribute their
      // battle losses, and bill their population to the conquered village.
      await tx.villageUnit.deleteMany({ where: { supportFromVillageId: target.id } });
      // In-flight SUPPORT that departed from this village would re-create
      // exactly such stacks on arrival — cancel it (units die mid-march).
      // In-flight ATTACKs still resolve under the old owner's name and their
      // returns disband at the captured home, so they need no handling here.
      const inFlightSupport = await tx.command.findMany({
        where: { originVillageId: target.id, kind: "SUPPORT", status: "MARCHING" },
        select: { id: true, jobId: true },
      });
      if (inFlightSupport.length > 0) {
        await tx.command.updateMany({
          where: { id: { in: inFlightSupport.map((c) => c.id) } },
          data: { status: "CANCELLED" },
        });
        fx.removeJobs.push(...inFlightSupport.map((c) => c.jobId));
      }
      // zero out the train queue; build queue keeps running for the new owner
      const trainItems = await tx.trainQueueItem.findMany({ where: { villageId: target.id } });
      fx.removeJobs.push(...trainItems.map((t) => t.jobId));
      await tx.trainQueueItem.deleteMany({ where: { villageId: target.id } });

      await tx.village.update({ where: { id: target.id }, data: { playerId: attackerPlayerId } });
      await recomputePoints(target.id, tx);
      // the LOSER's total still contains the lost village until re-summed
      if (targetPlayer) await recomputePlayerPoints(targetPlayer.id, tx);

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
        // rimming (Doc 03 §4.4): last village lost → respawn on the world edge.
        // A respawn failure (WORLD_FULL on a packed map) must not roll back
        // the battle: the capture would then stay MARCHING forever and poison
        // every reconcile sweep behind it. Savepoint-isolate the respawn.
        if (remaining === 0) {
          // Retry transient failures (spawn-tile P2002 race with a concurrent
          // registration, deadlock) like the register/join paths do — a single
          // attempt converted a routine tile race into a permanently
          // villageless player, since the battle commits RESOLVED and nothing
          // ever re-runs the respawn.
          for (let attempt = 0; attempt < 3; attempt++) {
            await tx.$executeRaw`SAVEPOINT rim_respawn`;
            try {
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
                data: { protectionUntil: new Date(Date.now() + 24 * 3_600_000) },
              });
              fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: rimReport.id, type: "SYSTEM" } });
              await tx.$executeRaw`RELEASE SAVEPOINT rim_respawn`;
              break;
            } catch (err) {
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT rim_respawn`;
              if (attempt < 2) continue; // fresh tile roll next attempt
              // world genuinely full (or persistent failure): the player stays
              // villageless — surfaced in logs for an admin rather than
              // wedging the battle forever
              console.error(`rim respawn failed for player ${targetPlayer.id}`, err);
            }
          }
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
          target.worldSpeed,
        ),
        loot,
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
    if (targetPlayer) {
      // Doc 01 §2.5: defender's report hides attacker survivor counts unless
      // the defender scouted. SPEC-GAP: v1 always hides survivors AND losses
      // (losses would reveal survivors by subtraction); sent counts are shown.
      // Sent even when the village was captured — the CONQUEST notice alone
      // stripped the defender of all forensics for their most important battle.
      const report = await createReport(targetPlayer.id, "BATTLE", {
        ...battleCommon,
        perspective: "defender",
        attacker: { sent: attackerUnits },
        defender: { sent: defenderUnits, losses: battle.defenderLosses, survivors: battle.defenderSurvivors },
        loot,
        captured: capture.captured,
      }, tx);
      fx.emits.push({ playerId: targetPlayer.id, event: "report:new", payload: { reportId: report.id, type: "BATTLE" } });
      fx.emits.push({ playerId: targetPlayer.id, event: "village:attacked", payload: { villageId: target.id, reportId: report.id } });
      if (!capture.captured) {
        // on capture the "Village lost!" push already covers it — don't double-push
        fx.pushes.push({
          playerId: targetPlayer.id,
          title: "Your village was attacked",
          body: `${attackerPlayer?.name ?? "An enemy"} attacked ${target.name}`,
          data: { screen: "report", reportId: report.id },
        });
      }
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
    return true;
  });

}

// ── trade.arrive / trade.return ──────────────────────────────────────────────

export async function handleTradeArrive(shipmentId: string) {

  await effectsTx(async (tx, fx) => {
    const claimed = await tx.tradeShipment.updateMany({
      where: { id: shipmentId, status: "MARCHING" },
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
    const deposited = await depositResources(shipment.toVillageId, {
      wood: shipment.wood,
      clay: shipment.clay,
      iron: shipment.iron,
    }, tx);

    // merchants walk home — same distance, same duration as the way out
    const legMs = Math.max(1000, shipment.arrivesAt.getTime() - shipment.departedAt.getTime());
    const returnsAt = new Date(Date.now() + legMs);
    await tx.tradeShipment.update({
      where: { id: shipmentId },
      data: { arrivesAt: returnsAt },
    });
    fx.jobs.push({ name: "trade.return", entityId: shipmentId, delayMs: legMs });

    if (shipment.toVillage.playerId) {
      const lostTotal = deposited.lost.wood + deposited.lost.clay + deposited.lost.iron;
      const deliveryPayload: {
        kind: string;
        from: string;
        to: string;
        wood: number;
        clay: number;
        iron: number;
        at: string;
        lostToCapacity?: { wood: number; clay: number; iron: number };
      } = {
        kind: "delivery",
        from: shipment.fromVillage.name,
        to: shipment.toVillage.name,
        wood: Math.floor(shipment.wood),
        clay: Math.floor(shipment.clay),
        iron: Math.floor(shipment.iron),
        at: now().toISOString(),
      };
      // anything above warehouse capacity is destroyed — say so instead of
      // letting the buyer believe they were shorted
      if (lostTotal > 0) deliveryPayload.lostToCapacity = deposited.lost;
      const report = await createReport(shipment.toVillage.playerId, "TRADE", deliveryPayload, tx);
      fx.emits.push({ playerId: shipment.toVillage.playerId, event: "report:new", payload: { reportId: report.id, type: "TRADE" } });
      fx.emits.push({ playerId: shipment.toVillage.playerId, event: "resources:sync", payload: { villageId: shipment.toVillageId } });
    }
    return true;
  });

}

export async function handleTradeReturn(shipmentId: string) {
  await gameTx(async (tx) => {
    await tx.tradeShipment.updateMany({
      where: { id: shipmentId, status: "RETURNING" },
      data: { status: "DONE" },
    });
  });
}

// ── command.return ───────────────────────────────────────────────────────────

async function resolveReturn(commandId: string) {

  await effectsTx(async (tx, fx) => {
    const claimed = await tx.command.updateMany({
      where: { id: commandId, status: "MARCHING", kind: "RETURN" },
      data: { status: "RESOLVED" },
    });
    if (claimed.count === 0) return false;

    const command = await tx.command.findUniqueOrThrow({
      where: { id: commandId },
      include: { units: true },
    });
    const home = await settleResources(command.targetVillageId, tx);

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
    return true;
  });

}
