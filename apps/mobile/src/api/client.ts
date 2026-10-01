import { useSession } from "../stores/session";
import { API_URL } from "./config";
import { noteServerDate } from "./clock";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

let refreshing: { generation: number; promise: Promise<boolean> } | null = null;

async function fetchWithTimeout(url: string, init: RequestInit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  catch (err) {
    if (controller.signal.aborted) throw new ApiError(0, "TIMEOUT", "The request timed out. Check your connection and refresh the screen before trying the action again.");
    throw err;
  } finally { clearTimeout(timer); }
}

export async function tryRefresh(): Promise<boolean> {
  const { refreshToken, generation, setTokens, logout } = useSession.getState();
  if (!refreshToken) return false;
  if (!refreshing || refreshing.generation !== generation) {
    const current = () => useSession.getState().generation === generation && useSession.getState().refreshToken === refreshToken;
    const promise = (async () => {
      try {
        const res = await fetchWithTimeout(`${API_URL}/auth/refresh`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ refreshToken }),
        });
        if (!res.ok) {
          // only a genuinely rejected token ends the session; on 429/5xx keep
          // the tokens and let the caller surface the error
          if (current() && (res.status === 401 || res.status === 403)) await logout();
          return false;
        }
        const body = await res.json();
        if (typeof body.accessToken !== "string" || typeof body.refreshToken !== "string") return false;
        if (!current()) return false;
        await setTokens(body.accessToken, body.refreshToken, undefined, generation);
        return useSession.getState().generation === generation;
      } catch {
        return false;
      } finally {
        if (refreshing?.generation === generation) refreshing = null;
      }
    })();
    refreshing = { generation, promise };
  }
  return refreshing.promise;
}

export async function api<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; retry?: boolean } = {},
): Promise<T> {
  const { accessToken, worldId, generation } = useSession.getState();
  const sentAt = Date.now();
  const res = await fetchWithTimeout(`${API_URL}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
      ...(worldId ? { "x-world-id": worldId } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  // round-trip lets the clock module compensate the Date header for latency
  noteServerDate(res.headers.get("date"), Date.now() - sentAt);
  if (useSession.getState().generation !== generation || useSession.getState().worldId !== worldId) {
    throw new ApiError(409, "SESSION_CHANGED", "Your account or world changed. Please try again.");
  }
  if (res.status === 401 && options.retry !== false) {
    const ok = await tryRefresh();
    if (ok && useSession.getState().generation === generation) return api<T>(path, { ...options, retry: false });
  }
  if (!res.ok) {
    let code = "HTTP_ERROR";
    let message = `Request failed (${res.status})`;
    try {
      const body = await res.json();
      code = body.code ?? code;
      message = body.message ?? message;
    } catch {
      // non-JSON error body
    }
    throw new ApiError(res.status, code, message);
  }
  return res.status === 204 ? undefined as T : (await res.json()) as T;
}

export { API_URL };
