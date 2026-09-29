import { STARTING_BUILDINGS, villagePoints } from "@warband/shared";
import { prisma, type Tx } from "../lib/prisma";
import { env } from "../lib/env";
import { now, addMs } from "../lib/time";

export const BARB_DENSITY = 0.3; // ~30% of tiles occupied near spawns (Doc 01 §2.6)
export const PROTECTION_HOURS = 72; // beginner protection (Doc 01 §2.6)
export const PROTECTION_POINTS = 500;

/** Ensure the single v1 world exists; returns it. */
export async function ensureWorld() {
  const existing = await prisma.world.findFirst();
  if (existing) return existing;
  return prisma.world.create({
    data: { name: env.WORLD_NAME, speed: env.WORLD_SPEED, size: env.WORLD_SIZE },
  });
}

export async function createVillage(
  tx: Tx,
  params: {
    worldId: string;
    playerId: string | null;
    name: string;
    x: number;
    y: number;
    barbarian?: boolean;
    random?: () => number;
  },
) {
  // Fresh villages start with the standard level-1 set (= 26 points).
  // SPEC-GAP: barbarian composition unspecified — modest random mines (1–6),
  // small random spear garrison so early raids aren't always free.
  const random = params.random ?? Math.random;
  const rand = (n: number) => Math.floor(random() * n);
  const levels = STARTING_BUILDINGS.map((type) => ({
    type,
    level:
      params.barbarian && type !== "HQ"
        ? 1 + rand(6)
        : 1,
  }));

  const village = await tx.village.create({
    data: {
      worldId: params.worldId,
      playerId: params.playerId,
      name: params.name,
      x: params.x,
      y: params.y,
      points: villagePoints(levels),
    },
  });
  await tx.building.createMany({
    data: levels.map(({ type, level }) => ({ villageId: village.id, type, level })),
  });
  if (params.barbarian && random() < 0.5) {
    await tx.villageUnit.create({
      data: { villageId: village.id, unitType: "SPEAR", count: 5 + rand(20), supportFromVillageId: null },
    });
  }
  return village;
}

const isFree = async (tx: Tx, worldId: string, x: number, y: number) =>
  (await tx.village.findFirst({ where: { worldId, x, y }, select: { id: true } })) === null;

/** Spiral out from a candidate tile until a free one is found. */
async function findFreeTileNear(tx: Tx, worldId: string, size: number, cx: number, cy: number, random = Math.random) {
  const clamp = (v: number) => Math.max(0, Math.min(size - 1, v));
  for (let radius = 0; radius < 30; radius++) {
    for (let attempt = 0; attempt < Math.max(1, radius * 8); attempt++) {
      const x = clamp(cx + Math.floor(random() * (radius * 2 + 1)) - radius);
      const y = clamp(cy + Math.floor(random() * (radius * 2 + 1)) - radius);
      if (await isFree(tx, worldId, x, y)) return { x, y };
    }
  }
  throw new Error("No free tile found near spawn point");
}

/**
 * Ring spawning (Doc 01 §2.6): players spawn in expanding rings from center.
 * SPEC-GAP: ring growth rate chosen — radius 12 + 3 per 12 players.
 */
export async function pickSpawnPoint(tx: Tx, worldId: string, size: number, atEdge = false, random = Math.random) {
  const center = Math.floor(size / 2);
  let radius: number;
  if (atEdge) {
    radius = Math.floor(size / 2) - 15 - Math.floor(random() * 10);
  } else {
    const playerCount = await tx.player.count({ where: { worldId } });
    radius = 12 + Math.floor(playerCount / 12) * 3 + Math.floor(random() * 3);
  }
  const angle = random() * Math.PI * 2;
  const cx = center + Math.round(Math.cos(angle) * radius);
  const cy = center + Math.round(Math.sin(angle) * radius);
  return findFreeTileNear(tx, worldId, size, cx, cy, random);
}

/**
 * Lazily fill the neighborhood of a new spawn with barbarian villages up to
 * ~BARB_DENSITY of tiles. SPEC-GAP: docs imply whole-map pre-fill (75k rows);
 * generating per-spawn keeps the world cheap and looks identical to players.
 */
export async function seedBarbariansAround(
  tx: Tx,
  worldId: string,
  size: number,
  x: number,
  y: number,
  radius = 4,
  random = Math.random,
) {
  const clamp = (v: number) => Math.max(0, Math.min(size - 1, v));
  const x0 = clamp(x - radius);
  const x1 = clamp(x + radius);
  const y0 = clamp(y - radius);
  const y1 = clamp(y + radius);
  const tiles = (x1 - x0 + 1) * (y1 - y0 + 1);
  const occupied = await tx.village.count({
    where: { worldId, x: { gte: x0, lte: x1 }, y: { gte: y0, lte: y1 } },
  });
  const target = Math.floor(tiles * BARB_DENSITY);
  let toCreate = Math.max(0, target - occupied);
  let guard = 200;
  while (toCreate > 0 && guard-- > 0) {
    const bx = x0 + Math.floor(random() * (x1 - x0 + 1));
    const by = y0 + Math.floor(random() * (y1 - y0 + 1));
    if (!(await isFree(tx, worldId, bx, by))) continue;
    await createVillage(tx, {
      worldId,
      playerId: null,
      name: "Barbarian village",
      x: bx,
      y: by,
      barbarian: true,
      random,
    });
    toCreate--;
  }
}

/** Spawn a player's first (or respawn) village with beginner protection. */
export async function spawnPlayerVillage(
  tx: Tx,
  params: { worldId: string; playerId: string; playerName: string; atEdge?: boolean; random?: () => number },
) {
  const world = await tx.world.findUniqueOrThrow({ where: { id: params.worldId } });
  const spot = await pickSpawnPoint(tx, world.id, world.size, params.atEdge ?? false, params.random);
  const village = await createVillage(tx, {
    worldId: world.id,
    playerId: params.playerId,
    name: `${params.playerName}'s village`,
    x: spot.x,
    y: spot.y,
  });
  await seedBarbariansAround(tx, world.id, world.size, spot.x, spot.y, 4, params.random);
  await tx.player.update({
    where: { id: params.playerId },
    data: { protectionUntil: addMs(now(), PROTECTION_HOURS * 3_600_000) },
  });
  return village;
}

/** Beginner protection: 72h or until 500 points, whichever comes first. */
export const isProtected = (player: { protectionUntil: Date; points: number }) =>
  player.protectionUntil.getTime() > now().getTime() && player.points < PROTECTION_POINTS;
