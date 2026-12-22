import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { IDEMPOTENCY_HEADER, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry, getActionLog, subscribe } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { ActionError } from "./error.js";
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
      const retry = vi.mocked(notifyError).mock.calls[0]?.[0]?.retry;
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
      error: { code: "invalid", final: true },
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("fails a key factory's invalid key as final, offering no Retry", async () => {
    vi.mocked(notifyError).mockClear();
    const outcome = await apiAction<undefined>({
      name: "test.idem_bad_factory",
      request: () => ({ method: "POST", path: "/api/x", body: {} }),
      idempotencyKey: () => "bad",
      retryable: () => true,
      error: "Failed",
    }).dispatch(undefined).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "invalid", final: true } });
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.retry).toBeUndefined();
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

describe("apiAction and the headers the library sets", () => {
  const INVALID = { status: "error", error: { code: "invalid", final: true } };
  const write = (keyed: boolean, headers?: Record<string, string>) =>
    apiAction<undefined>({
      name: "test.library_header",
      request: () => ({ method: "POST", path: "/api/x", body: {}, ...(headers && { headers }) }),
      ...(keyed && { idempotencyKey: true }),
      error: false,
    });

  const NAMES = [IDEMPOTENCY_HEADER, "WIRE-VERSION", "wire-passive", "Account-Expect"];
  const KEY_STATES = [false, true];

  it.each(NAMES.flatMap((name) => KEY_STATES.map((keyed) => [name, keyed] as const)))(
    "fails a spec's %s as invalid, calling no hook and sending nothing (keyed: %s)",
    async (name, keyed) => {
      const hook = vi.fn((headers: Headers) => headers);
      configureApi({ prepareHeaders: hook });
      const outcome = await write(keyed, { [name]: "x" }).dispatch(undefined).outcome;
      expect(outcome).toMatchObject(INVALID);
      expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
      expect(hook).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each(
    NAMES.flatMap((name) =>
      KEY_STATES.flatMap((keyed) =>
        (["sets", "returns"] as const).map((how) => [name, keyed, how] as const),
      ),
    ),
  )(
    "fails a hook result with %s as invalid, sending nothing (keyed: %s, %s)",
    async (name, keyed, how) => {
      configureApi({
        prepareHeaders: (headers) => {
          if (how === "returns") {
            return new Headers({ [name]: "x" });
          }
          headers.set(name, "x");
          return undefined;
        },
      });
      const outcome = await write(keyed).dispatch(undefined).outcome;
      expect(outcome).toMatchObject(INVALID);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  describe("with the result of prepareHeaders", () => {
    let frame: HTMLIFrameElement;
    beforeEach(() => {
      frame = document.createElement("iframe");
      document.body.append(frame);
      mockFetch.mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    });
    afterEach(() => {
      frame.remove();
    });
    const realm = () => frame.contentWindow as unknown as typeof globalThis;
    const sentHeaders = (): Headers => {
      expect(mockFetch).toHaveBeenCalledOnce();
      return mockFetch.mock.calls[0]?.[1]?.headers as Headers;
    };

    it.each([
      ["a Headers", () => new Headers({ "X-From-Hook": "1" })],
      ["another frame's Headers", () => new (realm().Headers)({ "X-From-Hook": "1" })],
    ])("sends %s as it was when the hook gave it", async (_name, make) => {
      configureApi({
        prepareHeaders: () => {
          const h = make();
          queueMicrotask(() => {
            h.set("X-From-Hook", "2");
          });
          return h;
        },
      });
      await write(true).dispatch(undefined).outcome;
      expect(sentHeaders().get("X-From-Hook")).toBe("1");
      expect(sentHeaders().get(IDEMPOTENCY_HEADER)).not.toBeNull();
    });

    it("sends the headers it received when a JavaScript hook returns null", async () => {
      configureApi({
        prepareHeaders: (headers) => {
          headers.set("X-From-Hook", "1");
          queueMicrotask(() => {
            headers.set("X-From-Hook", "2");
          });
          return null as never;
        },
      });
      await write(true).dispatch(undefined).outcome;
      expect(sentHeaders().get("X-From-Hook")).toBe("1");
    });

    it.each([
      [
        "another frame's promise",
        () => realm().Promise.resolve(new Headers({ "X-From-Hook": "1" })),
      ],
      [
        "a thenable",
        () => ({
          then(resolve: (h: Headers) => void) {
            resolve(new Headers({ "X-From-Hook": "1" }));
          },
        }),
      ],
    ])("sends the headers %s settles with", async (_name, result) => {
      configureApi({ prepareHeaders: () => result() as never });
      await write(true).dispatch(undefined).outcome;
      expect(sentHeaders().get("X-From-Hook")).toBe("1");
      expect(sentHeaders().get(IDEMPOTENCY_HEADER)).not.toBeNull();
    });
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
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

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
    "sends nothing when the retry is clicked %s, failing replay_window_ended",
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
      expect(vi.mocked(notifyError).mock.calls[1]?.[0]).toMatchObject({
        words: "Failed",
        error: { code: "replay_window_ended", mayHaveRun: true, final: true },
      });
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
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.error.mayHaveRun).toBe(true);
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

describe("apiAction, a keyed Retry bound to the dispatch it retries", () => {
  const WINDOW = 60_000;
  const WIRE = "0123456789abcdef";
  const T0 = 1_000_000;
  const lost = () => Promise.reject(new TypeError("connection reset"));
  const ok = () =>
    Promise.resolve(
      new Response("{}", {
        status: 200,
        headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
      }),
    );
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;
  const noticeOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0];
  const save = (over: Record<string, unknown> = {}) =>
    apiAction<string, unknown, string>({
      name: "test.idem_bound",
      request: (id) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: {},
        replay: { windowMs: WINDOW },
      }),
      idempotencyKey: true,
      retryable: () => true,
      error: "Failed",
      ...over,
    });
  // Read when sent: `new Response` copies a byte body synchronously.
  const bytesOf = (sent: Promise<ArrayBuffer>[]) =>
    Promise.all(sent.map(async (b) => [...new Uint8Array(await b)]));

  beforeEach(() => {
    vi.mocked(notifyError).mockClear();
  });

  it("resends a lost write under its own key when prepareHeaders returns one shared Headers", async () => {
    const shared = new Headers();
    const keys: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>((_url, init) => {
      keys.push(new Headers(init?.headers).get(IDEMPOTENCY_HEADER));
      return keys.length === 1 ? lost() : ok();
    });
    configureApi({ fetchFn, prepareHeaders: () => shared });
    const action = save();
    await action.dispatch("a").outcome;
    await action.dispatch("b").outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(3);
    });
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
  });

  it("resends the bytes of the dispatch when its rawBody is changed after it", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const sent: Promise<ArrayBuffer>[] = [];
    const fetchFn = vi.fn<typeof fetch>((_url, init) => {
      sent.push(new Response(init?.body).arrayBuffer());
      return sent.length === 1 ? lost() : ok();
    });
    configureApi({ fetchFn });
    const spec = {
      method: "POST" as const,
      path: "/api/x",
      rawBody: bytes,
      replay: { windowMs: WINDOW },
    };
    await save({ request: () => spec }).dispatch("a").outcome;
    bytes[0] = 9;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(await bytesOf(sent)).toEqual([
      [1, 2, 3],
      [1, 2, 3],
    ]);
  });

  it("sends exactly a subarray rawBody's bytes, as they were at dispatch, on every send", async () => {
    const big = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const sent: Promise<ArrayBuffer>[] = [];
    const fetchFn = vi.fn<typeof fetch>((_url, init) => {
      sent.push(new Response(init?.body).arrayBuffer());
      if (sent.length === 1) {
        big[2] = 99;
        return lost();
      }
      return ok();
    });
    configureApi({ fetchFn });
    const spec = {
      method: "POST" as const,
      path: "/api/x",
      rawBody: big.subarray(2, 5),
      replay: { windowMs: WINDOW },
    };
    await save({ request: () => spec }).dispatch("a").outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(await bytesOf(sent)).toEqual([
      [2, 3, 4],
      [2, 3, 4],
    ]);
  });

  it("keeps a lost write's uncertainty through a Retry refused before the key lookup", async () => {
    let calls = 0;
    const fetchFn = vi.fn<typeof fetch>(() => {
      calls += 1;
      return calls === 1
        ? lost()
        : Promise.resolve(
            new Response(
              JSON.stringify({
                error: "e",
                code: "maintenance",
                message: "m",
                remediation: "r",
                request_id: "q",
              }),
              {
                status: 503,
                headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
              },
            ),
          );
    });
    configureApi({ fetchFn, wireVersion: WIRE });
    const rollback = vi.fn();
    const onError = vi.fn();
    const spec = {
      method: "POST" as const,
      path: "/api/notes",
      body: {},
      replay: { windowMs: WINDOW },
      noEffect: ["maintenance"],
      preLookup: ["maintenance"],
    };
    await save({ request: () => spec, optimistic: () => "op", rollback, onError }).dispatch("a")
      .outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(onError.mock.calls[1]?.[0]).toMatchObject({ code: "maintenance", mayHaveRun: true });
    expect(noticeOf(1)?.error.mayHaveRun).toBe(true);
    expect(rollback).not.toHaveBeenCalled();
    expect(retryOf(1)).toBeDefined();
  });

  it("delivers a lost reply that lands after its window as final, to a joiner and onError too", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(T0);
    const fetchFn = vi.fn<typeof fetch>(() => {
      now.mockReturnValue(T0 + WINDOW);
      return lost();
    });
    configureApi({ fetchFn });
    const onError = vi.fn();
    const action = save({ dedupe: true, onError });
    const leader = action.dispatch("a");
    const joiner = action.dispatch("a");
    const outcomes = await Promise.all([leader.outcome, joiner.outcome]);
    for (const outcome of outcomes) {
      expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true, final: true } });
      expect(outcome.status === "error" && outcome.error).toBeInstanceOf(ActionError);
    }
    expect(onError).toHaveBeenCalledTimes(2);
    for (const [err] of onError.mock.calls) {
      expect(err).toMatchObject({ mayHaveRun: true, final: true });
      expect(err).toBeInstanceOf(ActionError);
    }
    expect(retryOf(0)).toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("gives the Retry its deadline, and a click at it sends nothing and applies no optimistic state", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(T0);
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const optimistic = vi.fn(() => "op");
    await save({ optimistic }).dispatch("a").outcome;
    expect(retryOf(0)?.until).toBe(T0 + WINDOW);
    now.mockReturnValue(T0 + WINDOW);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(optimistic).toHaveBeenCalledTimes(1);
    expect(noticeOf(1)).toMatchObject({
      words: "Failed",
      error: { code: "replay_window_ended", mayHaveRun: true, final: true },
    });
    expect(retryOf(1)).toBeUndefined();
  });

  it("keeps a Retry's uncertainty and deadline when its optimistic update would throw on the click", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(T0);
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    let applied = 0;
    const optimistic = () => {
      applied += 1;
      if (applied > 1) {
        throw new Error("already applied");
      }
      return "op";
    };
    await save({ optimistic }).dispatch("a").outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(retryOf(1)?.until).toBe(T0 + WINDOW);
    now.mockReturnValue(T0 + WINDOW);
    retryOf(1)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(3);
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(retryOf(2)).toBeUndefined();
  });

  it("sends nothing when the click reaches the send at its deadline", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(T0);
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    await save().dispatch("a").outcome;
    // The resend is recorded pending just before its send; a slow listener carries it past the deadline.
    const off = subscribe((instance) => {
      if (instance.status === "pending") {
        now.mockReturnValue(T0 + WINDOW);
      }
    });
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    off();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(noticeOf(1)).toMatchObject({
      words: "Failed",
      error: { code: "replay_window_ended", mayHaveRun: true, final: true },
    });
    expect(retryOf(1)).toBeUndefined();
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
