import { create } from "zustand";
import * as storage from "../lib/sessionStorage";
import { API_URL } from "../api/config";

interface SessionState {
  accessToken: string | null;
  refreshToken: string | null;
  playerId: string | null;
  worldId: string | null;
  generation: number;
  hydrated: boolean;
  setTokens: (access: string, refresh: string, playerId?: string | null, expectedGeneration?: number, worldId?: string | null) => Promise<void>;
  setWorld: (worldId: string, playerId?: string) => Promise<void>;
  logout: () => Promise<void>;
  hydrate: () => Promise<void>;
}

// Serialize disk writes too: a slow old write must not restore credentials.
let writes = Promise.resolve();
function persist(state: Pick<SessionState, "accessToken" | "refreshToken" | "playerId" | "worldId">) {
  writes = writes.catch(() => undefined).then(async () => {
    for (const [key, value] of Object.entries(state)) {
      if (value !== null) await storage.setItemAsync(key, value);
      else await storage.deleteItemAsync(key);
    }
  });
  return writes;
}
const credentials = (s: SessionState) => ({ accessToken: s.accessToken, refreshToken: s.refreshToken, playerId: s.playerId, worldId: s.worldId });

export const useSession = create<SessionState>((set, get) => ({
  accessToken: null,
  refreshToken: null,
  playerId: null,
  worldId: null,
  generation: 0,
  hydrated: false,

  hydrate: async () => {
    const generation = get().generation;
    try {
      await writes.catch(() => undefined);
      const [access, refresh, playerId, worldId] = await Promise.all([
        storage.getItemAsync("accessToken"),
        storage.getItemAsync("refreshToken"),
        storage.getItemAsync("playerId"),
        storage.getItemAsync("worldId"),
      ]);
      if (get().generation === generation) set({ accessToken: access, refreshToken: refresh, playerId, worldId, hydrated: true });
    } catch {
      if (get().generation === generation) set({ hydrated: true });
    }
  },

  setTokens: async (access, refresh, playerId, expectedGeneration, worldId) => {
    if (expectedGeneration !== undefined && get().generation !== expectedGeneration) return;
    const rotating = expectedGeneration !== undefined;
    set({ accessToken: access, refreshToken: refresh,
      generation: get().generation + (rotating ? 0 : 1),
      playerId: playerId ?? (rotating ? get().playerId : null),
      worldId: worldId ?? (rotating ? get().worldId : null),
    });
    await persist(credentials(get()));
  },

  setWorld: async (worldId, playerId) => {
    set({ worldId, playerId: playerId ?? null });
    await persist(credentials(get()));
  },

  logout: async () => {
    const { refreshToken } = get();
    set({ accessToken: null, refreshToken: null, playerId: null, worldId: null, generation: get().generation + 1 });
    // best-effort server-side revocation of the long-lived credential —
    // local logout must never block on the network
    if (refreshToken) {
      void fetch(`${API_URL}/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      }).catch(() => undefined);
    }
    await persist(credentials(get()));
  },
}));
