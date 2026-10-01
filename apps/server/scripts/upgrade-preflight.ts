import { prisma } from "../src/lib/prisma";

async function main() {
  const alliances = await prisma.$queryRaw<Array<{ id: string; tag: string; members: number; leaders: number }>>`
    SELECT a.id, a.tag, COUNT(p.id)::int AS members, COUNT(p.id) FILTER (WHERE p.role = 'LEADER')::int AS leaders
    FROM "Alliance" a LEFT JOIN "Player" p ON p."allianceId" = a.id
    GROUP BY a.id HAVING COUNT(p.id) = 0 OR COUNT(p.id) FILTER (WHERE p.role = 'LEADER') <> 1`;
  console.log(JSON.stringify({ ok: alliances.length === 0, alliancesRequiringReview: alliances }, null, 2));
  if (alliances.length) {
    console.error("Resolve these legacy alliance memberships before deployment. No records were changed.");
    process.exitCode = 1;
  }
}
main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => prisma.$disconnect());
