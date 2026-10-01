export function maxTrainable(
  cost: { wood: number; clay: number; iron: number }, pop: number,
  available: { wood: number; clay: number; iron: number }, freePop: number, nobleSlots = Infinity,
) {
  return Math.max(0, Math.floor(Math.min(10_000, freePop / pop, nobleSlots,
    ...(["wood", "clay", "iron"] as const).map((r) => cost[r] > 0 ? available[r] / cost[r] : Infinity))));
}
