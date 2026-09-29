import { useQuery } from "@tanstack/react-query";
import type {
  BotBehavior,
  BotConfig,
  BotConfigPatch,
  BotMechanics,
  BotWorldPolicy,
  EffectiveBotConfig,
} from "@warband/shared";
import { api, ApiError } from "./client";
import { useSession } from "../stores/session";

export type BotStatus = "ACTIVE" | "PAUSED" | "RETIRED" | "DEFEATED" | "ERROR" | "REMOVED";
export interface BotAssignment {
  config?: BotConfigPatch;
  behaviorProfileId?: string | null;
  ruleProfileId?: string | null;
  cohortId?: string | null;
}
export interface AdminBot extends BotAssignment {
  id: string;
  playerId: string;
  worldId: string;
  status: BotStatus;
  seed: string;
  config: BotConfigPatch;
  effectiveConfig: BotConfig;
  configVersion: number;
  decisionSequence: number;
  nextDecisionAt: string;
  lastDecisionAt: string | null;
  failureCount: number;
  lastError: string | null;
  state: Record<string, unknown>;
  player?: { name: string; points: number; _count: { villages: number } };
}
export interface BotProfile {
  id: string;
  name: string;
  kind: "BEHAVIOR" | "RULES";
  version: number;
  config: BotConfigPatch;
  previousVersionId: string | null;
  createdAt: string;
}
export interface BotCohort {
  id: string;
  name: string;
  worldId: string;
  config: BotConfigPatch;
  revision?: string;
}
export interface WorldBotSettings {
  enabled: boolean;
  defaults: BotConfigPatch;
  policy: BotWorldPolicy;
  defeatPolicy: "defeated" | "respawn";
  humanOptInPlayerIds: string[];
}
export interface BotCatalog {
  archetypes: Record<string, BotBehavior>;
  rulePresets: Record<string, BotConfigPatch>;
  mechanics: Record<
    keyof BotMechanics,
    {
      min: number;
      max: number;
      baseline: number | null;
      integer?: boolean;
      nullable?: boolean;
    }
  >;
  defaults: BotConfig;
  unsupported?: string[];
}
export interface BotDetail {
  bot: AdminBot;
  effective: EffectiveBotConfig;
  recentActions: Array<{
    id: string;
    kind: string;
    status: string;
    reason: string | null;
    createdAt: string;
    payload: unknown;
    result: unknown;
    configVersion: number;
  }>;
  campaigns: Array<{
    id: string;
    targetVillageId: string;
    state: string;
    commitments: unknown;
    updatedAt: string;
  }>;
}
export interface BotOperations {
  observedAt: string;
  worldId: string;
  controllers: {
    byStatus: Partial<Record<BotStatus, number>>;
    due: number;
    oldestDueAt: string | null;
    dueLagMs: number | null;
    failingControllers: number;
    consecutiveFailedDecisions: number;
  };
  rejections: {
    since: string;
    count: number;
    recent: Array<{ id: string; botId: string; kind: string; createdAt: string }>;
  };
  infrastructure: {
    scope: "global";
    queues: Record<"bot" | "game", { available: boolean; counts: Record<string, number> | null }>;
    outbox: { pending: number; oldestAvailableAt: string | null; lagMs: number | null; pendingWithErrors: number };
  };
  retention: { actionDays: number; completedOutboxDays: number; maxBatch: number };
}
const query = (values: Record<string, string | number | undefined>) =>
  Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
    .join("&");
export const adminApi = {
  session: () => api<{ role: "ADMIN"; userId: string }>("/admin/session"),
  catalog: () => api<BotCatalog>("/admin/bots/catalog"),
  global: () => api<{ enabled: boolean }>("/admin/bots/global"),
  operations: (worldId: string) =>
    api<BotOperations>(`/admin/bot-ops?${query({ worldId })}`),
  world: (worldId: string) =>
    api<{ worldId: string; settings: WorldBotSettings; revision: string }>(
      `/admin/worlds/${worldId}/bots`,
    ),
  bots: (worldId: string, offset = 0, status?: string) =>
    api<{ bots: AdminBot[]; total: number }>(
      `/admin/bots?${query({ worldId, offset, limit: 50, status })}`,
    ),
  bot: (worldId: string, id: string) =>
    api<BotDetail>(`/admin/bots/${id}?${query({ worldId })}`),
  profiles: (offset = 0) =>
    api<{ profiles: BotProfile[]; total: number }>(
      `/admin/bot-profiles?${query({ offset, limit: 100 })}`,
    ),
  versions: (id: string, offset = 0) =>
    api<{ profiles: BotProfile[]; total: number }>(
      `/admin/bot-profiles/${id}/versions?${query({ offset, limit: 100 })}`,
    ),
  cohorts: (worldId: string, offset = 0) =>
    api<{ cohorts: BotCohort[]; total: number }>(
      `/admin/bot-cohorts?${query({ worldId, offset, limit: 100 })}`,
    ),
  write: <T = unknown>(path: string, body: unknown, method = "POST") =>
    api<T>(path, { method, body }),
};

/** Alliance membership roles from /me are deliberately never used for admin access. */
export function useAdminSession() {
  const accessToken = useSession((state) => state.accessToken);
  return useQuery({
    queryKey: ["admin", "session", accessToken],
    queryFn: adminApi.session,
    enabled: !!accessToken,
    retry: false,
    staleTime: 60_000,
  });
}
export function adminError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 401)
      return "Your session expired. Sign in again to continue.";
    if (error.status === 403)
      return "This account does not have administrator access.";
    if (error.status === 409 || error.code === "CONFIG_CONFLICT")
      return `${error.message} Refresh this view, review the latest values, and preview again.`;
    return `${error.message} (${error.code})`;
  }
  return error instanceof Error
    ? error.message
    : "The request failed. Check your connection and retry.";
}
