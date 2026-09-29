import { BUILDING_TYPES, UNIT_TYPES, type BuildingType, type UnitCounts } from "@warband/shared";
import type { Prisma } from "@prisma/client";
import type { Tx } from "../lib/prisma";
import type { PublicVillage, TargetIntel, VisibleIncoming } from "../bots/observation-types";

/** Public map projection: never add buildings, resources, loyalty, or troops here. */
export const publicVillageSelect = {
  id: true, name: true, x: true, y: true, points: true, playerId: true,
  player: { select: { name: true, allianceId: true, user: { select: { accountKind: true } } } },
} satisfies Prisma.VillageSelect;

export function publicVillage(row: Prisma.VillageGetPayload<{ select: typeof publicVillageSelect }>): PublicVillage {
  return { id: row.id, name: row.name, x: row.x, y: row.y, points: row.points,
    playerId: row.playerId, ownerName: row.player?.name ?? null, allianceId: row.player?.allianceId ?? null,
    isBot: row.player?.user.accountKind === "COMPUTER" };
}

const summarySelect = { id: true, name: true, x: true, y: true } as const;
export const ownIncomingSelect = {
  id: true, kind: true, arrivesAt: true, targetVillageId: true,
  targetVillage: { select: summarySelect },
  originVillage: { select: { ...summarySelect, player: { select: { name: true } } } },
} satisfies Prisma.CommandSelect;
export const alliedIncomingSelect = {
  id: true, arrivesAt: true, targetVillageId: true,
  targetVillage: { select: summarySelect },
  originVillage: { select: { player: { select: { name: true } } } },
} satisfies Prisma.CommandSelect;

/** Deliberately no CommandUnit relation in either incoming projection. */
export async function visibleIncoming(db: Tx, playerId: string, worldId: string, allianceId: string | null) {
  const [own, allied] = await Promise.all([
    db.command.findMany({
      where: { status: "MARCHING", kind: { in: ["ATTACK", "SUPPORT"] }, targetVillage: { playerId, worldId } },
      select: ownIncomingSelect, orderBy: [{ arrivesAt: "asc" }, { id: "asc" }], take: 200,
    }),
    allianceId ? db.command.findMany({
      where: { status: "MARCHING", kind: "ATTACK", targetVillage: {
        worldId, player: { allianceId, shareIncomingAttacks: true },
      } },
      select: alliedIncomingSelect, orderBy: [{ arrivesAt: "asc" }, { id: "asc" }], take: 200,
    }) : [],
  ]);
  return {
    incoming: own.map((c): VisibleIncoming => ({ id: c.id, kind: c.kind, arrivesAt: c.arrivesAt,
      targetVillageId: c.targetVillageId, target: c.targetVillage,
      origin: { id: c.originVillage.id, name: c.originVillage.name, x: c.originVillage.x, y: c.originVillage.y },
      attackerName: c.originVillage.player?.name ?? "Barbarians" })),
    alliedIncoming: allied.map((c): VisibleIncoming => ({ id: c.id, kind: "ATTACK", arrivesAt: c.arrivesAt,
      targetVillageId: c.targetVillageId, target: c.targetVillage,
      attackerName: c.originVillage.player?.name ?? "Barbarians" })),
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const nonnegative = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
function counts(value: unknown): UnitCounts | undefined {
  const data = object(value);
  if (!data) return undefined;
  const result: UnitCounts = {};
  for (const type of UNIT_TYPES) if (nonnegative(data[type])) result[type] = Math.floor(data[type] as number);
  return result;
}

/** Snapshots are evidence at report time, never a claim about current hidden state. */
export function reportIntel(report: { id: string; type: string; createdAt: Date; payload: unknown }, at: Date): TargetIntel | null {
  const data = object(report.payload);
  const target = object(data?.target);
  if (!data || typeof target?.id !== "string") return null;
  if (!(report.type === "SCOUT" && data.kind === "scout") &&
      !(report.type === "BATTLE" && data.kind === "battle" && data.perspective === "attacker")) return null;
  const timestamp = typeof data.at === "string" ? new Date(data.at) : report.createdAt;
  const observedAt = Number.isFinite(timestamp.getTime()) ? timestamp : report.createdAt;
  if (observedAt.getTime() > at.getTime()) return null;
  const ageHours = (at.getTime() - observedAt.getTime()) / 3_600_000;
  const intel: TargetIntel = {
    villageId: target.id, reportId: report.id, source: report.type as "SCOUT" | "BATTLE",
    observedAt, confidence: Math.pow(0.5, ageHours / 6),
  };
  if (report.type === "SCOUT") {
    intel.units = counts(data.units);
    const levels = object(data.buildings);
    if (levels) {
      intel.buildings = {};
      for (const type of BUILDING_TYPES) if (nonnegative(levels[type])) intel.buildings[type as BuildingType] = levels[type] as number;
    }
    const resources = object(data.resources);
    if (resources && nonnegative(resources.wood) && nonnegative(resources.clay) && nonnegative(resources.iron)) {
      intel.resources = { wood: resources.wood, clay: resources.clay, iron: resources.iron };
    }
    if (nonnegative(data.loyalty)) intel.loyalty = data.loyalty;
  } else {
    intel.units = counts(object(data.defender)?.survivors);
    if (nonnegative(data.wallLevel)) intel.buildings = { WALL: data.wallLevel };
    const loyalty = object(data.loyalty);
    if (nonnegative(loyalty?.after)) intel.loyalty = loyalty.after;
  }
  return intel;
}

export async function visibleReportIntel(db: Tx, playerId: string, at: Date): Promise<TargetIntel[]> {
  const reports = await db.report.findMany({
    where: { playerId, type: { in: ["SCOUT", "BATTLE"] }, createdAt: { gte: new Date(at.getTime() - 7 * 86_400_000) } },
    select: { id: true, type: true, payload: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200,
  });
  const latest = new Map<string, TargetIntel>();
  for (const report of reports) {
    const intel = reportIntel(report, at);
    if (intel && !latest.has(intel.villageId)) latest.set(intel.villageId, intel);
  }
  return [...latest.values()];
}
