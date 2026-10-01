import { beforeEach, expect, it, vi } from "vitest";
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(async () => null), setItemAsync: vi.fn(async () => undefined), deleteItemAsync: vi.fn(async () => undefined) }));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));
import { api, tryRefresh } from "../src/api/client";
import { useSession } from "../src/stores/session";
const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);
beforeEach(async () => {
  fetchMock.mockReset();
  await useSession.getState().setTokens("A1", "AR1", "A");
});
function delayedRefresh() {
  let finish!: (value: unknown) => void;
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  fetchMock.mockResolvedValue({ ok: true, status: 204 });
  return { pending: tryRefresh(), finish };
}
const refreshed = { ok: true, status: 200, json: async () => ({ accessToken: "A2", refreshToken: "AR2" }) };
it("a late refresh cannot restore a logged-out session", async () => {
  const { pending, finish } = delayedRefresh();
  await useSession.getState().logout();
  finish(refreshed);
  expect(await pending).toBe(false);
  expect(useSession.getState().accessToken).toBeNull();
});
it("a late account A refresh cannot overwrite account B", async () => {
  const { pending, finish } = delayedRefresh();
  await useSession.getState().logout();
  await useSession.getState().setTokens("B1", "BR1", "B");
  finish(refreshed);
  expect(await pending).toBe(false);
  expect(useSession.getState()).toMatchObject({ accessToken: "B1", refreshToken: "BR1", playerId: "B" });
});
it("an old refresh rejection cannot log out account B", async () => {
  const { pending, finish } = delayedRefresh();
  await useSession.getState().logout();
  await useSession.getState().setTokens("B1", "BR1", "B");
  finish({ ok: false, status: 401 });
  expect(await pending).toBe(false);
  expect(useSession.getState().accessToken).toBe("B1");
});
it("a late API response from another world is discarded", async () => {
  await useSession.getState().setWorld("world-a", "A");
  let finish!: (value: unknown) => void;
  fetchMock.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  const request = api("/villages");
  await useSession.getState().setWorld("world-b", "B");
  finish({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({ villages: ["wrong-world"] }) });
  await expect(request).rejects.toMatchObject({ code: "SESSION_CHANGED" });
  expect(fetchMock.mock.calls[0][1].headers["x-world-id"]).toBe("world-a");
});
it("world selection does not discard an in-flight rotated credential", async () => {
  const { pending, finish } = delayedRefresh();
  await useSession.getState().setWorld("world-b", "B");
  finish(refreshed);
  expect(await pending).toBe(true);
  expect(useSession.getState()).toMatchObject({ accessToken: "A2", worldId: "world-b", playerId: "B" });
});
