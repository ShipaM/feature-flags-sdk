import { isEnabledForUser } from "./hashRollout.js";

// Re-exported so a server can reuse the exact same rollout logic as the SDK.
export { isEnabledForUser };

// One flag exactly as GET /api/v1/flags returns it. */
export type FlagData = { enabled: boolean; rollout: number };

// Valid ONLY if both fields have the exact type and range. Anything else is "broken".
// Broken flags are treated as disabled (fail closed).
function isValidFlag(value: unknown): value is FlagData {
  if (typeof value !== "object" || value === null) return false;
  const f = value as Record<string, unknown>;
  return (
    typeof f.enabled === "boolean" &&
    typeof f.rollout === "number" &&
    Number.isInteger(f.rollout) &&
    f.rollout >= 0 &&
    f.rollout <= 100
  );
}

export type GetFlagsOptions = {
  // Project API key, e.g. "ffk_prod_...". Sent as "Authorization: Bearer <key>".
  apiKey: string;

  // Any stable id of the end user (user id, email...). Decides the rollout bucket.
  userKey: string;

  // Where the feature-flags service lives. Default: the hosted service.
  baseUrl?: string;

  // Give up on the request after this many milliseconds. Default 5000.
  timeoutMs?: number;

  // How long fetched flags are reused. The next getFlags() after that asks the
  // server again (no background polling). Default 60000.
  cacheTtlMs?: number;

  // Called when loading fails. getFlags() itself does not throw for that.
  onError?: (error: unknown) => void;
};

export type FlagsClient = {
  // true if the flag exists, is enabled and the user is inside its rollout.
  isEnabled(flagKey: string): boolean;
};

type Flags = Record<string, FlagData>;
type Snapshot = { data: Flags; etag: string | null };
type Entry = {
  fetchedAt: number;
  pending: Promise<Snapshot> | null; // shared by parallel calls
  last: Snapshot | null; // last successful answer
};

// In-memory cache: one entry per baseUrl + apiKey + timeoutMs.
const cache = new Map<string, Entry>();

// Forget cached flags. The next getFlags() call fetches again.
export function clearCache(): void {
  cache.clear();
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_BASE_URL = "https://feature-flags-saas.vercel.app";

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`Failed to load flags: HTTP ${status}`);
  }
}

async function fetchFlags(
  apiKey: string,
  baseUrl: string,
  timeoutMs: number,
  previous: Snapshot | null,
): Promise<Snapshot> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl}/api/v1/flags`, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(previous?.etag ? { "If-None-Match": previous.etag } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs), // a hanging server must not hang our app
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      throw new Error(`Failed to load flags: timed out after ${timeoutMs} ms`);
    }
    throw err;
  }

  if (res.status === 304 && previous) return previous;
  if (!res.ok) throw new HttpError(res.status);

  const body = (await res.json()) as { flags?: Record<string, FlagData> };

  if (!body || typeof body.flags !== "object" || body.flags === null) {
    throw new Error("Failed to load flags: unexpected response format");
  }

  return { data: body.flags, etag: res.headers.get("etag") };
}

export async function getFlags(options: GetFlagsOptions): Promise<FlagsClient> {
  const {
    apiKey,
    userKey,
    baseUrl = DEFAULT_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    onError,
  } = options;

  if (!apiKey) throw new TypeError("getFlags: apiKey is required");
  if (!userKey) throw new TypeError("getFlags: userKey is required");
  if (!baseUrl) throw new TypeError("getFlags: baseUrl must not be empty");
  // Upper bound: larger delays overflow the timer and fire almost immediately.
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new TypeError("getFlags: timeoutMs must be a positive integer");
  }
  if (!Number.isInteger(cacheTtlMs) || cacheTtlMs < 0) {
    throw new TypeError("getFlags: cacheTtlMs must be a non-negative integer");
  }

  const base = baseUrl.replace(/\/+$/, ""); // "https://x.com/" -> "https://x.com"

  // timeoutMs is part of the key, so every caller gets the timeout it asked for.
  const cacheKey = `${base}|${apiKey}|${timeoutMs}`;

  let entry = cache.get(cacheKey);
  if (!entry) {
    entry = { fetchedAt: 0, pending: null, last: null };
    cache.set(cacheKey, entry);
  }
  const current = entry;
  const fresh = current.last !== null && Date.now() - current.fetchedAt < cacheTtlMs;

  if (!fresh && !current.pending) {
    current.pending = fetchFlags(apiKey, base, timeoutMs, current.last)
      .then((snapshot) => {
        current.last = snapshot;
        current.fetchedAt = Date.now();
        return snapshot;
      })
      .catch((error: unknown) => {
        // A rejected key must not keep serving old flags
        if (error instanceof HttpError && error.status === 401) current.last = null;
        // With old data: wait one TTL before retrying. Without: retry next call
        current.fetchedAt = Date.now();
        throw error;
      })
      .finally(() => {
        current.pending = null;
      });
  }

  let data: Flags = current.last?.data ?? {};
  if (!fresh && current.pending) {
    try {
      data = (await current.pending).data;
    } catch (error) {
      onError?.(error);
      data = current.last?.data ?? {}; // nothing known: every flag is off
    }
  }

  return {
    isEnabled(flagKey) {
      const flag = data[flagKey];
      if (!isValidFlag(flag) || !flag.enabled) return false; // unknown, invalid or switched off
      return isEnabledForUser(userKey, flagKey, flag.rollout);
    },
  };
}
