import { io, type Socket } from "socket.io-client";
import type { QueryClient } from "@tanstack/react-query";
import { API_URL, tryRefresh } from "../api/client";
import { useSession } from "../stores/session";
import { useGame } from "../stores/game";

let socket: Socket | null = null;
let reconnectRefetchTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Socket events → query invalidation (Doc 01 §7.2). The client sends nothing
 * gameplay-relevant over the socket. One socket instance survives access-token
 * refreshes (we only swap `socket.auth`); on RE-connect we refetch a narrow
 * curated set — never the whole cache (never trust client time — Doc 01 §10.3).
 */
export function connectSocket(qc: QueryClient) {
  const { accessToken } = useSession.getState();
  if (!accessToken) return;

  // token refresh on a live socket: keep the connection, just ensure the next
  // reconnect handshake uses the fresh token
  if (socket) {
    socket.auth = { token: accessToken, worldId: useSession.getState().worldId };
    return socket;
  }

  socket = io(API_URL, { auth: { token: accessToken, worldId: useSession.getState().worldId }, transports: ["websocket"] });

  const invalidateGame = () => {
    void qc.invalidateQueries({ queryKey: ["village"] });
    void qc.invalidateQueries({ queryKey: ["villages"] });
    void qc.invalidateQueries({ queryKey: ["build-options"] });
  };

  let hasConnected = false;
  socket.on("connect", () => {
    if (!hasConnected) {
      // first connect: queries were just fetched, nothing was missed
      hasConnected = true;
      return;
    }
    // reconnect: events may have been missed while offline. Refetch a narrow
    // set, jittered 0-2s so a mass reconnect doesn't stampede the server.
    if (reconnectRefetchTimer) clearTimeout(reconnectRefetchTimer);
    reconnectRefetchTimer = setTimeout(() => {
      reconnectRefetchTimer = null;
      const { activeVillageId } = useGame.getState();
      if (activeVillageId) {
        void qc.invalidateQueries({ queryKey: ["village", activeVillageId] });
      }
      void qc.invalidateQueries({ queryKey: ["villages"] });
      // reports is an infinite query: trim to the first page before
      // invalidating so only that page refetches
      qc.setQueryData<{ pages: unknown[]; pageParams: unknown[] }>(["reports"], (data) =>
        data
          ? { pages: data.pages.slice(0, 1), pageParams: data.pageParams.slice(0, 1) }
          : data,
      );
      void qc.invalidateQueries({ queryKey: ["reports"] });
      void qc.invalidateQueries({ queryKey: ["war-room"] });
      for (const key of ["me", "market", "market-offers", "events", "alliance-applications", "invites", "world-chat", "alliance-messages"]) void qc.invalidateQueries({ queryKey: [key] });
    }, Math.random() * 2000);
  });

  // auth-failure recovery: refresh the token and retry once per 10s at most;
  // anything else is left to socket.io's built-in reconnection
  let lastAuthRetryAt = 0;
  socket.on("connect_error", (err) => {
    const msg = (err?.message ?? "").toLowerCase();
    if (!msg.includes("unauthorized") && !msg.includes("no player")) return;
    const now = Date.now();
    if (now - lastAuthRetryAt < 10_000) return;
    lastAuthRetryAt = now;
    void tryRefresh().then((ok) => {
      if (!ok || !socket) return;
      const { accessToken: fresh } = useSession.getState();
      if (!fresh) return;
      socket.auth = { token: fresh, worldId: useSession.getState().worldId };
      socket.connect();
    });
  });

  socket.on("build:completed", () => {
    invalidateGame();
    for (const key of ["me", "events", "rankings"]) void qc.invalidateQueries({ queryKey: [key] });
  });
  socket.on("train:completed", invalidateGame);
  socket.on("resources:sync", () => { invalidateGame(); void qc.invalidateQueries({ queryKey: ["market"] }); });
  socket.on("market:changed", () => {
    void qc.invalidateQueries({ queryKey: ["market"] });
    void qc.invalidateQueries({ queryKey: ["market-offers"] });
  });
  socket.on("event:changed", () => void qc.invalidateQueries({ queryKey: ["events"] }));
  socket.on("alliance:application", () => void qc.invalidateQueries({ queryKey: ["alliance-applications"] }));
  socket.on("command:incoming", () => {
    invalidateGame();
    void qc.invalidateQueries({ queryKey: ["war-room"] });
  });
  socket.on("command:resolved", () => {
    invalidateGame();
    void qc.invalidateQueries({ queryKey: ["reports"] });
  });
  socket.on("report:new", () => {
    for (const key of ["reports", "events", "market"]) void qc.invalidateQueries({ queryKey: [key] });
  });
  socket.on("village:attacked", invalidateGame);
  socket.on("village:lost", () => {
    invalidateGame();
    void qc.invalidateQueries({ queryKey: ["me"] });
  });
  socket.on("alliance:message", () => void qc.invalidateQueries({ queryKey: ["alliance-messages"] }));
  socket.on("world:message", () => void qc.invalidateQueries({ queryKey: ["world-chat"] }));
  socket.on("alliance:incoming-attack", () => void qc.invalidateQueries({ queryKey: ["war-room"] }));
  socket.on("alliance:member-joined", () => void qc.invalidateQueries({ queryKey: ["alliance"] }));
  socket.on("alliance:member-left", () => void qc.invalidateQueries({ queryKey: ["alliance"] }));
  // previously unhandled — the server emits these but nothing refreshed, so
  // e.g. a new invite only appeared after a manual refetch
  socket.on("alliance:invited", () => void qc.invalidateQueries({ queryKey: ["invites"] }));
  socket.on("alliance:joined", () => {
    void qc.invalidateQueries({ queryKey: ["me"] });
    void qc.invalidateQueries({ queryKey: ["alliance"] });
    void qc.invalidateQueries({ queryKey: ["invites"] });
  });
  socket.on("alliance:village-lost", () => void qc.invalidateQueries({ queryKey: ["alliance"] }));
  socket.on("alliance:village-captured", () => void qc.invalidateQueries({ queryKey: ["alliance"] }));
  // sent to the kicked player's own room before they leave the alliance room —
  // refresh everything alliance-scoped so the UI flips to the directory view
  socket.on("alliance:kicked", () => {
    void qc.invalidateQueries({ queryKey: ["me"] });
    void qc.invalidateQueries({ queryKey: ["alliance"] });
    void qc.invalidateQueries({ queryKey: ["alliance-messages"] });
    void qc.invalidateQueries({ queryKey: ["war-room"] });
    void qc.invalidateQueries({ queryKey: ["invites"] });
  });
  // role gates the members-tab actions, so refresh identity alongside roster
  socket.on("alliance:role-changed", () => {
    void qc.invalidateQueries({ queryKey: ["alliance"] });
    void qc.invalidateQueries({ queryKey: ["me"] });
  });

  return socket;
}

/**
 * Force a fresh handshake (e.g. after world join/switch) so the server
 * middleware re-derives playerId/worldId/allianceId for the new context.
 */
export function reconnectSocket() {
  if (!socket) return;
  const { accessToken } = useSession.getState();
  if (accessToken) socket.auth = { token: accessToken, worldId: useSession.getState().worldId };
  socket.disconnect();
  socket.connect();
}

export function disconnectSocket() {
  // don't let the jittered reconnect refetch outlive its socket (it would fire
  // invalidations against a cleared cache after logout/account switch)
  if (reconnectRefetchTimer) {
    clearTimeout(reconnectRefetchTimer);
    reconnectRefetchTimer = null;
  }
  socket?.disconnect();
  socket = null;
}
