import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { IDEMPOTENCY_HEADER, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry, getActionLog } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { notifyError } from "./notifier.js";
import { keyedRow } from "../fetch/test-helpers/keyed-row.js";

const mockFetch = vi.fn();

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});

afterEach(() => {
  _resetApiConfigForTest();
  vi.restoreAllMocks();
});

describe("apiAction — idempotency key", () => {
  it("sends Idempotency-Key header when idempotencyKey: true", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const action = apiAction<{ id: string }>({
      name: "test.idem",
      request: ({ id }) => ({ method: "POST", path: `/api/${id}`, body: { x: 1 } }),
      idempotencyKey: true,
      error: "Failed",
    });
    await action.dispatch({ id: "abc" });
    const [, opts] = mockFetch.mock.calls[0]!;
    const idemKey = (opts.headers as Headers).get(IDEMPOTENCY_HEADER);
    // RFC 9651 String around a canonical UUIDv4, the form httpwire accepts.
    expect(idemKey).toMatch(
      /^"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"$/,
    );
  });

  it("does NOT send Idempotency-Key when not configured", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const action = apiAction<undefined>({
      name: "test.no_idem",
      request: () => ({ method: "POST", path: "/api/x", body: {} }),
      error: "Failed",
    });
    await action.dispatch(undefined);
    const [, opts] = mockFetch.mock.calls[0]!;
    expect((opts.headers as Headers).get(IDEMPOTENCY_HEADER)).toBeNull();
  });

  it("idempotencyKey function receives args", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const action = apiAction<{ id: string }>({
      name: "test.idem_fn",
      request: ({ id }) => ({ method: "POST", path: `/api/${id}`, body: {} }),
      idempotencyKey: (args) => `custom-${args.id}-0123456789abcdef`,
      error: "Failed",
    });
    await action.dispatch({ id: "xyz" });
    const [, opts] = mockFetch.mock.calls[0]!;
    expect((opts.headers as Headers).get(IDEMPOTENCY_HEADER)).toBe('"custom-xyz-0123456789abcdef"');
  });

  it.each([
    ["a minted key", false],
    ["a key function's key", true],
  ] as const)(
    "resends %s unchanged when the error notification's retry is clicked",
    async (_name, fromFunction) => {
      let n = 0;
      // A new key per call, so the retry must carry the failed dispatch's key to send `k-1` again.
      const idempotencyKey = fromFunction ? () => `key-${String(++n)}-0123456789abcdef` : true;
      vi.mocked(notifyError).mockClear();
      mockFetch
        .mockRejectedValueOnce(new TypeError("connection reset"))
        .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
      const action = apiAction<{ id: string }>({
        name: "test.idem_retry_button",
        request: ({ id }) => ({
          method: "POST",
          path: `/api/${id}`,
          body: {},
          replay: { windowMs: 60_000 },
        }),
        idempotencyKey,
        retryable: () => true,
        error: "Failed",
      });
      await action.dispatch({ id: "a" });
      const retry = vi.mocked(notifyError).mock.calls[0]?.[1];
      expect(retry).toBeDefined();
      retry?.onClick();
      await vi.waitFor(() => {
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });
      const keys = mockFetch.mock.calls.map(([, opts]) =>
        (opts.headers as Headers).get(IDEMPOTENCY_HEADER),
      );
      expect(keys[0]).not.toBeNull();
      expect(keys[1]).toBe(keys[0]);
      if (fromFunction) {
        expect(keys[0]).toBe('"key-1-0123456789abcdef"');
      }
    },
  );

  it.each([
    ["too short", "custom-xyz"],
    ["with a quote and a backslash", 'a"b\\c-0123456789abcdefgh'],
    ["outside printable ASCII", "clé-0123456789abcdefghij"],
    ["too long", "k".repeat(256)],
  ])("fails a key %s, outside httpwire's grammar, as invalid, sending nothing", async (_n, key) => {
    const action = apiAction<undefined>({
      name: "test.idem_grammar",
      request: () => ({ method: "POST", path: "/api/x", body: {} }),
      idempotencyKey: () => key,
      error: false,
    });
    const handle = action.dispatch(undefined);
    await expect(handle.outcome).resolves.toMatchObject({
      status: "error",
      error: { code: "invalid" },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("leaves an unkeyed write that may have run not final", async () => {
    mockFetch.mockRejectedValue(new TypeError("connection reset"));
    const outcome = await apiAction<undefined>({
      name: "test.unkeyed_no_window",
      request: () => ({ method: "POST", path: "/api/notes", body: {} }),
      retryable: () => true,
      error: false,
    }).dispatch(undefined).outcome;
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBe(true);
    expect(outcome.status === "error" && outcome.error.final).toBeUndefined();
  });
});

describe("apiAction over a Keyed row", () => {
  const WINDOW = 90_000;
  const WIRE = "0123456789abcdef";
  const keyedWrite = () =>
    apiAction<undefined>({
      name: "test.idem_keyed_row",
      request: () => ({
        method: "POST",
        path: "/api/notes",
        body: {},
        replay: { windowMs: WINDOW },
      }),
      idempotencyKey: true,
      retryable: () => true,
      error: "Failed",
    });
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[1];

  it("replays a lost reply when the retry is clicked within the window", async () => {
    vi.mocked(notifyError).mockClear();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const row = keyedRow({ windowMs: WINDOW, loseFirstReply: true });
    vi.stubGlobal("fetch", row.fetchFn);
    await keyedWrite().dispatch(undefined);
    now.mockReturnValue(1_000_000 + WINDOW - 1);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(row.keys).toHaveLength(2);
    });
    expect(row.runs()).toBe(1);
    expect(row.keys[1]).toBe(row.keys[0]);
  });

  it.each([
    ["at the window's end", WINDOW],
    ["long after it", 10 * WINDOW],
  ])(
    "sends nothing when the retry is clicked %s, reporting it may already be saved",
    async (_name, later) => {
      vi.mocked(notifyError).mockClear();
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      const row = keyedRow({ windowMs: WINDOW, loseFirstReply: true });
      vi.stubGlobal("fetch", row.fetchFn);
      await keyedWrite().dispatch(undefined);
      now.mockReturnValue(1_000_000 + later);
      retryOf(0)?.onClick();
      await vi.waitFor(() => {
        expect(notifyError).toHaveBeenCalledTimes(2);
      });
      expect(row.keys).toHaveLength(1);
      expect(row.runs()).toBe(1);
      expect(vi.mocked(notifyError).mock.calls[1]?.[0]).toBe(
        "Failed: it may already be saved; check before sending it again",
      );
      expect(retryOf(1)).toBeUndefined();
    },
  );

  it.each([
    ["a plain API", undefined],
    ["an httpwire API", WIRE],
  ])("offers no Retry on a keyed write to %s whose spec gives no window", async (_n, wire) => {
    vi.mocked(notifyError).mockClear();
    const wired = wire === undefined ? {} : { wireVersion: wire };
    const row = keyedRow({ windowMs: WINDOW, loseFirstReply: true, ...wired });
    configureApi({ fetchFn: row.fetchFn, ...wired });
    const outcome = await apiAction<undefined>({
      name: "test.idem_no_window",
      request: () => ({ method: "POST", path: "/api/notes", body: {} }),
      idempotencyKey: true,
      retryable: () => true,
      error: "Failed",
    }).dispatch(undefined).outcome;
    expect(outcome.status === "error" && outcome.error.final).toBe(true);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]).toMatch(
      /: it may already be saved; check before sending it again$/,
    );
    expect(retryOf(0)).toBeUndefined();
    expect(row.keys).toHaveLength(1);
  });

  it.each([0, -1, 1.5])("fails a replay window of %s as invalid, sending nothing", async (w) => {
    const action = apiAction<undefined>({
      name: "test.idem_bad_window",
      request: () => ({ method: "POST", path: "/api/x", body: {}, replay: { windowMs: w } }),
      idempotencyKey: true,
      error: false,
    });
    await expect(action.dispatch(undefined).outcome).resolves.toMatchObject({
      status: "error",
      error: { code: "invalid" },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("apiAction — response edge cases", () => {
  it("handles empty body on DELETE gracefully", async () => {
    mockFetch.mockResolvedValue(new Response("", { status: 200 }));
    const action = apiAction<undefined>({
      name: "test.empty_delete",
      request: () => ({ method: "DELETE", path: "/api/item/1" }),
      error: "Failed",
    });
    const result = await action.dispatch(undefined);
    expect(result).toBeUndefined();
    expect(getActionLog()[0]?.status).toBe("success");
  });

  it("throws ActionError on non-JSON response body", async () => {
    mockFetch.mockResolvedValue(
      new Response("<html>error</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      }),
    );
    const action = apiAction<undefined>({
      name: "test.bad_json",
      request: () => ({ method: "GET", path: "/api/broken" }),
      error: "Parse failed",
    });
    const result = await action.dispatch(undefined);
    expect(result).toBeNull();
    expect(getActionLog()[0]?.status).toBe("error");
    expect(getActionLog()[0]?.error?.message).toContain("response not JSON");
  });

  it("falls back to HTTP status string when error body is not JSON", async () => {
    mockFetch.mockResolvedValue(new Response("plain text error", { status: 502 }));
    const action = apiAction<undefined>({
      name: "test.non_json_err",
      request: () => ({ method: "GET", path: "/api/down" }),
      error: "Server error",
    });
    const result = await action.dispatch(undefined);
    expect(result).toBeNull();
    expect(getActionLog()[0]?.error?.message).toBe("HTTP 502");
    expect(getActionLog()[0]?.error?.status).toBe(502);
  });

  it("GET request does not send Content-Type or body", async () => {
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ v: 1 }), { status: 200 }));
    const action = apiAction<undefined>({
      name: "test.get_clean",
      request: () => ({ method: "GET", path: "/api/data" }),
      error: "Failed",
    });
    await action.dispatch(undefined);
    const [, opts] = mockFetch.mock.calls[0]!;
    expect(opts.body).toBeUndefined();
    expect((opts.headers as Headers).get("Content-Type")).toBeNull();
  });
});

describe("apiAction — error code propagation", () => {
  it("propagates code from JSON error body to ActionError", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "rate limited", code: "rate_limit" }), { status: 429 }),
    );
    const action = apiAction<undefined>({
      name: "test.code_prop",
      request: () => ({ method: "POST", path: "/api/limited", body: {} }),
      error: false,
    });
    await action.dispatch(undefined);
    const entry = getActionLog()[0]!;
    expect(entry.status).toBe("error");
    expect(entry.error?.message).toBe("rate limited");
    expect(entry.error?.status).toBe(429);
    expect(entry.error?.code).toBe("rate_limit");
  });

  it("omits code when error body has no code field", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "not found" }), { status: 404 }),
    );
    const action = apiAction<undefined>({
      name: "test.no_code",
      request: () => ({ method: "GET", path: "/api/missing" }),
      error: false,
    });
    await action.dispatch(undefined);
    const entry = getActionLog()[0]!;
    expect(entry.error?.message).toBe("not found");
    expect(entry.error?.code).toBeUndefined();
  });
});
