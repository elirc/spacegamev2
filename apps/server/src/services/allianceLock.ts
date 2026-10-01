import { gameTx, type Tx } from "../lib/prisma";

// Membership decisions affect multiple players and support-host villages.
// Take this lock BEFORE reading membership or taking any village/player lock.
// A world-scoped advisory lock also covers creation (no alliance row yet).
export async function lockAllianceWorld(tx: Tx, worldId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`alliance:${worldId}`}, 0))`;
}
export const allianceTx = <T>(worldId: string, fn: (tx: Tx) => Promise<T>) => gameTx(async (tx) => {
  await lockAllianceWorld(tx, worldId);
  return fn(tx);
});
