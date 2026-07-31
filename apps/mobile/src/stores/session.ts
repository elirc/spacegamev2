import { create } from "zustand";
import * as SecureStore from "expo-secure-store";

interface SessionState {
  accessToken: string | null;
  refreshToken: string | null;
  playerId: string | null;
  hydrated: boolean;
  setTokens: (access: string, refresh: string, playerId?: string | null) => Promise<void>;
  logout: () => Promise<void>;
  hydrate: () => Promise<void>;
}

export const useSession = create<SessionState>((set, get) => ({
  accessToken: null,
  refreshToken: null,
  playerId: null,
  hydrated: false,

  hydrate: async () => {
    try {
      const [access, refresh, playerId] = await Promise.all([
        SecureStore.getItemAsync("accessToken"),
        SecureStore.getItemAsync("refreshToken"),
        SecureStore.getItemAsync("playerId"),
      ]);
      set({ accessToken: access, refreshToken: refresh, playerId, hydrated: true });
    } catch {
      set({ hydrated: true });
    }
  },

  setTokens: async (access, refresh, playerId) => {
    set({ accessToken: access, refreshToken: refresh, ...(playerId !== undefined ? { playerId } : {}) });
    await SecureStore.setItemAsync("accessToken", access);
    await SecureStore.setItemAsync("refreshToken", refresh);
    if (playerId) await SecureStore.setItemAsync("playerId", playerId);
  },

  logout: async () => {
    const { refreshToken } = get();
    set({ accessToken: null, refreshToken: null, playerId: null });
    await SecureStore.deleteItemAsync("accessToken");
    await SecureStore.deleteItemAsync("refreshToken");
    await SecureStore.deleteItemAsync("playerId");
    // best-effort server-side revocation of the long-lived credential —
    // local logout must never block on the network
    if (refreshToken) {
      const base = process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:3000";
      void fetch(`${base}/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken }),
      }).catch(() => undefined);
    }
  },
}));
