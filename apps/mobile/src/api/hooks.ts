import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "./client";
import { reconnectSocket } from "../socket";
import { useGame } from "../stores/game";
import { useSession } from "../stores/session";
import type {
  BuildOption,
  EventRow,
  MapVillage,
  MarketView,
  Me,
  OfferRow,
  PublicProfile,
  RankingRow,
  ReportRow,
  SendCommandInput,
  VillageView,
  WorldRow,
} from "./types";

export const useMe = () =>
  useQuery({ queryKey: ["me"], queryFn: () => api<Me>("/me"), staleTime: 30_000 });

export const useVillages = () =>
  useQuery({
    queryKey: ["villages"],
    queryFn: () => api<{ villages: VillageView[] }>("/villages"),
    staleTime: 15_000,
  });

export const useVillage = (id: string | null) =>
  useQuery({
    queryKey: ["village", id],
    queryFn: () => api<VillageView>(`/villages/${id}`),
    enabled: !!id,
    refetchInterval: 60_000,
  });

export const useBuildOptions = (id: string | null) =>
  useQuery({
    queryKey: ["build-options", id],
    queryFn: () =>
      api<{ options: BuildOption[]; queueSlots: number; queueUsed: number }>(
        `/villages/${id}/build-options`,
      ),
    enabled: !!id,
  });

const invalidateVillage = (qc: ReturnType<typeof useQueryClient>, villageId?: string) => {
  // scope to the affected village when known; fall back to the prefix otherwise
  void qc.invalidateQueries({ queryKey: villageId ? ["village", villageId] : ["village"] });
  void qc.invalidateQueries({ queryKey: ["villages"] });
  void qc.invalidateQueries({
    queryKey: villageId ? ["build-options", villageId] : ["build-options"],
  });
  void qc.invalidateQueries({ queryKey: ["me"] });
};

export const useQueueBuild = (villageId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (type: string) =>
      api(`/villages/${villageId}/build`, { method: "POST", body: { type } }),
    onSuccess: () => invalidateVillage(qc, villageId ?? undefined),
  });
};

export const useCancelBuild = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (itemId: string) => api(`/build-queue/${itemId}`, { method: "DELETE" }),
    onSuccess: () => invalidateVillage(qc),
  });
};

export const useTrain = (villageId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { unitType: string; count: number }) =>
      api(`/villages/${villageId}/train`, { method: "POST", body: input }),
    onSuccess: () => invalidateVillage(qc, villageId ?? undefined),
  });
};

export const useMintCoin = (villageId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api(`/villages/${villageId}/mint-coin`, { method: "POST", body: {} }),
    onSuccess: () => invalidateVillage(qc, villageId ?? undefined),
  });
};

export const useSendCommand = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: SendCommandInput) => api("/commands", { method: "POST", body: input }),
    onSuccess: (_data, input) => invalidateVillage(qc, input.originVillageId),
  });
};

export const useCancelCommand = () => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: string) => api(`/commands/${id}`, { method: "DELETE" }), onSuccess: () => invalidateVillage(qc) });
};
export const useRecallSupport = () => {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: { villageId: string; originVillageId: string; units?: Record<string, number> }) =>
    api("/commands/recall-support", { method: "POST", body }), onSuccess: () => invalidateVillage(qc) });
};

export const useMap = (x: number, y: number, radius = 8) =>
  useQuery({
    queryKey: ["map", x, y, radius],
    queryFn: () => api<{ villages: MapVillage[] }>(`/map?x=${x}&y=${y}&radius=${radius}`),
    staleTime: 60_000, // Doc 04 §3.2: cached per chunk 60s
    placeholderData: (prev) => prev,
  });

export const useReports = () =>
  useInfiniteQuery({
    queryKey: ["reports"],
    queryFn: ({ pageParam }) =>
      api<{ reports: ReportRow[]; nextCursor: string | null }>(
        `/reports${pageParam ? `?cursor=${pageParam}` : ""}`,
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor,
  });

export const useReport = (id: string | null) =>
  useQuery({
    queryKey: ["report", id],
    queryFn: () => api<ReportRow>(`/reports/${id}`),
    enabled: !!id,
  });

export const useMarkReportRead = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api(`/reports/${id}`, { method: "PATCH", body: {} }),
    onSuccess: (_data, id) => {
      // keep the detail cache in agreement so re-opening doesn't re-PATCH
      qc.setQueryData<ReportRow>(["report", id], (old) => (old ? { ...old, read: true } : old));
      void qc.invalidateQueries({ queryKey: ["reports"] });
    },
  });
};

export const useRankings = (type: "players" | "alliances") =>
  useInfiniteQuery({
    queryKey: ["rankings", type],
    queryFn: ({ pageParam }) =>
      api<{ rankings: RankingRow[]; nextCursor: string | null }>(
        `/rankings?type=${type}${pageParam ? `&cursor=${pageParam}` : ""}`,
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor,
  });

// ── Alliances ────────────────────────────────────────────────────────────────

export const useAllianceDirectory = () =>
  useQuery({
    queryKey: ["alliances"],
    queryFn: () =>
      api<{ alliances: Array<{ id: string; tag: string; name: string; members: number; points: number }> }>(
        "/alliances",
      ),
  });

export const useAlliance = (id: string | null) =>
  useQuery({
    queryKey: ["alliance", id],
    queryFn: () =>
      api<{
        id: string;
        tag: string;
        name: string;
        description: string;
        members: Array<{ id: string; name: string; points: number; role: string; villages: number }>;
      }>(`/alliances/${id}`),
    enabled: !!id,
  });

export const useAllianceMessages = (id: string | null) =>
  useInfiniteQuery({
    queryKey: ["alliance-messages", id],
    queryFn: ({ pageParam }) =>
      api<{
        messages: Array<{ id: string; body: string; createdAt: string; player: { id: string; name: string } }>;
        nextCursor: string | null;
      }>(`/alliances/${id}/messages${pageParam ? `?cursor=${pageParam}` : ""}`),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!id,
    // polling fallback mirroring world chat — socket is the fast path
    refetchInterval: 30_000,
  });

export const useSendAllianceMessage = (id: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: string) =>
      api(`/alliances/${id}/messages`, { method: "POST", body: { body } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["alliance-messages", id] }),
  });
};

export const useWarRoom = (id: string | null) =>
  useQuery({
    queryKey: ["war-room", id],
    queryFn: () =>
      api<{
        incoming: Array<{
          commandId: string;
          arrivesAt: string;
          target: { id: string; name: string; x: number; y: number; owner?: string };
          attackerName: string;
        }>;
      }>(`/alliances/${id}/war-room`),
    enabled: !!id,
    refetchInterval: 30_000,
  });

export const useCreateAlliance = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { tag: string; name: string }) =>
      api("/alliances", { method: "POST", body: input }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me"] });
      void qc.invalidateQueries({ queryKey: ["alliances"] });
    },
  });
};

export const useMyInvites = () =>
  useQuery({
    queryKey: ["invites"],
    queryFn: () =>
      api<{ invites: Array<{ id: string; alliance: { id: string; tag: string; name: string } }> }>(
        "/invites",
      ),
  });

export const useAnswerInvite = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; accept: boolean }) =>
      api(`/invites/${input.id}/${input.accept ? "accept" : "decline"}`, { method: "POST", body: {} }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me"] });
      void qc.invalidateQueries({ queryKey: ["invites"] });
    },
  });
};

// Pending applications for my alliance (officers/leaders only — server 403s otherwise)
export const useAllianceApplications = (id: string | null) =>
  useQuery({
    queryKey: ["alliance-applications", id],
    queryFn: () =>
      api<{
        applications: Array<{ id: string; player: { id: string; name: string; points: number } }>;
      }>(`/alliances/${id}/applications`),
    enabled: !!id,
  });

// Accept/decline an application to my alliance (same endpoints as invites —
// the server routes on invite kind + caller role)
export const useAnswerApplication = (allianceId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; accept: boolean }) =>
      api(`/invites/${input.id}/${input.accept ? "accept" : "decline"}`, { method: "POST", body: {} }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["alliance-applications", allianceId] });
      void qc.invalidateQueries({ queryKey: ["alliance", allianceId] });
      void qc.invalidateQueries({ queryKey: ["me"] });
      void qc.invalidateQueries({ queryKey: ["invites"] });
    },
  });
};

// Server inviteSchema takes { playerName } — invites are addressed by name
export const useInviteToAlliance = (allianceId: string | null) =>
  useMutation({
    mutationFn: (playerName: string) =>
      api(`/alliances/${allianceId}/invites`, { method: "POST", body: { playerName } }),
  });

export const useLeaveAlliance = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (allianceId: string) =>
      api(`/alliances/${allianceId}/leave`, { method: "POST", body: {} }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["me"] });
      void qc.invalidateQueries({ queryKey: ["alliance"] });
      void qc.invalidateQueries({ queryKey: ["alliances"] });
      void qc.invalidateQueries({ queryKey: ["invites"] });
    },
  });
};

export const useKickMember = (allianceId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (playerId: string) =>
      api(`/alliances/${allianceId}/members/${playerId}`, { method: "DELETE" }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["alliance", allianceId] });
      void qc.invalidateQueries({ queryKey: ["alliances"] });
    },
  });
};

// Leader only: promote/demote OFFICER↔MEMBER or transfer LEADER
export const useSetMemberRole = (allianceId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { playerId: string; role: "LEADER" | "OFFICER" | "MEMBER" }) =>
      api(`/alliances/${allianceId}/members/${input.playerId}`, {
        method: "PATCH",
        body: { role: input.role },
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["alliance", allianceId] });
      // transferring leadership changes my own role
      void qc.invalidateQueries({ queryKey: ["me"] });
    },
  });
};

// ── Worlds ───────────────────────────────────────────────────────────────────

export const useWorlds = () =>
  useQuery({ queryKey: ["worlds"], queryFn: () => api<{ worlds: WorldRow[] }>("/worlds") });

export const useJoinWorld = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { worldId: string; playerName: string }) =>
      api<{ player: { id: string; worldId: string } }>(`/worlds/${input.worldId}/join`, { method: "POST", body: { playerName: input.playerName } }),
    onSuccess: async (data) => {
      // reset only after the server confirms — resetting before the request
      // lets the layout effect re-adopt a village from the old world's cache
      useGame.getState().reset();
      await useSession.getState().setWorld(data.player.worldId, data.player.id);
      qc.clear(); // whole context changes worlds
      reconnectSocket(); // rejoin socket rooms for the new world
    },
  });
};

export const useSwitchWorld = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (worldId: string) => api<{ player: { id: string; worldId: string } }>(`/worlds/${worldId}/switch`, { method: "POST", body: {} }),
    onSuccess: async (data) => {
      useGame.getState().reset();
      await useSession.getState().setWorld(data.player.worldId, data.player.id);
      qc.clear();
      reconnectSocket();
    },
  });
};

// ── Market / trading ─────────────────────────────────────────────────────────

export const useMarket = (villageId: string | null) =>
  useQuery({
    queryKey: ["market", villageId],
    queryFn: () => api<MarketView>(`/villages/${villageId}/market`),
    enabled: !!villageId,
    refetchInterval: 30_000,
  });

export const useMarketOffers = () =>
  useInfiniteQuery({
    queryKey: ["market-offers"],
    queryFn: ({ pageParam }) =>
      api<{ offers: OfferRow[]; nextCursor: string | null }>(
        `/market/offers${pageParam ? `?cursor=${pageParam}` : ""}`,
      ),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor,
  });

const invalidateMarket = (qc: ReturnType<typeof useQueryClient>) => {
  void qc.invalidateQueries({ queryKey: ["market"] });
  void qc.invalidateQueries({ queryKey: ["market-offers"] });
  void qc.invalidateQueries({ queryKey: ["village"] });
  void qc.invalidateQueries({ queryKey: ["villages"] });
};

export const useCreateOffer = (villageId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: {
      offer: { wood: number; clay: number; iron: number };
      ask: { wood: number; clay: number; iron: number };
    }) => api(`/villages/${villageId}/market/offers`, { method: "POST", body: input }),
    onSuccess: () => invalidateMarket(qc),
  });
};

export const useCancelOffer = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (offerId: string) => api(`/market/offers/${offerId}`, { method: "DELETE" }),
    onSuccess: () => invalidateMarket(qc),
  });
};

export const useAcceptOffer = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { offerId: string; villageId: string }) =>
      api(`/market/offers/${input.offerId}/accept`, {
        method: "POST",
        body: { villageId: input.villageId },
      }),
    onSuccess: () => invalidateMarket(qc),
  });
};

export const useSendResources = (villageId: string | null) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { targetVillageId: string; wood: number; clay: number; iron: number }) =>
      api(`/villages/${villageId}/market/send`, { method: "POST", body: input }),
    onSuccess: () => invalidateMarket(qc),
  });
};

// ── Events / world chat / profiles ───────────────────────────────────────────

export const useEvents = () =>
  useQuery({
    queryKey: ["events"],
    queryFn: () => api<{ events: EventRow[] }>("/events"),
    refetchInterval: 60_000,
  });

export const useWorldChat = () =>
  useInfiniteQuery({
    queryKey: ["world-chat"],
    queryFn: ({ pageParam }) =>
      api<{
        messages: Array<{ id: string; body: string; createdAt: string; player: { id: string; name: string } }>;
        nextCursor: string | null;
      }>(`/world-chat${pageParam ? `?cursor=${pageParam}` : ""}`),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor,
    // polling fallback: socket "world:message" is the fast path, but with a
    // dead socket new messages otherwise never appeared until manual refresh
    refetchInterval: 30_000,
  });

export const useSendWorldMessage = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: string) => api("/world-chat", { method: "POST", body: { body } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["world-chat"] }),
  });
};

export const usePlayerProfile = (id: string | null) =>
  useQuery({
    queryKey: ["player-profile", id],
    queryFn: () => api<PublicProfile>(`/players/${id}`),
    enabled: !!id,
  });

export const useShareAttacks = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (share: boolean) =>
      api("/me/share-attacks", { method: "PATCH", body: { shareIncomingAttacks: share } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["me"] }),
  });
};
