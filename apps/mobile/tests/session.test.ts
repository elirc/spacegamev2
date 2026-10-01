/**
 * Session store smoke tests — token persistence, hydration, logout semantics
 * (including best-effort server-side revocation).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

// in-memory SecureStore double
const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (k: string) => store.get(k) ?? null),
  setItemAsync: vi.fn(async (k: string, v: string) => void store.set(k, v)),
  deleteItemAsync: vi.fn(async (k: string) => void store.delete(k)),
}));
// session.ts resolves API_URL via src/api/config (expo-constants)
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));

import { useSession } from "../src/stores/session";

const fetchMock = vi.fn(async () => ({ ok: true, status: 204, json: async () => ({}) }));
vi.stubGlobal("fetch", fetchMock);

beforeEach(() => {
  store.clear();
  fetchMock.mockClear();
  useSession.setState({ accessToken: null, refreshToken: null, playerId: null, hydrated: false });
});

describe("session store", () => {
  it("setTokens persists to secure storage and hydrate restores", async () => {
    await useSession.getState().setTokens("access-1", "refresh-1", "player-1");
    expect(store.get("accessToken")).toBe("access-1");
    expect(store.get("refreshToken")).toBe("refresh-1");
    expect(store.get("playerId")).toBe("player-1");

    useSession.setState({ accessToken: null, refreshToken: null, playerId: null, hydrated: false });
    await useSession.getState().hydrate();
    const s = useSession.getState();
    expect(s.accessToken).toBe("access-1");
    expect(s.refreshToken).toBe("refresh-1");
    expect(s.playerId).toBe("player-1");
    expect(s.hydrated).toBe(true);
  });

  it("logout clears state + storage and fires best-effort server revocation", async () => {
    await useSession.getState().setTokens("access-1", "refresh-1", "player-1");
    await useSession.getState().logout();

    const s = useSession.getState();
    expect(s.accessToken).toBeNull();
    expect(s.refreshToken).toBeNull();
    expect(store.size).toBe(0);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain("/auth/logout");
    expect(JSON.parse(init.body as string)).toEqual({ refreshToken: "refresh-1" });
  });

  it("logout without a refresh token does not call the server", async () => {
    await useSession.getState().logout();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("logout never throws when the revocation call fails", async () => {
    await useSession.getState().setTokens("a", "r");
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    await expect(useSession.getState().logout()).resolves.toBeUndefined();
    expect(useSession.getState().refreshToken).toBeNull();
  });
});
