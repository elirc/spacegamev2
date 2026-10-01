// Review-only fixtures. Refuses to use the normal application database.
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildApp } from "../../apps/server/src/app";
import { prisma } from "../../apps/server/src/lib/prisma";
import { gameQueue } from "../../apps/server/src/lib/queues";
import { redisConnection, rateLimitRedis } from "../../apps/server/src/lib/redis";
import { signAccessToken, signRefreshToken } from "../../apps/server/src/lib/tokens";
import { eventStandings, handleEventEnd } from "../../apps/server/src/services/events";

async function main() {
  const db = new URL(process.env.DATABASE_URL ?? "");
  if (db.hostname !== "127.0.0.1" || db.port !== "55432" || db.pathname !== "/warband_review") {
    throw new Error("Review probes require the isolated review database");
  }
  const app = await buildApp({ logger: false });
  const findings: Record<string, unknown> = {};
  const stamp = Date.now().toString(36);
  const world = await prisma.world.create({ data: { name: `Review ${stamp}`, speed: 1, size: 100 } });
  async function fixture(name: string, x: number) {
    const user = await prisma.user.create({ data: { email: `${name}-${stamp}@review.invalid`, passwordHash: "review-fixture-no-login", lastWorldId: world.id } });
    const player = await prisma.player.create({ data: { userId: user.id, worldId: world.id, name: `${name}${stamp}`, points: 26, protectionUntil: new Date(0) } });
    const village = await prisma.village.create({ data: { worldId: world.id, playerId: player.id, name, x, y: 10, wood: 10000, clay: 10000, iron: 10000, buildings: { create: [{ type: "HQ", level: 1 }, { type: "WAREHOUSE", level: 25 }, { type: "MARKET", level: 25 }, { type: "FARM", level: 25 }] } } });
    return { user, player, village, headers: { authorization: `Bearer ${signAccessToken(user.id, "PLAYER")}` } };
  }
  try {
    const a = await fixture("Alpha", 10);
    const b = await fixture("Beta", 11);
    const c = await fixture("Gamma", 12);
    findings.unauthenticatedMe = (await app.inject({ method: "GET", url: "/me" })).statusCode;
    findings.foreignVillage = (await app.inject({ method: "GET", url: `/villages/${b.village.id}`, headers: a.headers })).statusCode;
    findings.nonAdmin = (await app.inject({ method: "POST", url: "/admin/ban", headers: a.headers, payload: { playerId: b.player.id, reason: "Review" } })).statusCode;

    const event = await prisma.event.create({ data: { worldId: world.id, type: "POINTS_SPRINT", title: "Review sprint", startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() - 1000), status: "ACTIVE", prizeWood: 0, prizeClay: 0, prizeIron: 0 } });
    await prisma.eventScore.create({ data: { eventId: event.id, playerId: a.player.id, baseline: 26 } });
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 126 } });
    await handleEventEnd(event.id);
    const before = await eventStandings(event.id);
    await prisma.player.update({ where: { id: a.player.id }, data: { points: 226 } });
    findings.finishedSprint = { status: (await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).status, before, after: await eventStandings(event.id) };

    const creations = await Promise.all(["ONE", "TWO"].map((tag) => app.inject({ method: "POST", url: "/alliances", headers: a.headers, payload: { tag, name: `Review ${tag}` } })));
    findings.concurrentAllianceCreate = { responses: creations.map((r) => ({ status: r.statusCode, body: r.json() })), alliances: await prisma.alliance.findMany({ where: { worldId: world.id }, select: { id: true, tag: true, _count: { select: { members: true } } } }) };
    const member = await prisma.player.findUniqueOrThrow({ where: { id: a.player.id } });
    if (member.allianceId) {
      await prisma.player.updateMany({ where: { id: { in: [b.player.id, c.player.id] } }, data: { allianceId: member.allianceId, role: "MEMBER" } });
      const transfers = await Promise.all([b, c].map((p) => app.inject({ method: "PATCH", url: `/alliances/${member.allianceId}/members/${p.player.id}`, headers: a.headers, payload: { role: "LEADER" } })));
      findings.concurrentLeadership = { statuses: transfers.map((r) => r.statusCode), leaders: await prisma.player.count({ where: { allianceId: member.allianceId, role: "LEADER" } }) };
    }

    // Invalid Expo token is deliberate: inspect ownership without sending a push.
    const token = "review-invalid-device-token";
    await prisma.user.updateMany({ where: { id: { in: [a.user.id, b.user.id] } }, data: { expoPushToken: token } });
    const refresh = await prisma.refreshToken.create({ data: { userId: a.user.id, expiresAt: new Date(Date.now() + 60000) } });
    const logout = await app.inject({ method: "POST", url: "/auth/logout", payload: { refreshToken: signRefreshToken(a.user.id, refresh.id) } });
    findings.pushAfterLogout = { status: logout.statusCode, tokenRetained: (await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).expoPushToken === token, usersWithSameToken: await prisma.user.count({ where: { expoPushToken: token } }) };
    console.log(JSON.stringify(findings, null, 2));
    writeFileSync(resolve(__dirname, "server-probe-results.json"), JSON.stringify(findings, null, 2) + "\n");
  } finally {
    await app.close();
    await gameQueue.close();
    redisConnection.disconnect();
    rateLimitRedis.disconnect();
    await prisma.$disconnect();
  }
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
