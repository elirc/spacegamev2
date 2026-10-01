/**
 * Socket layer smoke tests — every server event the app cares about is
 * registered and maps to the right query invalidation.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { QueryClient } from "@tanstack/react-query";

const store = new Map<string, string>();
vi.mock("expo-secure-store", () => ({
  getItemAsync: vi.fn(async (k: string) => store.get(k) ?? null),
  setItemAsync: vi.fn(async (k: string, v: string) => void store.set(k, v)),
  deleteItemAsync: vi.fn(async (k: string) => void store.delete(k)),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { extra: {} } } }));

const handlers = new Map<string, (payload?: unknown) => void>();
const fakeSocket = {
  auth: {} as Record<string, unknown>,
  on: vi.fn((event: string, cb: (payload?: unknown) => void) => void handlers.set(event, cb)),
  connect: vi.fn(),
  disconnect: vi.fn(),
};
vi.mock("socket.io-client", () => ({ io: vi.fn(() => fakeSocket) }));

import { connectSocket, disconnectSocket } from "../src/socket";
import { useSession } from "../src/stores/session";

const qc = {
  invalidateQueries: vi.fn(),
  setQueryData: vi.fn(),
} as unknown as QueryClient;

beforeEach(() => {
  handlers.clear();
  vi.mocked(qc.invalidateQueries).mockClear();
  disconnectSocket();
  useSession.setState({ accessToken: "A1", refreshToken: "R1", playerId: "p", hydrated: true });
  connectSocket(qc);
});

const invalidatedKeys = () =>
  vi.mocked(qc.invalidateQueries).mock.calls.map((c) => (c[0] as { queryKey: unknown[] }).queryKey);

describe("socket event mapping", () => {
  it("registers a handler for every server event the app relies on", () => {
    for (const event of [
      "build:completed",
      "train:completed",
      "resources:sync",
      "command:incoming",
      "command:resolved",
      "report:new",
      "village:attacked",
      "village:lost",
      "alliance:message",
      "world:message",
      "alliance:incoming-attack",
      "alliance:member-joined",
      "alliance:member-left",
      // the four added in the hardening wave
      "alliance:invited",
      "alliance:joined",
      "alliance:village-lost",
      "alliance:village-captured",
      // kick + role management
      "alliance:kicked",
      "alliance:role-changed",
    ]) {
      expect(handlers.has(event), `missing handler for ${event}`).toBe(true);
    }
  });

  it("alliance:invited refreshes the invites list", () => {
    handlers.get("alliance:invited")!();
    expect(invalidatedKeys()).toContainEqual(["invites"]);
  });

  it("alliance:joined refreshes identity + alliance + invites", () => {
    handlers.get("alliance:joined")!();
    const keys = invalidatedKeys();
    expect(keys).toContainEqual(["me"]);
    expect(keys).toContainEqual(["alliance"]);
    expect(keys).toContainEqual(["invites"]);
  });

  it("alliance:kicked refreshes everything alliance-scoped plus identity", () => {
    handlers.get("alliance:kicked")!({ allianceId: "a1" });
    const keys = invalidatedKeys();
    expect(keys).toContainEqual(["me"]);
    expect(keys).toContainEqual(["alliance"]);
    expect(keys).toContainEqual(["alliance-messages"]);
    expect(keys).toContainEqual(["war-room"]);
    expect(keys).toContainEqual(["invites"]);
  });

  it("alliance:role-changed refreshes roster + identity (role gates actions)", () => {
    handlers.get("alliance:role-changed")!({ playerId: "p", role: "ELDER" });
    const keys = invalidatedKeys();
    expect(keys).toContainEqual(["alliance"]);
    expect(keys).toContainEqual(["me"]);
  });

  it("world:message refreshes world chat", () => {
    handlers.get("world:message")!();
    expect(invalidatedKeys()).toContainEqual(["world-chat"]);
  });

  it("command:incoming refreshes game state and the war room", () => {
    handlers.get("command:incoming")!();
    const keys = invalidatedKeys();
    expect(keys).toContainEqual(["war-room"]);
    expect(keys).toContainEqual(["villages"]);
  });

  it("token refresh reuses the live socket, only swapping auth", async () => {
    const { io } = await import("socket.io-client");
    const callsBefore = vi.mocked(io).mock.calls.length;
    useSession.setState({ accessToken: "A2" });
    connectSocket(qc); // second call with an existing socket
    expect(vi.mocked(io).mock.calls.length).toBe(callsBefore); // no new socket
    expect(fakeSocket.auth).toEqual({ token: "A2", worldId: null });
  });
});
