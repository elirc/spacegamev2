import { createAllianceSchema } from "@warband/shared";
import type { Tx } from "../lib/prisma";
import { isClean } from "../lib/moderation";
import { addMs, now } from "../lib/time";
import { GameError } from "./economy";

export const MAX_MEMBERS = 40;
export const REJOIN_COOLDOWN_HOURS = 24;
export const INVITE_EXPIRY_HOURS = 72;
export const CREATE_COOLDOWN_DAYS = 7;

function canJoin(player: { allianceId: string | null; allianceJoinCooldownUntil: Date | null }) {
  if (player.allianceId) throw new GameError("ALREADY_IN_ALLIANCE", "Leave your alliance first");
  if (player.allianceJoinCooldownUntil && player.allianceJoinCooldownUntil > now()) {
    throw new GameError("COOLDOWN", "You recently left an alliance — wait 24h");
  }
}
export async function createPlayerAlliance(tx: Tx, playerId: string, input: { tag: string; name: string }) {
  const body = createAllianceSchema.parse(input);
  if (!isClean(body.tag) || !isClean(body.name)) throw new GameError("PROFANITY", "Choose a different tag or name");
  await tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${playerId} FOR UPDATE`;
  const me = await tx.player.findUniqueOrThrow({ where: { id: playerId } });
  canJoin(me);
  if (me.lastAllianceCreatedAt && now().getTime() - me.lastAllianceCreatedAt.getTime() < CREATE_COOLDOWN_DAYS * 86400000) {
    throw new GameError("COOLDOWN", "You can only create one alliance per week");
  }
  if (await tx.alliance.findFirst({ where: { worldId: me.worldId, tag: { equals: body.tag, mode: "insensitive" } } })) {
    throw new GameError("TAG_TAKEN", "Tag already in use");
  }
  const alliance = await tx.alliance.create({ data: { worldId: me.worldId, ...body } });
  await tx.player.update({ where: { id: playerId }, data: { allianceId: alliance.id, role: "LEADER", lastAllianceCreatedAt: now() } });
  await tx.allianceInvite.deleteMany({ where: { playerId } });
  return alliance;
}

export async function applyToAlliance(tx: Tx, playerId: string, allianceId: string) {
  const me = await tx.player.findUniqueOrThrow({ where: { id: playerId } });
  canJoin(me);
  const alliance = await tx.alliance.findUnique({ where: { id: allianceId } });
  if (!alliance || alliance.worldId !== me.worldId) throw new GameError("NOT_FOUND", "Alliance not found");
  return tx.allianceInvite.upsert({
    where: { allianceId_playerId: { allianceId, playerId } },
    create: { allianceId, playerId, kind: "APPLICATION", expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3600000) },
    update: { kind: "APPLICATION", expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3600000) },
  });
}

export async function acceptAllianceInvitation(tx: Tx, actorPlayerId: string, inviteId: string) {
  const invite = await tx.allianceInvite.findUnique({ where: { id: inviteId } });
  if (!invite || invite.expiresAt <= now()) throw new GameError("NOT_FOUND", "Invite expired");
  // Membership cap and player membership changes serialize under these rows.
  await tx.$queryRaw`SELECT id FROM "Alliance" WHERE id = ${invite.allianceId} FOR UPDATE`;
  for (const id of [...new Set([actorPlayerId, invite.playerId])].sort()) {
    await tx.$queryRaw`SELECT id FROM "Player" WHERE id = ${id} FOR UPDATE`;
  }
  const [actor, target, alliance, freshInvite] = await Promise.all([
    tx.player.findUniqueOrThrow({ where: { id: actorPlayerId } }),
    tx.player.findUniqueOrThrow({ where: { id: invite.playerId } }),
    tx.alliance.findUniqueOrThrow({ where: { id: invite.allianceId } }),
    tx.allianceInvite.findUnique({ where: { id: inviteId } }),
  ]);
  if (!freshInvite || freshInvite.expiresAt <= now()) throw new GameError("NOT_FOUND", "Invite expired");
  if (actor.worldId !== alliance.worldId || target.worldId !== alliance.worldId) throw new GameError("FORBIDDEN", "Wrong world");
  if (freshInvite.kind === "INVITE") {
    if (actor.id !== target.id) throw new GameError("FORBIDDEN", "Not your invite");
  } else if (actor.allianceId !== alliance.id || !["LEADER", "OFFICER"].includes(actor.role)) {
    throw new GameError("FORBIDDEN", "Officer or leader role required");
  }
  canJoin(target);
  if (await tx.player.count({ where: { allianceId: alliance.id } }) >= MAX_MEMBERS) throw new GameError("ALLIANCE_FULL", "Alliances cap at 40 members");
  await tx.player.update({ where: { id: target.id }, data: { allianceId: alliance.id, role: "MEMBER" } });
  await tx.allianceInvite.deleteMany({ where: { playerId: target.id } });
  return { playerId: target.id, allianceId: alliance.id, name: target.name };
}
