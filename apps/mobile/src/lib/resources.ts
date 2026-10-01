import type { VillageView } from "../api/types";

/**
 * The one client-side resource interpolation: stored + rate·hours since the
 * server sync, floored, capped at warehouse capacity — exactly what the server
 * settles to. Every surface that shows or compares resource amounts must use
 * this (bar, affordability checks), or they visibly disagree between refetches.
 */
export function interpolateResources(
  village: Pick<VillageView, "wood" | "clay" | "iron" | "capacity" | "resourcesUpdatedAt" | "rates">,
  nowMs: number,
) {
  const hours = Math.max(0, (nowMs - new Date(village.resourcesUpdatedAt).getTime()) / 3_600_000);
  const value = (stored: number, rate: number) =>
    Math.min(village.capacity, Math.floor(stored + rate * hours));
  return {
    wood: value(village.wood, village.rates.wood),
    clay: value(village.clay, village.rates.clay),
    iron: value(village.iron, village.rates.iron),
  };
}
