import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCache, getFlags } from "./index.js";
import { getBucket } from "./hashRollout.js";

const API_KEY = "ffk_prod_test";
const BASE_URL = "http://flags.test";

function mockFetch() {
  const fn = vi.fn(async (_url: string, _init?: RequestInit) =>
    Response.json({
      flags: {
        "new-checkout": { enabled: true, rollout: 50 },
        "dark-mode": { enabled: true, rollout: 100 },
        "off-flag": { enabled: false, rollout: 100 },
      },
    }),
  );
  vi.stubGlobal("fetch", fn);
  return fn;
}

beforeEach(() => {
  clearCache();
  vi.unstubAllGlobals();
});

describe("getFlags", () => {
  it("sends a Bearer Authorization header to /api/v1/flags", async () => {
    const fetchMock = mockFetch();
    await getFlags({ apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://flags.test/api/v1/flags");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${API_KEY}`,
    );
  });

  it("matches the server logic (golden bucket 43 for user-1/new-checkout)", async () => {
    mockFetch();
    expect(getBucket("user-1", "new-checkout")).toBe(43);
    const flags = await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
    });
    expect(flags.isEnabled("new-checkout")).toBe(true); // 43 < 50
  });

  it("isEnabled is stable and makes no extra requests", async () => {
    const fetchMock = mockFetch();
    const flags = await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
    });
    const first = flags.isEnabled("new-checkout");
    for (let i = 0; i < 10; i++) {
      expect(flags.isEnabled("new-checkout")).toBe(first);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("caches flags between getFlags calls", async () => {
    const fetchMock = mockFetch();
    const opts = { apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL };
    await getFlags(opts);
    const flags = await getFlags({ ...opts, userKey: "user-2" });
    expect(flags.isEnabled("dark-mode")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("parallel getFlags calls share one request", async () => {
    const fetchMock = mockFetch();
    const opts = { apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL };
    await Promise.all([getFlags(opts), getFlags(opts), getFlags(opts)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns false for disabled and unknown flags", async () => {
    mockFetch();
    const flags = await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
    });
    expect(flags.isEnabled("off-flag")).toBe(false);
    expect(flags.isEnabled("does-not-exist")).toBe(false);
  });

  it("does not cache a failed request", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("boom", { status: 500 }))
      .mockResolvedValueOnce(
        Response.json({
          flags: { "dark-mode": { enabled: true, rollout: 100 } },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const opts = { apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL };
    const onError = vi.fn();
    const off = await getFlags({ ...opts, onError });
    expect(off.isEnabled("dark-mode")).toBe(false);
    expect(onError.mock.calls[0][0].message).toContain("HTTP 500");
    const flags = await getFlags(opts);
    expect(flags.isEnabled("dark-mode")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("turns everything off on a malformed response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ nope: true })),
    );
    const onError = vi.fn();
    const flags = await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
      onError,
    });
    expect(flags.isEnabled("dark-mode")).toBe(false);
    expect(onError.mock.calls[0][0].message).toContain("unexpected response format");
  });

  it("strips a trailing slash from baseUrl", async () => {
    const fetchMock = mockFetch();
    await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: `${BASE_URL}/`,
    });
    expect(fetchMock.mock.calls[0][0]).toBe("http://flags.test/api/v1/flags");
  });
});

describe("fail closed: invalid flag data is treated as disabled", () => {
  const bad: Record<string, unknown> = {
    "string-false": { enabled: "false", rollout: 100 },
    "string-true": { enabled: "true", rollout: 100 },
    "rollout-150": { enabled: true, rollout: 150 },
    "rollout-negative": { enabled: true, rollout: -5 },
    "rollout-float": { enabled: true, rollout: 99.5 },
    "rollout-string": { enabled: true, rollout: "100" },
    "rollout-missing": { enabled: true },
    "null-entry": null,
    "string-entry": "oops",
  };
  const load = async (flags: Record<string, unknown>) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ flags })),
    );
    return getFlags({ apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL });
  };

  it.each(Object.keys(bad))("%s -> false", async (key) => {
    const flags = await load(bad);
    expect(flags.isEnabled(key)).toBe(false);
  });
  it("a valid flag next to invalid ones still works", async () => {
    const flags = await load({ ...bad, ok: { enabled: true, rollout: 100 } });
    expect(flags.isEnabled("ok")).toBe(true);
  });
});

describe("request timeout", () => {
  it("gives up after timeoutMs, and does not cache the failure", async () => {
    const hanging = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    );
    vi.stubGlobal("fetch", hanging);
    const onError = vi.fn();
    await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
      timeoutMs: 50,
      onError,
    });
    expect(onError.mock.calls[0][0].message).toBe(
      "Failed to load flags: timed out after 50 ms",
    );
    // next call tries again (a failed request is never cached)
    mockFetch();
    const flags = await getFlags({
      apiKey: API_KEY,
      userKey: "user-1",
      baseUrl: BASE_URL,
    });
    expect(flags.isEnabled("dark-mode")).toBe(true);
  });

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])(
    "rejects timeoutMs = %s with a TypeError",
    async (timeoutMs) => {
      mockFetch();
      await expect(
        getFlags({ apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL, timeoutMs }),
      ).rejects.toThrow(TypeError);
    },
  );
});

describe("cache TTL (kill switch)", () => {
  const opts = { apiKey: API_KEY, userKey: "user-1", baseUrl: BASE_URL };
  const on = (enabled: boolean) =>
    Response.json(
      { flags: { kill: { enabled, rollout: 100 } } },
      { headers: { etag: `"${enabled}"` } },
    );
  const setup = (...answers: Response[]) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => answers.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    return { fetchMock, later: () => (now += 60_000) };
  };
  afterEach(() => vi.restoreAllMocks());

  it("sees a switched off flag after the TTL", async () => {
    const { later } = setup(on(true), on(false));
    expect((await getFlags(opts)).isEnabled("kill")).toBe(true);
    later();
    expect((await getFlags(opts)).isEnabled("kill")).toBe(false);
  });

  it("sends If-None-Match and keeps data on 304", async () => {
    const { fetchMock, later } = setup(on(true), new Response(null, { status: 304 }));
    await getFlags(opts);
    later();
    expect((await getFlags(opts)).isEnabled("kill")).toBe(true);
    expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({ "If-None-Match": '"true"' });
  });

  it("keeps the last data when a refresh fails", async () => {
    const { later } = setup(on(true), new Response("x", { status: 503 }));
    await getFlags(opts);
    later();
    expect((await getFlags(opts)).isEnabled("kill")).toBe(true);
  });

  it("drops the data when the key is rejected", async () => {
    const { later } = setup(on(true), new Response("x", { status: 401 }));
    await getFlags(opts);
    later();
    expect((await getFlags(opts)).isEnabled("kill")).toBe(false);
  });
});
