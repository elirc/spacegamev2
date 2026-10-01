/**
 * API client smoke tests — bearer auth, 401 → single-flight refresh → retry
 * exactly once, session-ending vs. session-preserving refresh failures.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (k: string) => store.get(k) ?? null),
  setItemAsync: vi.fn(async (k: string, v: string) => void store.set(k, v)),
  deleteItemAsync: vi.fn(async (k: string) => void store.delete(k)),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));

import { api, ApiError, tryRefresh } from "../src/api/client";
import { useSession } from "../src/stores/session";

type MockResponse = {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  json: () => Promise<unknown>;
};
const res = (status: number, body: unknown = {}): MockResponse => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null }, // real Response always carries headers
  json: async () => body,
});

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<MockResponse>>();
vi.stubGlobal("fetch", fetchMock);

beforeEach(() => {
  store.clear();
  fetchMock.mockReset();
  useSession.setState({ accessToken: "A1", refreshToken: "R1", playerId: "p", hydrated: true });
});

describe("api()", () => {
  it("sends bodyless actions without a JSON content type and accepts 204", async () => {
    fetchMock.mockResolvedValueOnce(res(204));
    expect(await api("/commands/example/cancel", { method: "POST" })).toBeUndefined();
    const init = fetchMock.mock.calls[0][1]!;
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has("content-type")).toBe(false);
  });

  it("sends the bearer token and returns parsed JSON", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { hello: "world" }));
    const out = await api<{ hello: string }>("/me");
    expect(out.hello).toBe("world");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:3000/me");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer A1");
  });

  it("on 401: refreshes, retries exactly once with the new token", async () => {
    fetchMock
      .mockResolvedValueOnce(res(401, { code: "UNAUTHORIZED" })) // original call
      .mockResolvedValueOnce(res(200, { accessToken: "A2", refreshToken: "R2" })) // refresh
      .mockResolvedValueOnce(res(200, { ok: true })); // retry
    const out = await api<{ ok: boolean }>("/villages");
    expect(out.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const retryInit = fetchMock.mock.calls[2][1]!;
    expect((retryInit.headers as Record<string, string>).authorization).toBe("Bearer A2");
    expect(useSession.getState().refreshToken).toBe("R2");
  });

  it("a rejected refresh ends the session and surfaces the original error", async () => {
    fetchMock
      .mockResolvedValueOnce(res(401, { code: "UNAUTHORIZED", message: "expired" }))
      .mockResolvedValueOnce(res(401, { code: "UNAUTHORIZED" })) // refresh rejected
      .mockResolvedValue(res(204)); // logout revocation call
    await expect(api("/villages")).rejects.toMatchObject({ status: 401 });
    expect(useSession.getState().accessToken).toBeNull(); // logged out
  });

  it("throws ApiError with server-provided code/message on non-401 failures", async () => {
    fetchMock.mockResolvedValueOnce(res(409, { code: "NAME_TAKEN", message: "Taken" }));
    const err = await api("/x").catch((e) => e as ApiError);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.code).toBe("NAME_TAKEN");
  });
});

describe("tryRefresh()", () => {
  it("is single-flight: concurrent callers share one network call", async () => {
    let resolveRefresh: (r: MockResponse) => void;
    fetchMock.mockReturnValueOnce(
      new Promise<MockResponse>((resolve) => {
        resolveRefresh = resolve;
      }),
    );
    const [p1, p2] = [tryRefresh(), tryRefresh()];
    resolveRefresh!(res(200, { accessToken: "A2", refreshToken: "R2" }));
    expect(await p1).toBe(true);
    expect(await p2).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps tokens on 429/5xx (only genuine rejection ends the session)", async () => {
    fetchMock.mockResolvedValueOnce(res(429, { code: "RATE_LIMITED" }));
    expect(await tryRefresh()).toBe(false);
    expect(useSession.getState().refreshToken).toBe("R1"); // kept

    fetchMock.mockResolvedValueOnce(res(500));
    expect(await tryRefresh()).toBe(false);
    expect(useSession.getState().refreshToken).toBe("R1"); // kept
  });

  it("returns false immediately with no refresh token", async () => {
    useSession.setState({ refreshToken: null });
    expect(await tryRefresh()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
