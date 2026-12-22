import type { AuthUser, BallItem, MatchSnapshot } from "./types";

const TOKEN_KEY = "krikbuzz_token";
const USER_KEY = "krikbuzz_user";
const OFFLINE_CACHE_KEY = "krikbuzz_offline_cache";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function getSavedToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getSavedUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function saveAuth(token: string, user: AuthUser) {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
}

// Offline PWA cache: stores latest scoreboard + recent 20 balls
export function saveOfflineSnapshot(snapshot: MatchSnapshot | null, balls: BallItem[]) {
  try {
    localStorage.setItem(
      OFFLINE_CACHE_KEY,
      JSON.stringify({
        snapshot,
        balls: balls.slice(0, 20),
        savedAt: new Date().toISOString(),
      })
    );
  } catch {
    // Ignore storage quota issues
  }
}

export function loadOfflineSnapshot(): {
  snapshot: MatchSnapshot | null;
  balls: BallItem[];
  savedAt: string | null;
} {
  try {
    const raw = localStorage.getItem(OFFLINE_CACHE_KEY);
    if (!raw) return { snapshot: null, balls: [], savedAt: null };
    return JSON.parse(raw);
  } catch {
    return { snapshot: null, balls: [], savedAt: null };
  }
}

// Works automatically in local dev (ws://) AND live HTTPS deploy (wss://)
export function buildWsUrl(matchId: string, sinceSeq?: number): string {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const base = `${protocol}//${window.location.host}/ws?matchId=${encodeURIComponent(matchId)}`;
  if (typeof sinceSeq === "number" && sinceSeq > 0) {
    return `${base}&since=${sinceSeq}`;
  }
  return base;
}

// Safely normalize balls whether they come from HTTP snake_case or WS camelCase
export function normalizeBall(raw: Record<string, any>): BallItem {
  return {
    seq: Number(raw.seq),
    cycle: Number(raw.cycle ?? 1),
    innings: Number(raw.innings ?? 1),
    over: Number(raw.over ?? raw.over_num ?? 1),
    ballInOver: Number(raw.ballInOver ?? raw.ball_in_over ?? 1),
    batsman: String(raw.batsman ?? ""),
    bowler: String(raw.bowler ?? ""),
    runs: Number(raw.runs ?? 0),
    extras: Number(raw.extras ?? 0),
    extraType: (raw.extraType ?? raw.extra_type ?? null) as string | null,
    isLegal: Boolean(raw.isLegal ?? raw.is_legal ?? true),
    isWicket: Boolean(raw.isWicket ?? raw.is_wicket ?? false),
    wicketType: (raw.wicketType ?? raw.wicket_type ?? null) as string | null,
    commentary: (raw.commentary ?? null) as string | null,
  };
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const token = getSavedToken();
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(path, { ...options, headers });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (!res.ok) {
    const msg = body?.error || body?.reason || `Request failed (${res.status})`;
    throw new ApiError(res.status, msg);
  }

  return body as T;
}