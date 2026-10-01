import type { FastifyInstance } from "fastify";
import {
  allianceMessageSchema,
  createAllianceSchema,
  cursorQuerySchema,
  inviteSchema,
  memberRoleSchema,
  slowestSpeed,
  travelTimeMs,
  updateAllianceSchema,
} from "@warband/shared";
import { prisma, type Tx } from "../lib/prisma";
import { allianceTx } from "../services/allianceLock";
import { scheduleGameJob } from "../lib/queues";
import { emitToAlliance, emitToPlayer, refreshAllianceRoom } from "../lib/socket";
import { pushToPlayer } from "../lib/push";
import { addMs, now } from "../lib/time";
import { isClean, makeRateLimiter } from "../lib/moderation";
import { authenticate } from "../plugins/auth";
import { GameError, settleResources } from "../services/economy";
import { createCommand } from "../services/commands";
import { parse, sendError } from "./helpers";

export const MAX_MEMBERS = 40; // Doc 02 §3
export const REJOIN_COOLDOWN_HOURS = 24;
export const INVITE_EXPIRY_HOURS = 72;
export const CREATE_COOLDOWN_DAYS = 7; // Doc 02 §10

// basic in-memory chat rate limit: 5 msgs / 10s (Doc 02 §7)
const chatAllowed = makeRateLimiter(5, 10_000);

const loadMember = async (tx: Tx, playerId: string) =>
  tx.player.findUniqueOrThrow({
    where: { id: playerId },
    select: {
      id: true, name: true, allianceId: true, role: true, worldId: true,
      allianceJoinCooldownUntil: true, lastAllianceCreatedAt: true,
    },
  });

const requireOfficer = (player: { allianceId: string | null; role: string }, allianceId: string) => {
  if (player.allianceId !== allianceId || (player.role !== "LEADER" && player.role !== "OFFICER")) {
    throw new GameError("FORBIDDEN", "Officer or leader role required");
  }
};

async function joinAlliance(tx: Tx, playerId: string, allianceId: string) {
  // lock the alliance row: two officers accepting two applications at 39/40
  // would both count 39 and overshoot the cap
  await tx.$queryRaw`SELECT id FROM "Alliance" WHERE id = ${allianceId} FOR UPDATE`;
  const count = await tx.player.count({ where: { allianceId } });
  if (count >= MAX_MEMBERS) throw new GameError("ALLIANCE_FULL", `Alliances cap at ${MAX_MEMBERS} members`);
  await tx.player.update({
    where: { id: playerId },
    data: { allianceId, role: "MEMBER" },
  });
  await tx.allianceInvite.deleteMany({ where: { playerId } });
}

/**
 * Doc 02 §10: a leaving/kicked member's support troops sitting in alliance
 * villages are auto-expelled home.
 */
async function expelMemberSupport(tx: Tx, playerId: string, allianceId: string) {
  const stacks = await tx.villageUnit.findMany({
    where: {
      supportFromVillage: { playerId },
      village: { player: { allianceId } },
    },
    select: { villageId: true },
    distinct: ["villageId"],
  });
  // canonical lock order: this tx locks several villages one by one — sorted
  // ids keep two concurrent kicks/leaves (or a racing trade) from deadlocking
  stacks.sort((a, b) => a.villageId.localeCompare(b.villageId));
  const jobs: Array<{ entityId: string; delayMs: number }> = [];
  for (const { villageId } of stacks) {
    // row-lock the host village before mutating its garrison stacks
    await settleResources(villageId, tx);
    // expel only this player's stacks: temporarily narrow via targeted expel
    const mine = await tx.villageUnit.findMany({
      where: { villageId, supportFromVillage: { playerId } },
      include: { supportFromVillage: { select: { id: true, playerId: true, x: true, y: true, worldId: true } } },
    });
    if (mine.length === 0) continue;
    // reuse expelAllSupport shape: build RETURN per origin village
    const grouped = new Map<string, typeof mine>();
    for (const s of mine) {
      const key = s.supportFromVillage!.id;
      grouped.set(key, [...(grouped.get(key) ?? []), s]);
    }
    for (const [, stacksForOrigin] of grouped) {
      const origin = stacksForOrigin[0].supportFromVillage!;
      const host = await tx.village.findUniqueOrThrow({
        where: { id: villageId },
        select: { x: true, y: true, worldId: true },
      });
      const world = await tx.world.findUniqueOrThrow({ where: { id: host.worldId }, select: { speed: true } });
      const units: Record<string, number> = {};
      for (const s of stacksForOrigin) {
        units[s.unitType] = (units[s.unitType] ?? 0) + s.count;
        await tx.villageUnit.delete({ where: { id: s.id } });
      }
      const ret = await createCommand(tx, {
        kind: "RETURN",
        originVillageId: villageId,
        targetVillageId: origin.id,
        ownerPlayerId: origin.playerId,
        units,
        travelMs: travelTimeMs(
          { x: host.x, y: host.y },
          { x: origin.x, y: origin.y },
          slowestSpeed(units),
          world.speed,
        ),
      });
      jobs.push({ entityId: ret.command.id, delayMs: ret.delayMs });
    }
  }
  return jobs;
}

export function allianceRoutes(app: FastifyInstance) {
  app.addHook("preHandler", authenticate);

  // Directory (for the empty-state screen)
  app.get("/alliances", async (req, reply) => {
    try {
      const me = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { worldId: true },
      });
      // DB-side aggregate — the previous version loaded every member row of
      // every alliance in the world into JS per request
      const alliances = await prisma.$queryRaw<
        { id: string; tag: string; name: string; members: number; points: number }[]
      >`
        SELECT a."id", a."tag", a."name",
               COUNT(p."id")::int AS members,
               COALESCE(SUM(p."points"), 0)::int AS points
        FROM "Alliance" a
        LEFT JOIN "Player" p ON p."allianceId" = a."id"
        WHERE a."worldId" = ${me.worldId}
        GROUP BY a."id"
        ORDER BY points DESC, a."tag" ASC
        LIMIT 200`;
      return reply.send({ alliances });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post("/alliances", async (req, reply) => {
    try {
      const body = parse(createAllianceSchema, req.body);
      if (!isClean(body.tag) || !isClean(body.name)) {
        throw new GameError("PROFANITY", "Choose a different tag or name");
      }
      const alliance = await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        if (me.allianceId) throw new GameError("ALREADY_IN_ALLIANCE", "Leave your alliance first");
        if (me.allianceJoinCooldownUntil && me.allianceJoinCooldownUntil > now()) {
          throw new GameError("COOLDOWN", "You recently left an alliance — wait 24h");
        }
        if (
          me.lastAllianceCreatedAt &&
          now().getTime() - me.lastAllianceCreatedAt.getTime() < CREATE_COOLDOWN_DAYS * 86_400_000
        ) {
          throw new GameError("COOLDOWN", "You can only create one alliance per week");
        }
        const tagTaken = await tx.alliance.findFirst({
          where: { worldId: me.worldId, tag: { equals: body.tag, mode: "insensitive" } },
        });
        if (tagTaken) throw new GameError("TAG_TAKEN", "Tag already in use");
        const alliance = await tx.alliance.create({
          data: { worldId: me.worldId, tag: body.tag, name: body.name },
        });
        await tx.player.update({
          where: { id: me.id },
          data: { allianceId: alliance.id, role: "LEADER", lastAllianceCreatedAt: now() },
        });
        return alliance;
      });
      refreshAllianceRoom(req.playerId, null, alliance.id);
      return reply.code(201).send({ alliance });
    } catch (err) {
      // the ci unique index is the authoritative tag check — the in-tx
      // insensitive pre-check can race a concurrent create
      const e = err as { code?: string; meta?: { target?: unknown } };
      if (e.code === "P2002") {
        const target = Array.isArray(e.meta?.target) ? e.meta.target.join(",") : String(e.meta?.target ?? "");
        if (target.includes("tag")) {
          return sendError(reply, new GameError("TAG_TAKEN", "Tag already in use"));
        }
      }
      return sendError(reply, err);
    }
  });

  app.get<{ Params: { id: string } }>("/alliances/:id", async (req, reply) => {
    try {
      const alliance = await prisma.alliance.findUnique({
        where: { id: req.params.id },
        include: {
          members: {
            select: {
              id: true, name: true, points: true, role: true,
              _count: { select: { villages: true } },
            },
            orderBy: { points: "desc" },
          },
        },
      });
      if (!alliance) throw new GameError("NOT_FOUND", "Alliance not found");
      return reply.send({
        id: alliance.id,
        tag: alliance.tag,
        name: alliance.name,
        description: alliance.description,
        members: alliance.members.map((m) => ({
          id: m.id, name: m.name, points: m.points, role: m.role, villages: m._count.villages,
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.patch<{ Params: { id: string } }>("/alliances/:id", async (req, reply) => {
    try {
      const body = parse(updateAllianceSchema, req.body);
      if (body.name && !isClean(body.name)) throw new GameError("PROFANITY", "Choose a different name");
      await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        requireOfficer(me, req.params.id);
        await tx.alliance.update({ where: { id: req.params.id }, data: body });
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Invites & applications (Doc 02 §4)
  app.post<{ Params: { id: string } }>("/alliances/:id/invites", async (req, reply) => {
    try {
      const body = parse(inviteSchema, req.body);
      const invited = await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        requireOfficer(me, req.params.id);
        const target = await tx.player.findFirst({
          where: { worldId: me.worldId, name: body.playerName },
        });
        if (!target) throw new GameError("NOT_FOUND", "Player not found");
        if (target.allianceId) throw new GameError("ALREADY_IN_ALLIANCE", "Player is already in an alliance");
        await tx.allianceInvite.upsert({
          where: { allianceId_playerId: { allianceId: req.params.id, playerId: target.id } },
          create: {
            allianceId: req.params.id,
            playerId: target.id,
            kind: "INVITE",
            expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3_600_000),
          },
          update: { kind: "INVITE", expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3_600_000) },
        });
        return target;
      });
      emitToPlayer(invited.id, "alliance:invited", { allianceId: req.params.id });
      return reply.code(201).send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/alliances/:id/applications", async (req, reply) => {
    try {
      await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        if (me.allianceId) throw new GameError("ALREADY_IN_ALLIANCE", "Leave your alliance first");
        if (me.allianceJoinCooldownUntil && me.allianceJoinCooldownUntil > now()) {
          throw new GameError("COOLDOWN", "You recently left an alliance — wait 24h");
        }
        const alliance = await tx.alliance.findUnique({ where: { id: req.params.id } });
        if (!alliance || alliance.worldId !== me.worldId) throw new GameError("NOT_FOUND", "Alliance not found");
        await tx.allianceInvite.upsert({
          where: { allianceId_playerId: { allianceId: req.params.id, playerId: me.id } },
          create: {
            allianceId: req.params.id,
            playerId: me.id,
            kind: "APPLICATION",
            expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3_600_000),
          },
          update: { kind: "APPLICATION", expiresAt: addMs(now(), INVITE_EXPIRY_HOURS * 3_600_000) },
        });
      });
      emitToAlliance(req.params.id, "alliance:application", {});
      return reply.code(201).send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Invites addressed to me
  app.get("/invites", async (req, reply) => {
    try {
      const invites = await prisma.allianceInvite.findMany({
        where: { playerId: req.playerId, kind: "INVITE", expiresAt: { gt: now() } },
        include: { alliance: { select: { id: true, tag: true, name: true } } },
      });
      return reply.send({ invites });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Pending applications for my alliance (officers)
  app.get<{ Params: { id: string } }>("/alliances/:id/applications", async (req, reply) => {
    try {
      const me = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { allianceId: true, role: true },
      });
      requireOfficer(me, req.params.id);
      const applications = await prisma.allianceInvite.findMany({
        where: { allianceId: req.params.id, kind: "APPLICATION", expiresAt: { gt: now() } },
        include: { player: { select: { id: true, name: true, points: true } } },
      });
      return reply.send({ applications });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Accept/decline — works for both invite (player accepts) and application (officer accepts)
  app.post<{ Params: { id: string } }>("/invites/:id/accept", async (req, reply) => {
    try {
      const joined = await allianceTx(req.worldId, async (tx) => {
        const invite = await tx.allianceInvite.findUnique({
          where: { id: req.params.id },
          include: { player: true },
        });
        if (!invite || invite.expiresAt < now()) throw new GameError("NOT_FOUND", "Invite expired");
        const me = await loadMember(tx, req.playerId);
        if (invite.kind === "INVITE") {
          if (invite.playerId !== me.id) throw new GameError("FORBIDDEN", "Not your invite");
          if (me.allianceId) throw new GameError("ALREADY_IN_ALLIANCE", "Leave your alliance first");
          if (me.allianceJoinCooldownUntil && me.allianceJoinCooldownUntil > now()) {
            throw new GameError("COOLDOWN", "You recently left an alliance — wait 24h");
          }
          await joinAlliance(tx, me.id, invite.allianceId);
          return { playerId: me.id, allianceId: invite.allianceId, name: me.name };
        }
        // APPLICATION: acceptor must be officer of the alliance
        requireOfficer(me, invite.allianceId);
        if (invite.player.allianceId) {
          await tx.allianceInvite.delete({ where: { id: invite.id } });
          throw new GameError("ALREADY_IN_ALLIANCE", "Player joined another alliance");
        }
        await joinAlliance(tx, invite.playerId, invite.allianceId);
        return { playerId: invite.playerId, allianceId: invite.allianceId, name: invite.player.name };
      });
      refreshAllianceRoom(joined.playerId, null, joined.allianceId);
      emitToAlliance(joined.allianceId, "alliance:member-joined", { playerId: joined.playerId, name: joined.name });
      emitToPlayer(joined.playerId, "alliance:joined", { allianceId: joined.allianceId });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/invites/:id/decline", async (req, reply) => {
    try {
      await allianceTx(req.worldId, async (tx) => {
        const invite = await tx.allianceInvite.findUnique({ where: { id: req.params.id } });
        if (!invite) return;
        const me = await loadMember(tx, req.playerId);
        const isTarget = invite.playerId === me.id;
        const isOfficer =
          me.allianceId === invite.allianceId && (me.role === "LEADER" || me.role === "OFFICER");
        if (!isTarget && !isOfficer) throw new GameError("FORBIDDEN", "Not yours to decline");
        await tx.allianceInvite.delete({ where: { id: invite.id } });
      });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Kick (Doc 02 §3: leader kicks anyone, officer kicks members only)
  app.delete<{ Params: { id: string; playerId: string } }>(
    "/alliances/:id/members/:playerId",
    async (req, reply) => {
      try {
        const jobs = await allianceTx(req.worldId, async (tx) => {
          const kicker = await loadMember(tx, req.playerId);
          const target = await tx.player.findUnique({ where: { id: req.params.playerId } });
          if (!target || target.allianceId !== req.params.id) {
            throw new GameError("NOT_FOUND", "Player is not in this alliance");
          }
          requireOfficer(kicker, req.params.id);
          if (kicker.role === "OFFICER" && target.role !== "MEMBER") {
            throw new GameError("FORBIDDEN", "Officers can only kick members");
          }
          if (target.id === kicker.id) throw new GameError("BAD_TARGET", "Use leave instead");
          if (target.role === "LEADER") throw new GameError("FORBIDDEN", "The leader cannot be kicked");
          await tx.player.update({
            where: { id: target.id },
            data: {
              allianceId: null,
              role: "MEMBER",
              allianceJoinCooldownUntil: addMs(now(), REJOIN_COOLDOWN_HOURS * 3_600_000),
            },
          });
          return expelMemberSupport(tx, target.id, req.params.id);
        });
        // Post-commit: the kick already committed — reconcile recovers lost jobs
        for (const j of jobs) {
          await scheduleGameJob("command.return", j.entityId, j.delayMs).catch((err) =>
            req.log.error({ err }, "expel scheduling failed; reconcile will recover"),
          );
        }
        // Tell the TARGET first, while their sockets are still in their player
        // room — refreshAllianceRoom removes them from the alliance room, so
        // the member-left broadcast below never reaches them. Without this the
        // kicked player's app kept rendering a frozen alliance UI (its polls
        // 403 silently) until an unrelated /me refetch.
        emitToPlayer(req.params.playerId, "alliance:kicked", { allianceId: req.params.id });
        void pushToPlayer(
          req.params.playerId,
          "Removed from alliance",
          "You have been removed from your alliance.",
          { screen: "alliance" },
        );
        refreshAllianceRoom(req.params.playerId, req.params.id, null);
        emitToAlliance(req.params.id, "alliance:member-left", { playerId: req.params.playerId });
        return reply.send({ ok: true });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // Promote / demote / transfer leadership (Doc 02 §3: leader only)
  app.patch<{ Params: { id: string; playerId: string } }>(
    "/alliances/:id/members/:playerId",
    async (req, reply) => {
      try {
        const body = parse(memberRoleSchema, req.body);
        await allianceTx(req.worldId, async (tx) => {
          const me = await loadMember(tx, req.playerId);
          if (me.allianceId !== req.params.id || me.role !== "LEADER") {
            throw new GameError("FORBIDDEN", "Leader only");
          }
          const target = await tx.player.findUnique({ where: { id: req.params.playerId } });
          if (!target || target.allianceId !== req.params.id) {
            throw new GameError("NOT_FOUND", "Player is not in this alliance");
          }
          if (body.role === "LEADER") {
            // transfer leadership
            await tx.player.update({ where: { id: me.id }, data: { role: "MEMBER" } });
            await tx.player.update({ where: { id: target.id }, data: { role: "LEADER" } });
          } else {
            if (target.id === me.id) throw new GameError("BAD_TARGET", "Transfer leadership instead");
            await tx.player.update({ where: { id: target.id }, data: { role: body.role } });
          }
        });
        // without fanout the promoted/demoted player's open app kept its old
        // role-gated UI (and after a transfer the old leader kept leader
        // controls) until an unrelated refetch
        emitToAlliance(req.params.id, "alliance:role-changed", {
          playerId: req.params.playerId,
          role: body.role,
        });
        return reply.send({ ok: true });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  app.post<{ Params: { id: string } }>("/alliances/:id/leave", async (req, reply) => {
    try {
      const jobs = await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        if (me.allianceId !== req.params.id) throw new GameError("NOT_FOUND", "Not in this alliance");
        const memberCount = await tx.player.count({ where: { allianceId: req.params.id } });
        if (me.role === "LEADER" && memberCount > 1) {
          throw new GameError("TRANSFER_FIRST", "Transfer leadership before leaving");
        }
        await tx.player.update({
          where: { id: me.id },
          data: {
            allianceId: null,
            role: "MEMBER",
            allianceJoinCooldownUntil: addMs(now(), REJOIN_COOLDOWN_HOURS * 3_600_000),
          },
        });
        const jobs = await expelMemberSupport(tx, me.id, req.params.id);
        if (memberCount === 1) {
          // last member leaves → disband (Doc 02 §4)
          await tx.allianceInvite.deleteMany({ where: { allianceId: req.params.id } });
          await tx.allianceMessage.deleteMany({ where: { allianceId: req.params.id } });
          await tx.alliance.delete({ where: { id: req.params.id } });
        }
        return jobs;
      });
      // Post-commit: the leave already committed — reconcile recovers lost jobs
      for (const j of jobs) {
        await scheduleGameJob("command.return", j.entityId, j.delayMs).catch((err) =>
          req.log.error({ err }, "expel scheduling failed; reconcile will recover"),
        );
      }
      refreshAllianceRoom(req.playerId, req.params.id, null);
      emitToAlliance(req.params.id, "alliance:member-left", { playerId: req.playerId });
      return reply.send({ ok: true });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // Chat (Doc 02 §7)
  app.get<{ Params: { id: string } }>("/alliances/:id/messages", async (req, reply) => {
    try {
      const query = parse(cursorQuerySchema, req.query);
      const member = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { allianceId: true },
      });
      if (member.allianceId !== req.params.id) throw new GameError("FORBIDDEN", "Members only");
      const messages = await prisma.allianceMessage.findMany({
        where: { allianceId: req.params.id, deletedAt: null },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.limit + 1,
        ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
        include: { player: { select: { id: true, name: true } } },
      });
      const hasMore = messages.length > query.limit;
      const page = hasMore ? messages.slice(0, query.limit) : messages;
      return reply.send({ messages: page, nextCursor: hasMore ? page[page.length - 1].id : null });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Params: { id: string } }>("/alliances/:id/messages", async (req, reply) => {
    try {
      const body = parse(allianceMessageSchema, req.body);
      if (!chatAllowed(req.playerId)) {
        return reply.code(429).send({ code: "RATE_LIMITED", message: "Slow down (5 messages / 10s)" });
      }
      // same profanity bar as world chat (was world-chat-only before)
      if (!isClean(body.body)) {
        return reply.code(400).send({ code: "PROFANITY", message: "Keep it civil" });
      }
      const { message, mentioned } = await allianceTx(req.worldId, async (tx) => {
        const me = await loadMember(tx, req.playerId);
        if (me.allianceId !== req.params.id) throw new GameError("FORBIDDEN", "Members only");
        const message = await tx.allianceMessage.create({
          data: { allianceId: req.params.id, playerId: me.id, body: body.body },
          include: { player: { select: { id: true, name: true } } },
        });
        // @mention push (Doc 02 §7: push on mention only)
        const mentions = [...body.body.matchAll(/@([a-zA-Z0-9_]+)/g)].map((m) => m[1]);
        const mentioned = mentions.length
          ? await tx.player.findMany({
              where: { allianceId: req.params.id, name: { in: mentions } },
              select: { id: true },
            })
          : [];
        return { message, mentioned };
      });
      emitToAlliance(req.params.id, "alliance:message", message);
      for (const m of mentioned) {
        if (m.id !== req.playerId) {
          void pushToPlayer(m.id, "Alliance mention", `${message.player.name}: ${message.body.slice(0, 100)}`, { screen: "alliance" });
        }
      }
      return reply.code(201).send({ message });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.delete<{ Params: { id: string; messageId: string } }>(
    "/alliances/:id/messages/:messageId",
    async (req, reply) => {
      try {
        await allianceTx(req.worldId, async (tx) => {
          const me = await loadMember(tx, req.playerId);
          requireOfficer(me, req.params.id);
          await tx.allianceMessage.updateMany({
            where: { id: req.params.messageId, allianceId: req.params.id },
            data: { deletedAt: now() },
          });
        });
        return reply.send({ ok: true });
      } catch (err) {
        return sendError(reply, err);
      }
    },
  );

  // War room (Doc 02 §6): incoming attacks on members who share them
  app.get<{ Params: { id: string } }>("/alliances/:id/war-room", async (req, reply) => {
    try {
      const me = await prisma.player.findUniqueOrThrow({
        where: { id: req.playerId },
        select: { allianceId: true },
      });
      if (me.allianceId !== req.params.id) throw new GameError("FORBIDDEN", "Members only");
      const incoming = await prisma.command.findMany({
        where: {
          kind: "ATTACK",
          status: "MARCHING",
          targetVillage: { player: { allianceId: req.params.id, shareIncomingAttacks: true } },
        },
        orderBy: { arrivesAt: "asc" },
        take: 100, // soonest 100 — the war room is a triage view, not an archive
        select: {
          id: true,
          arrivesAt: true,
          targetVillage: {
            select: { id: true, name: true, x: true, y: true, player: { select: { name: true } } },
          },
          originVillage: { select: { player: { select: { name: true } } } },
        },
      });
      return reply.send({
        incoming: incoming.map((c) => ({
          commandId: c.id,
          arrivesAt: c.arrivesAt,
          target: {
            id: c.targetVillage.id,
            name: c.targetVillage.name,
            x: c.targetVillage.x,
            y: c.targetVillage.y,
            owner: c.targetVillage.player?.name,
          },
          attackerName: c.originVillage.player?.name ?? "Barbarians",
          // composition is never shared (Doc 02 §6)
        })),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
