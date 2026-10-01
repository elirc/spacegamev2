import { create } from "zustand";

interface RallyPrefill {
  targetVillageId?: string;
  targetName?: string;
  x?: number;
  y?: number;
  kind?: "ATTACK" | "SUPPORT" | "SCOUT";
  relation?: "self" | "alliance" | "enemy" | "barbarian";
}

interface GameState {
  activeVillageId: string | null;
  setActiveVillage: (id: string) => void;
  rallyPrefill: RallyPrefill | null;
  setRallyPrefill: (p: RallyPrefill | null) => void;
  /** wipe per-account state on logout so the next login starts clean */
  reset: () => void;
}

export const useGame = create<GameState>((set) => ({
  activeVillageId: null,
  setActiveVillage: (id) => set({ activeVillageId: id }),
  rallyPrefill: null,
  setRallyPrefill: (p) => set({ rallyPrefill: p }),
  reset: () => set({ activeVillageId: null, rallyPrefill: null }),
}));
