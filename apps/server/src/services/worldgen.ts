import { STARTING_BUILDINGS, villagePoints } from "@warband/shared";
import { prisma, type Tx } from "../lib/prisma";
import { env } from "../lib/env";
import { now, addMs } from "../lib/time";
import { GameError } from "./economy";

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
  },
) {
  // Fresh villages start with the standard level-1 set (= 26 points).
  // SPEC-GAP: barbarian composition unspecified — modest random mines (1–6),
  // small random spear garrison so early raids aren't always free.
  const rand = (n: number) => Math.floor(Math.random() * n);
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
  if (params.barbarian && Math.random() < 0.5) {
    await tx.villageUnit.create({
      data: { villageId: village.id, unitType: "SPEAR", count: 5 + rand(20), supportFromVillageId: null },
    });
  }
  return village;
}

/** Fetch every occupied tile in a box with ONE range query. */
async function occupiedTiles(
  tx: Tx,
  worldId: string,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
) {
  const occupied = await tx.village.findMany({
    where: { worldId, x: { gte: x0, lte: x1 }, y: { gte: y0, lte: y1 } },
    select: { x: true, y: true },
  });
  return new Set(occupied.map((v) => `${v.x},${v.y}`));
}

/**
 * Spiral out from a candidate tile until a free one is found. The candidate
 * box is loaded with one range query and probed in memory — the previous
 * per-tile findFirst shape could issue hundreds of sequential round trips,
 * inside the battle transaction when a capture rims a player.
 */
async function findFreeTileNear(tx: Tx, worldId: string, size: number, cx: number, cy: number) {
  const clamp = (v: number) => Math.max(0, Math.min(size - 1, v));
  const MAX_RADIUS = 30;
  const taken = await occupiedTiles(
    tx,
    worldId,
    clamp(cx - MAX_RADIUS),
    clamp(cx + MAX_RADIUS),
    clamp(cy - MAX_RADIUS),
    clamp(cy + MAX_RADIUS),
  );
  for (let radius = 0; radius < MAX_RADIUS; radius++) {
    for (let attempt = 0; attempt < Math.max(1, radius * 8); attempt++) {
      const x = clamp(cx + Math.floor(Math.random() * (radius * 2 + 1)) - radius);
      const y = clamp(cy + Math.floor(Math.random() * (radius * 2 + 1)) - radius);
      if (!taken.has(`${x},${y}`)) return { x, y };
    }
  }
  // GameError → clean 4xx ("world is full") instead of a 500 on a packed map
  throw new GameError("WORLD_FULL", "No free tile found — this world is full");
}

/**
 * Ring spawning (Doc 01 §2.6): players spawn in expanding rings from center.
 * SPEC-GAP: ring growth rate chosen — radius 12 + 3 per 12 players.
 */
export async function pickSpawnPoint(tx: Tx, worldId: string, size: number, atEdge = false) {
  const center = Math.floor(size / 2);
  let radius: number;
  if (atEdge) {
    radius = Math.floor(size / 2) - 15 - Math.floor(Math.random() * 10);
  } else {
    const playerCount = await tx.player.count({ where: { worldId } });
    radius = 12 + Math.floor(playerCount / 12) * 3 + Math.floor(Math.random() * 3);
  }
  const angle = Math.random() * Math.PI * 2;
  const cx = center + Math.round(Math.cos(angle) * radius);
  const cy = center + Math.round(Math.sin(angle) * radius);
  return findFreeTileNear(tx, worldId, size, cx, cy);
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
) {
  const clamp = (v: number) => Math.max(0, Math.min(size - 1, v));
  const x0 = clamp(x - radius);
  const x1 = clamp(x + radius);
  const y0 = clamp(y - radius);
  const y1 = clamp(y + radius);
  const tiles = (x1 - x0 + 1) * (y1 - y0 + 1);
  // one range query for the whole box; free-tile picks happen in memory
  const taken = await occupiedTiles(tx, worldId, x0, x1, y0, y1);
  const target = Math.floor(tiles * BARB_DENSITY);
  let toCreate = Math.max(0, target - taken.size);
  let guard = 200;
  while (toCreate > 0 && guard-- > 0) {
    const bx = x0 + Math.floor(Math.random() * (x1 - x0 + 1));
    const by = y0 + Math.floor(Math.random() * (y1 - y0 + 1));
    const key = `${bx},${by}`;
    if (taken.has(key)) continue;
    taken.add(key);
    await createVillage(tx, {
      worldId,
      playerId: null,
      name: "Barbarian village",
      x: bx,
      y: by,
      barbarian: true,
    });
    toCreate--;
  }
}

/** Spawn a player's first (or respawn) village with beginner protection. */
export async function spawnPlayerVillage(
  tx: Tx,
  params: { worldId: string; playerId: string; playerName: string; atEdge?: boolean },
) {
  const world = await tx.world.findUniqueOrThrow({ where: { id: params.worldId } });
  const spot = await pickSpawnPoint(tx, world.id, world.size, params.atEdge ?? false);
  const village = await createVillage(tx, {
    worldId: world.id,
    playerId: params.playerId,
    name: `${params.playerName}'s village`,
    x: spot.x,
    y: spot.y,
  });
  await seedBarbariansAround(tx, world.id, world.size, spot.x, spot.y);
  await tx.player.update({
    where: { id: params.playerId },
    data: { protectionUntil: addMs(now(), PROTECTION_HOURS * 3_600_000) },
  });
  return village;
}

/** Beginner protection: 72h or until 500 points, whichever comes first. */
export const isProtected = (player: { protectionUntil: Date; points: number }) =>
  player.protectionUntil.getTime() > Date.now() && player.points < PROTECTION_POINTS;
