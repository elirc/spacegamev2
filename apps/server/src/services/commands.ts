import {
  UNITS,
  DEFAULT_BOT_CONFIG,
  slowestSpeed,
  travelTimeMs,
  unitCountsSchema,
  type UnitCounts,
  type UnitType,
} from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { jobIdFor } from "../lib/queues";
import { addMs, msUntil, now } from "../lib/time";
import { GameError, settleResources } from "./economy";
import { isProtected } from "./worldgen";
import { rulesForPlayer, storedRules, type MechanicalRules } from "./rules";

export const CANCEL_WINDOW_MS = 60_000; // Doc 01 §7.1

/** Remove own units from a garrison stack, verifying availability. */
export async function removeOwnUnits(villageId: string, units: UnitCounts, tx: Tx) {
  for (const [unitType, count] of Object.entries(units)) {
    if (!count || count <= 0) continue;
    const stacks = await tx.villageUnit.findMany({
      where: { villageId, unitType, supportFromVillageId: null },
      orderBy: { id: "asc" },
    });
    if (stacks.reduce((sum, stack) => sum + stack.count, 0) < count) {
      throw new GameError("INSUFFICIENT_UNITS", `Not enough ${unitType}`);
    }
    let remaining = count;
    for (const stack of stacks) {
      const taken = Math.min(remaining, stack.count);
      if (taken === stack.count) await tx.villageUnit.delete({ where: { id: stack.id } });
      else if (taken > 0) await tx.villageUnit.update({ where: { id: stack.id }, data: { count: stack.count - taken } });
      remaining -= taken;
      if (remaining === 0) break;
    }
  }
}

/**
 * Create a command row + units + (deterministic) job id. Caller schedules the
 * BullMQ job after commit.
 */
export async function createCommand(
  tx: Tx,
  params: {
    kind: "ATTACK" | "SUPPORT" | "SCOUT" | "RETURN";
    originVillageId: string;
    targetVillageId: string;
    ownerPlayerId: string | null;
    units: UnitCounts;
    travelMs: number;
    loot?: { wood: number; clay: number; iron: number };
    ruleSnapshot?: MechanicalRules;
  },
) {
  if (!Number.isFinite(params.travelMs) || params.travelMs < 0 ||
      Object.entries(params.units).some(([type, count]) => !UNITS[type as UnitType] || !Number.isSafeInteger(count) || count! < 0 || count! > 2_147_483_647) ||
      !Object.values(params.units).some(count => count! > 0)) throw new GameError("BAD_UNITS", "Invalid command units or travel duration");
  const at = now();
  const arrivesAt = addMs(at, Math.max(1000, params.travelMs));
  const jobName = params.kind === "RETURN" ? "command.return" : "command.arrive";
  const rules = params.ruleSnapshot ?? await rulesForPlayer(params.ownerPlayerId, tx);
  const command = await tx.command.create({
    data: {
      kind: params.kind,
      originVillageId: params.originVillageId,
      targetVillageId: params.targetVillageId,
      ownerPlayerId: params.ownerPlayerId,
      departedAt: at,
      arrivesAt,
      lootWood: params.loot?.wood ?? 0,
      lootClay: params.loot?.clay ?? 0,
      lootIron: params.loot?.iron ?? 0,
      jobId: "",
      ruleSnapshot: { ...rules },
    },
  });
  const jobId = jobIdFor(jobName, command.id);
  await tx.command.update({ where: { id: command.id }, data: { jobId } });
  await tx.commandUnit.createMany({
    data: Object.entries(params.units)
      .filter(([, c]) => (c ?? 0) > 0)
      .map(([unitType, count]) => ({ commandId: command.id, unitType, count: count! })),
  });
  return { command: { ...command, jobId, arrivesAt }, jobName, delayMs: msUntil(arrivesAt) };
}

/** Validate + create an outgoing ATTACK / SUPPORT / SCOUT (Doc 01 §6.1). */
export async function sendCommand(
  tx: Tx,
  params: {
    playerId: string;
    originVillageId: string;
    targetVillageId: string;
    kind: "ATTACK" | "SUPPORT" | "SCOUT";
    units: UnitCounts;
  },
) {
  const { playerId, originVillageId, targetVillageId, kind, units } = params;
  if (!unitCountsSchema.safeParse(units).success) {
    throw new GameError("BAD_UNITS", "Units must be a nonempty set of positive integer counts");
  }
  if (originVillageId === targetVillageId) {
    throw new GameError("BAD_TARGET", "Cannot target the origin village");
  }

  // Row-lock the origin village (same serialization point as spending) so two
  // concurrent sends cannot both read and march off with the same garrison.
  const origin = await settleResources(originVillageId, tx);
  if (origin.playerId !== playerId) {
    throw new GameError("FORBIDDEN", "Not your village");
  }
  const target = await tx.village.findUnique({
    where: { id: targetVillageId },
    select: { id: true, playerId: true, worldId: true, x: true, y: true },
  });
  if (!target || target.worldId !== origin.worldId) {
    throw new GameError("BAD_TARGET", "Target village not found");
  }

  // Nobles cannot be sent as support (Doc 03 §5); scouts-only rule for SCOUT
  if (kind !== "ATTACK" && (units.NOBLE ?? 0) > 0) {
    throw new GameError("NOBLE_NOT_ALLOWED", "Nobles can only be sent in attacks");
  }
  if (kind === "SCOUT") {
    for (const [unitType, count] of Object.entries(units)) {
      if ((count ?? 0) > 0 && unitType !== "SCOUT") {
        throw new GameError("SCOUTS_ONLY", "Scout missions can only contain scouts");
      }
    }
  }
  for (const unitType of Object.keys(units)) {
    if (!UNITS[unitType as UnitType]) throw new GameError("BAD_UNIT", `Unknown unit ${unitType}`);
  }

  // Beginner protection (Doc 01 §2.6): protected players can neither attack
  // nor be attacked by players. Barbarians are always fair game.
  if (kind === "ATTACK" && target.playerId) {
    const [attacker, defender] = await Promise.all([
      tx.player.findUniqueOrThrow({
        where: { id: playerId },
        select: { protectionUntil: true, points: true },
      }),
      tx.player.findUniqueOrThrow({
        where: { id: target.playerId },
        select: { protectionUntil: true, points: true },
      }),
    ]);
    if (isProtected(defender)) {
      throw new GameError("TARGET_PROTECTED", "Target is under beginner protection");
    }
    if (isProtected(attacker)) {
      throw new GameError("YOU_ARE_PROTECTED", "You cannot attack players while protected");
    }
  }

  await removeOwnUnits(originVillageId, units, tx);

  const travelMs = travelTimeMs(
    { x: origin.x, y: origin.y },
    { x: target.x, y: target.y },
    slowestSpeed(units),
    origin.worldSpeed * origin.rules.armyMovement,
  );

  return createCommand(tx, {
    kind,
    originVillageId,
    targetVillageId,
    ownerPlayerId: playerId,
    units,
    travelMs,
    ruleSnapshot: origin.rules,
  });
}

/**
 * Cancel within 60s of departure: units turn around and walk back the distance
 * they covered (elapsed time), as a RETURN command.
 */
export async function cancelCommand(commandId: string, playerId: string, tx: Tx) {
  const command = await tx.command.findUnique({
    where: { id: commandId },
    include: { units: true },
  });
  if (!command) throw new GameError("NOT_FOUND", "Command not found");
  if (command.ownerPlayerId !== playerId) throw new GameError("FORBIDDEN", "Not your command");
  if (command.status !== "MARCHING") throw new GameError("ALREADY_RESOLVED", "Command already resolved");
  if (command.kind === "RETURN") throw new GameError("BAD_KIND", "Returns cannot be cancelled");
  const elapsed = Date.now() - command.departedAt.getTime();
  if (elapsed < 0 || elapsed > CANCEL_WINDOW_MS || command.arrivesAt.getTime() <= Date.now()) {
    throw new GameError("TOO_LATE", "Commands can only be cancelled within 60s of departure");
  }

  // atomic claim: a concurrent worker arrival or double-cancel must lose
  const claimed = await tx.command.updateMany({
    where: { id: commandId, status: "MARCHING" },
    data: { status: "CANCELLED" },
  });
  if (claimed.count === 0) {
    throw new GameError("ALREADY_RESOLVED", "Command already resolved");
  }
  const units: UnitCounts = {};
  for (const u of command.units) units[u.unitType as UnitType] = u.count;
  const ret = await createCommand(tx, {
    kind: "RETURN",
    originVillageId: command.targetVillageId, // formally "from" the aborted destination
    targetVillageId: command.originVillageId,
    ownerPlayerId: playerId,
    units,
    travelMs: Math.max(1000, elapsed),
    ruleSnapshot: storedRules(command.ruleSnapshot) ?? DEFAULT_BOT_CONFIG.mechanics,
  });
  return { cancelledJobId: command.jobId, ret };
}

/**
 * Withdraw support you sent (Doc 02 §5): removes units from the host garrison
 * and creates a RETURN command home. Omitted units = withdraw everything.
 */
export async function recallSupport(
  tx: Tx,
  params: {
    playerId: string;
    hostVillageId: string;
    originVillageId: string;
    units?: UnitCounts;
  },
) {
  if (params.units !== undefined && !unitCountsSchema.safeParse(params.units).success) throw new GameError("BAD_UNITS", "Invalid recall units");
  for (const villageId of [...new Set([params.originVillageId, params.hostVillageId])].sort()) {
    await tx.$queryRaw`SELECT id FROM "Village" WHERE id = ${villageId} FOR UPDATE`;
  }
  const origin = await tx.village.findUnique({
    where: { id: params.originVillageId },
    select: { id: true, playerId: true, x: true, y: true, worldId: true },
  });
  if (!origin || origin.playerId !== params.playerId) {
    throw new GameError("FORBIDDEN", "Not your village");
  }
  // lock the host village so a concurrent battle/recall can't double-spend stacks
  const host = await settleResources(params.hostVillageId, tx);
  if (host.worldId !== origin.worldId) throw new GameError("BAD_TARGET", "Support must be in the same world");
  const stacks = await tx.villageUnit.findMany({
    where: { villageId: params.hostVillageId, supportFromVillageId: params.originVillageId,
      ownerPlayerId: params.playerId },
    orderBy: { id: "asc" },
  });
  if (stacks.length === 0) throw new GameError("NOT_FOUND", "No support from that village here");

  const remaining = params.units ? { ...params.units } : null;
  const groups = new Map<string, { rules: MechanicalRules; units: UnitCounts }>();
  for (const stack of stacks) {
    const requested = remaining?.[stack.unitType as UnitType];
    const take = remaining ? Math.min(stack.count, requested ?? 0) : stack.count;
    if (take <= 0) continue;
    if (remaining) remaining[stack.unitType as UnitType] = (requested ?? 0) - take;
    const rules = storedRules(stack.ruleSnapshot) ?? DEFAULT_BOT_CONFIG.mechanics;
    const key = JSON.stringify(rules);
    const group = groups.get(key) ?? { rules, units: {} };
    group.units[stack.unitType as UnitType] = (group.units[stack.unitType as UnitType] ?? 0) + take;
    groups.set(key, group);
    if (take === stack.count) await tx.villageUnit.delete({ where: { id: stack.id } });
    else await tx.villageUnit.update({ where: { id: stack.id }, data: { count: stack.count - take } });
  }
  if (groups.size === 0) {
    throw new GameError("NOTHING_TO_RECALL", "No matching units to recall");
  }

  const commands = [];
  for (const { rules, units } of groups.values()) commands.push(await createCommand(tx, {
    kind: "RETURN", originVillageId: params.hostVillageId, targetVillageId: params.originVillageId,
    ownerPlayerId: params.playerId, units,
    travelMs: travelTimeMs(host, origin, slowestSpeed(units), host.worldSpeed * rules.armyMovement), ruleSnapshot: rules,
  }));
  return { ...commands[0], commands };
}

/**
 * Send every foreign support stack in a village home (host expel — Doc 02 §5 —
 * and automatic expulsion on capture / kick / leave).
 */
export async function expelAllSupport(tx: Tx, villageId: string) {
  // lock the host village row; a no-op when the caller (battle worker) already
  // holds it in this transaction
  await settleResources(villageId, tx);
  const stacks = await tx.villageUnit.findMany({
    where: { villageId, supportFromVillageId: { not: null } },
    include: { supportFromVillage: { select: { id: true, playerId: true, x: true, y: true, worldId: true } } },
  });
  const village = await tx.village.findUniqueOrThrow({
    where: { id: villageId },
    select: { x: true, y: true, worldId: true },
  });
  const world = await tx.world.findUniqueOrThrow({
    where: { id: village.worldId },
    select: { speed: true },
  });

  // group stacks by origin village
  const byOrigin = new Map<string, { origin: NonNullable<(typeof stacks)[0]["supportFromVillage"]>; ownerPlayerId: string | null; rules: MechanicalRules | null; units: UnitCounts }>();
  for (const stack of stacks) {
    if (!stack.supportFromVillage) continue;
    const ownerPlayerId = stack.ownerPlayerId ?? stack.supportFromVillage.playerId;
    const rules = storedRules(stack.ruleSnapshot) ?? DEFAULT_BOT_CONFIG.mechanics;
    const key = `${stack.supportFromVillage.id}:${ownerPlayerId}:${JSON.stringify(rules)}`;
    const entry = byOrigin.get(key) ?? {
      origin: stack.supportFromVillage,
      ownerPlayerId,
      rules,
      units: {},
    };
    entry.units[stack.unitType as UnitType] =
      (entry.units[stack.unitType as UnitType] ?? 0) + stack.count;
    byOrigin.set(key, entry);
    await tx.villageUnit.delete({ where: { id: stack.id } });
  }

  const created = [];
  for (const { origin, units, ownerPlayerId, rules } of byOrigin.values()) {
    const ownerRules = rules ?? await rulesForPlayer(ownerPlayerId, tx);
    const travelMs = travelTimeMs(
      { x: village.x, y: village.y },
      { x: origin.x, y: origin.y },
      slowestSpeed(units),
      world.speed * ownerRules.armyMovement,
    );
    created.push(
      await createCommand(tx, {
        kind: "RETURN",
        originVillageId: villageId,
        targetVillageId: origin.id,
        ownerPlayerId,
        units,
        travelMs,
        ruleSnapshot: ownerRules,
      }),
    );
  }
  return created;
}
