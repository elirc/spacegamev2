import { DEFAULT_BOT_CONFIG, botConfigSchema, type BotConfig } from "@warband/shared";
import type { Tx } from "../lib/prisma";

export type MechanicalRules = BotConfig["mechanics"];

/** Identity is loaded from storage. No HTTP input can supply a rules context. */
export async function rulesForPlayer(playerId: string | null, tx: Tx): Promise<MechanicalRules> {
  if (!playerId) return { ...DEFAULT_BOT_CONFIG.mechanics };
  const player = await tx.player.findUnique({
    where: { id: playerId },
    select: { user: { select: { accountKind: true } }, botController: { select: { effectiveConfig: true } } },
  });
  if (player?.user.accountKind !== "COMPUTER" || !player.botController) {
    return { ...DEFAULT_BOT_CONFIG.mechanics };
  }
  return botConfigSchema.parse(player.botController.effectiveConfig).mechanics;
}

export const adjustedCost = (
  cost: { wood: number; clay: number; iron: number }, multiplier: number,
) => ({
  wood: cost.wood > 0 ? Math.max(1, Math.ceil(cost.wood * multiplier)) : 0,
  clay: cost.clay > 0 ? Math.max(1, Math.ceil(cost.clay * multiplier)) : 0,
  iron: cost.iron > 0 ? Math.max(1, Math.ceil(cost.iron * multiplier)) : 0,
});

export function storedRules(value: unknown): MechanicalRules | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const mechanics = "mechanics" in value ? value.mechanics : value;
  const parsed = botConfigSchema.safeParse({ ...DEFAULT_BOT_CONFIG, mode: "custom", mechanics });
  return parsed.success ? parsed.data.mechanics : null;
}

/** Captured queue pricing/time inputs survive rate, HQ, world, and owner changes. */
export function storedBuildTiming(value: unknown): { hqLevel: number; worldSpeed: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("buildTiming" in value)) return null;
  const timing = value.buildTiming;
  if (!timing || typeof timing !== "object" || Array.isArray(timing)) return null;
  const data = timing as Record<string, unknown>;
  return typeof data.hqLevel === "number" && Number.isInteger(data.hqLevel) && data.hqLevel >= 0 &&
    typeof data.worldSpeed === "number" && Number.isFinite(data.worldSpeed) && data.worldSpeed > 0
    ? { hqLevel: data.hqLevel, worldSpeed: data.worldSpeed } : null;
}

export function storedCost(value: unknown): { wood: number; clay: number; iron: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const cost = value as Record<string, unknown>;
  if (![cost.wood, cost.clay, cost.iron].every(v => typeof v === "number" && Number.isFinite(v) && v >= 0)) return null;
  return { wood: cost.wood as number, clay: cost.clay as number, iron: cost.iron as number };
}
