import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi, type ApiErrorInfo } from "./api.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { IDEMPOTENCY_HEADER, _resetForTest as resetDefine } from "./define.js";
import { retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import { isPending, _resetForTest as resetRegistry } from "./registry.js";
import { RETRY_STANDARD } from "./types.js";

const WIRE = "0123456789abcdef";
const WINDOW = 60_000;
const UUID = /^"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"$/;

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.mocked(notifyError).mockClear();
});

afterEach(() => {
  _resetApiConfigForTest();
  vi.restoreAllMocks();
});

const lost = () => Promise.reject(new TypeError("connection reset"));
const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
    }),
  );
const keyOf = (init: RequestInit | undefined) => new Headers(init?.headers).get(IDEMPOTENCY_HEADER);
const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;
const noticeOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0];

const write = (over: Record<string, unknown> = {}) =>
  apiAction<string, unknown, string>({
    name: "test.may_have_run",
    request: (id) => ({
      method: "POST",
      path: `/api/notes/${id}`,
      body: { text: "t" },
      replay: { windowMs: WINDOW },
    }),
    idempotencyKey: true,
    retryable: retryNetwork,
    retry: RETRY_STANDARD,
    networkMode: "always",
    error: "Save failed",
    ...over,
  });

describe("apiAction, a write whose reply is lost", () => {
  it("with no automatic retry, keeps its optimistic state, and Retry resends its key", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const outcome = await write({ optimistic: () => "op", rollback, retry: undefined }).dispatch(
      "n1",
    ).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "network", status: 0, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
    expect(noticeOf(0)).toMatchObject({
      words: "Save failed",
      error: { message: "connection reset", mayHaveRun: true },
    });
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(keyOf(fetchFn.mock.calls[1]?.[1])).toBe(keyOf(fetchFn.mock.calls[0]?.[1]));
  });

  it("without a key offers no Retry", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    await write({ idempotencyKey: undefined }).dispatch("n1").outcome;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("unkeyed, is sent once when its error body is cut off", async () => {
    const cut = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"code":'));
        c.error(new TypeError("cut"));
      },
    });
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(new Response(cut, { status: 503 })));
    configureApi({ fetchFn });
    const outcome = await write({ idempotencyKey: undefined }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 503, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("unkeyed, is sent once on a malformed 503 body, which a gateway sends after a commit", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("<html>busy</html>", { status: 503 })),
    );
    configureApi({ fetchFn });
    const outcome = await write({ idempotencyKey: undefined }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 503, mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("cancelled after it was sent is cancelled as may have run, not rolled back", async () => {
    let sent!: () => void;
    const reached = new Promise<void>((r) => (sent = r));
    const fetchFn = vi.fn<typeof fetch>(
      (_u, init) =>
        new Promise((_resolve, reject) => {
          sent();
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const handle = write({ optimistic: () => "op", rollback }).dispatch("n1");
    await reached;
    handle.abort();
    expect(await handle.outcome).toEqual({ status: "cancelled", mayHaveRun: true });
    expect(rollback).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledTimes(1);
  });

  it("cancelled before it was sent is cancelled and rolled back", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const handle = write({ optimistic: () => "op", rollback }).dispatch("n1");
    handle.abort();
    expect(await handle.outcome).toEqual({ status: "cancelled" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(rollback).toHaveBeenCalledTimes(1);
  });
});

const envelope = (code: string) => ({
  error: "e",
  code,
  message: "m",
  remediation: "r",
  request_id: "q",
});

describe("apiAction, a write answered with a code for a handler that may have committed", () => {
  it.each(
    (
      [
        ["outcome_unknown", 502],
        ["internal_error", 500],
        ["timeout", 503],
      ] as const
    ).flatMap(([code, status]) =>
      [undefined, true].map(
        (key) => [code, status, key === true ? "keyed" : "unkeyed", key] as const,
      ),
    ),
  )(
    "%s (%s), %s, is kept as may have run and replayed only under its key",
    async (code, status, _k, idempotencyKey) => {
      const fetchFn = vi.fn<typeof fetch>(() => json(envelope(code), status));
      configureApi({ fetchFn, wireVersion: WIRE });
      const rollback = vi.fn();
      const outcome = await write({
        idempotencyKey,
        retryable: () => true,
        retry: { count: 2, delay: 1 },
        optimistic: () => "op",
        rollback,
      }).dispatch("n1").outcome;
      expect(outcome).toMatchObject({ status: "error", error: { status, code, mayHaveRun: true } });
      expect(fetchFn).toHaveBeenCalledTimes(idempotencyKey === true ? 3 : 1);
      expect(rollback).not.toHaveBeenCalled();
      expect(retryOf(0) !== undefined).toBe(idempotencyKey === true);
    },
  );
});

describe("apiAction, a failed write to an httpwire API", () => {
  const lists = {
    noEffect: ["request_timeout", "rate_limited", "store_unavailable"],
    preLookup: ["store_unavailable"],
  };
  const listed = (over: Record<string, unknown> = {}) => ({
    idempotencyKey: undefined,
    request: (id: string) => ({ method: "POST", path: `/api/notes/${id}`, body: {}, ...lists }),
    ...over,
  });

  it.each([
    [408, "request_timeout"],
    [429, "rate_limited"],
    [503, "store_unavailable"],
  ])("answered %s is sent once before any click, and Retry resends it", async (status, code) => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope(code), status));
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write(listed()).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status, code, manualRetry: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });

  it.each([
    [502, "bad_gateway"],
    [504, "gateway_timeout"],
  ])("answered %s, a code its lists lack, is sent once as may have run", async (status, code) => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope(code), status));
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write(listed({ retryable: () => true })).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status, code, mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("answered 413 upload_over_cap is sent once as may have run, a partial write", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("upload_over_cap"), 413));
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write({ idempotencyKey: undefined, retryable: () => true }).dispatch("n1")
      .outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  const optimisticSave = (over: Record<string, unknown>) => {
    const rollback = vi.fn();
    const action = write({
      idempotencyKey: undefined,
      retryable: () => true,
      optimistic: () => "op",
      rollback,
      ...over,
    });
    return { action, rollback };
  };
  const nameTaken = (id: string) => ({
    method: "POST" as const,
    path: `/api/notes/${id}`,
    body: {},
    noEffect: ["name_taken"],
  });

  it("answered an app's 502 its lists lack keeps the optimistic state and offers no Retry", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("sync_failed"), 502));
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rollback } = optimisticSave({ request: nameTaken });
    const outcome = await action.dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(rollback).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("answered an app's 409 its noEffect list holds is rolled back and offered to the person", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("name_taken"), 409));
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rollback } = optimisticSave({ request: nameTaken });
    const outcome = await action.dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "name_taken", manualRetry: true },
    });
    expect(outcome).not.toMatchObject({ error: { mayHaveRun: true } });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
  });

  it("answered 429 rate_limited with no lists keeps the optimistic state and offers no Retry", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("rate_limited"), 429));
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rollback } = optimisticSave({});
    const outcome = await action.dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(rollback).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("answered idempotency_in_flight is may have run even when noEffect lists it", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("idempotency_in_flight"), 409));
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rollback } = optimisticSave({
      idempotencyKey: true,
      retry: undefined,
      request: (id: string) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: {},
        replay: { windowMs: WINDOW },
        noEffect: ["idempotency_in_flight"],
      }),
    });
    const outcome = await action.dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(rollback).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    expect(keyOf(fetchFn.mock.calls[1]?.[1])).toBe(keyOf(fetchFn.mock.calls[0]?.[1]));
  });

  /** A keyed save whose optimistic update inserts a local row, and whose rollback removes it. */
  const insertingSave = () => {
    const rows: number[] = [];
    let next = 0;
    const action = write({
      retry: undefined,
      retryable: () => true,
      request: (id: string) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: {},
        replay: { windowMs: WINDOW },
        noEffect: ["stale_version"],
      }),
      optimistic: () => {
        next += 1;
        rows.push(next);
        return next;
      },
      rollback: (_id: string, op: number | undefined) => {
        rows.splice(rows.indexOf(op ?? -1), 1);
      },
    });
    return { action, rows };
  };

  it("answered a post-lookup refusal on a Retry after a lost reply settles that nothing ran", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rows } = insertingSave();
    await action.dispatch("n1").outcome;
    expect(rows).toEqual([1]);
    fetchFn.mockImplementation(() => json(envelope("stale_version"), 409));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(rows).toEqual([]);
    expect(noticeOf(1)?.error.mayHaveRun).not.toBe(true);
    expect(retryOf(1)).toBeDefined();
  });

  it("keeps one local row for a lost reply its Retry then saves", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn, wireVersion: WIRE });
    const { action, rows } = insertingSave();
    await action.dispatch("n1").outcome;
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    await vi.waitFor(() => {
      expect(isPending("test.may_have_run")).toBe(false);
    });
    expect(rows).toEqual([1]);
  });

  it("is retried on a read", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("store_unavailable"), 503));
    configureApi({ fetchFn, wireVersion: WIRE });
    const read = write({
      idempotencyKey: undefined,
      retry: { count: 2, delay: 1 },
      request: () => ({ method: "GET", path: "/api/notes" }),
    });
    await read.dispatch("n1").outcome;
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it("answered wire_mismatch under another version is the refusal, before anything ran", async () => {
    const onWireChanged = vi.fn();
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify(envelope("wire_mismatch")), {
          status: 409,
          headers: { "Content-Type": "application/json", "Wire-Version": "1111111111111111" },
        }),
      ),
    );
    configureApi({ fetchFn, wireVersion: WIRE, onWireChanged });
    const rollback = vi.fn();
    const outcome = await write({ optimistic: () => "op", rollback }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 409, code: "wire_mismatch" },
    });
    expect(outcome).not.toMatchObject({ error: { mayHaveRun: true } });
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith("1111111111111111");
  });
});

describe("apiAction, the notification's Retry", () => {
  it("resends the prepared request to the backend that failed, never the one configured since", async () => {
    const fetchA = vi.fn<typeof fetch>(lost);
    const fetchB = vi.fn<typeof fetch>(() => json({}));
    const request = vi.fn((id: string) => ({
      method: "POST" as const,
      path: `/api/notes/${id}`,
      body: { text: "t" },
      replay: { windowMs: WINDOW },
    }));
    configureApi({ fetchFn: fetchA, prepareHeaders: (h) => void h.set("X-Backend", "A") });
    await write({ request, retry: undefined }).dispatch("n1").outcome;
    configureApi({ fetchFn: fetchB, prepareHeaders: (h) => void h.set("X-Backend", "B") });
    fetchA.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchA).toHaveBeenCalledTimes(2);
    });
    expect(fetchB).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    const [first, second] = fetchA.mock.calls.map(([url, init]) => ({
      url: String(url),
      key: keyOf(init),
      backend: new Headers(init?.headers).get("X-Backend"),
    }));
    expect(second).toEqual(first);
  });

  it.each([
    ["replaces the headers", () => new Headers({ "X-Hook": "1" })],
    [
      "sets its own key",
      (h: Headers) => {
        h.set(IDEMPOTENCY_HEADER, `"${crypto.randomUUID()}"`);
        return undefined;
      },
    ],
  ])("sends the minted key when prepareHeaders %s", async (_name, prepareHeaders) => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn, prepareHeaders });
    await write({ retry: undefined }).dispatch("n1").outcome;
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    const keys = fetchFn.mock.calls.map(([, init]) => keyOf(init));
    expect(keys[0]).toMatch(UUID);
    expect(keys[1]).toBe(keys[0]);
  });

  it("sends the minted key over a spec header naming another", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json({}));
    configureApi({ fetchFn });
    await write({
      request: () => ({
        method: "POST",
        path: "/api/x",
        headers: { [IDEMPOTENCY_HEADER]: '"other-key-0123456789abcdef"' },
        body: {},
      }),
    }).dispatch("n1").outcome;
    expect(keyOf(fetchFn.mock.calls[0]?.[1])).toMatch(UUID);
  });

  it("runs on its own key while a newer dispatch of the same args is in flight", async () => {
    let call = 0;
    const fetchFn = vi.fn<typeof fetch>(() => {
      call += 1;
      return call === 1 ? lost() : call === 2 ? new Promise<Response>(() => undefined) : json({});
    });
    configureApi({ fetchFn });
    const action = write({ dedupe: true, retry: undefined });
    await action.dispatch("n1").outcome;
    void action.dispatch("n1");
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(3);
    });
    const keys = fetchFn.mock.calls.map(([, init]) => keyOf(init));
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
  });

  it("runs an unkeyed write's Retry on its own send while a same-args dispatch is in flight", async () => {
    let call = 0;
    const fetchFn = vi.fn<typeof fetch>(() => {
      call += 1;
      return call === 1
        ? Promise.resolve(new Response("slow down", { status: 429 }))
        : call === 2
          ? new Promise<Response>(() => undefined)
          : json({});
    });
    configureApi({ fetchFn });
    const action = write({
      idempotencyKey: undefined,
      dedupe: true,
      retry: undefined,
      retryable: () => true,
    });
    await action.dispatch("n1").outcome;
    void action.dispatch("n1");
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(3);
    });
  });

  it("sends once however often it is clicked", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    await write({ retry: undefined }).dispatch("n1").outcome;
    fetchFn.mockImplementation(() => json({}));
    retryOf(0)?.onClick();
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("resends under one key through a chain of Retries, and sends nothing past the window", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    await write({ retry: undefined }).dispatch("n1").outcome;
    now.mockReturnValue(1_000_000 + WINDOW - 2);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    now.mockReturnValue(1_000_000 + WINDOW - 1);
    retryOf(1)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(3);
    });
    retryOf(1)?.onClick();
    now.mockReturnValue(1_000_000 + WINDOW);
    retryOf(2)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(4);
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    const keys = new Set(fetchFn.mock.calls.map(([, init]) => keyOf(init)));
    expect(keys.size).toBe(1);
    expect(noticeOf(3)).toMatchObject({
      words: "Save failed",
      error: { code: "replay_window_ended", mayHaveRun: true, final: true },
    });
    expect(retryOf(3)).toBeUndefined();
  });
});

describe("apiAction, a plain-layer write answered by a gateway or a server error", () => {
  const unkeyed = (over: Record<string, unknown> = {}) =>
    write({
      idempotencyKey: undefined,
      request: () => ({ method: "POST", path: "/api/x", body: {} }),
      ...over,
    });

  it.each([502, 504])("an HTML %s is sent once as may have run, with no Retry", async (status) => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("<html>gateway</html>", { status })),
    );
    configureApi({ fetchFn });
    const outcome = await unkeyed().dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status, mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("a codeless 429, a refusal, is still retried", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("slow down", { status: 429 })),
    );
    configureApi({ fetchFn });
    vi.useFakeTimers();
    const handle = unkeyed().dispatch("n1");
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    expect(await handle.outcome).toMatchObject({ status: "error", error: { status: 429 } });
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it.each([
    [503, "busy"],
    [413, "upload_over_cap"],
  ])("a %s %s is sent once as may have run, with no Retry", async (status, code) => {
    const fetchFn = vi.fn<typeof fetch>(() => json({ error: "e", code }, status));
    configureApi({ fetchFn });
    const outcome = await unkeyed({ retryable: () => true }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status, code, mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction, a write answered with a code that ends its key", () => {
  const hooks: readonly (readonly [string, () => unknown])[] = [
    ["turns it into success", () => ({ kind: "success", value: "saved" })],
    [
      "turns it into a retryable error",
      () => ({ kind: "error", error: { message: "fix it", status: 422, code: "validation" } }),
    ],
  ];
  it.each(
    (
      [
        ["idempotency_credential_changed", true],
        ["account_mismatch", false],
        ["idempotency_record_expired", true],
        ["idempotency_record_stale", true],
      ] as const
    ).flatMap(([code, mayHaveRun]) =>
      hooks.map(([name, hook]) => [code, name, hook, mayHaveRun] as const),
    ),
  )("%s fails before a decodeError that %s", async (code, _name, hook, mayHaveRun) => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope(code), 409));
    configureApi({ fetchFn, wireVersion: WIRE });
    const decodeError = vi.fn((_i: ApiErrorInfo) => hook() as never);
    const outcome = await write({
      decodeError,
      retryable: () => true,
      request: (id: string) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: {},
        replay: { windowMs: WINDOW },
        noEffect: ["account_mismatch"],
        preLookup: ["account_mismatch"],
      }),
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code, final: true } });
    expect(outcome.status === "error" && outcome.error.mayHaveRun === true).toBe(mayHaveRun);
    expect(decodeError).not.toHaveBeenCalled();
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction, account_mismatch with no lists", () => {
  it("fails final and may have run", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("account_mismatch"), 409));
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write({ retryable: () => true }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "account_mismatch", final: true, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction, an httpwire write a proxy redirects", () => {
  const ids: string[] = [];
  afterEach(async () => {
    await Promise.all(ids.splice(0).map((id) => fetch(`/__redirect/hits/${id}`)));
  });

  it.each([
    ["a 303 to a JSON read", "other"],
    ["a 307 to another handler", "from"],
  ])("fails %s as may have run, never reaching the target", async (_name, kind) => {
    const id = crypto.randomUUID();
    ids.push(id);
    configureApi({ wireVersion: WIRE });
    const action = apiAction<void, unknown>({
      name: "test.may_have_run.redirect",
      request: () => ({ method: "POST", path: `/__redirect/${kind}/${id}`, body: { a: 1 } }),
      retryable: retryNetwork,
      retry: { count: 2, delay: 1 },
      networkMode: "always",
      error: false,
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 0, code: "redirect", mayHaveRun: true },
    });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as {
      from: number;
      to: number;
    };
    expect(hits).toMatchObject({ from: 1, to: 0 });
  });
});

describe("apiAction, an upload answered upload_over_cap that a spec lists", () => {
  it.each([
    ["noEffect alone", { noEffect: ["upload_over_cap"] }],
    ["both lists", { noEffect: ["upload_over_cap"], preLookup: ["upload_over_cap"] }],
  ])("in %s is sent once as may have run, with no Retry", async (_name, lists) => {
    const fetchFn = vi.fn<typeof fetch>(() => json(envelope("upload_over_cap"), 413));
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write({
      idempotencyKey: undefined,
      retryable: () => true,
      request: (id: string) => ({ method: "POST", path: `/api/up/${id}`, body: {}, ...lists }),
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction, a write whose answer came after a followed redirect", () => {
  it("answered 429 by the redirect's target is sent once as may have run", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => {
      const res = new Response("slow down", { status: 429 });
      Object.defineProperty(res, "redirected", { value: true });
      return Promise.resolve(res);
    });
    configureApi({ fetchFn });
    const outcome = await apiAction<string>({
      name: "test.redirected_write",
      request: (id) => ({ method: "POST", path: `/api/notes/${id}`, body: {} }),
      retryable: retryNetwork,
      retry: RETRY_STANDARD,
      networkMode: "always",
      error: "Save failed",
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 429, mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction, an httpwire write answered with a code but no envelope", () => {
  it.each([
    ["a listed refusal", 409, "name_taken", WIRE],
    ["a wire_mismatch under another version", 409, "wire_mismatch", "fedcba9876543210"],
  ])("as %s is sent once as may have run, with no Retry", async (_name, status, code, wire) => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code }), {
          status,
          headers: { "Content-Type": "application/json", "Wire-Version": wire },
        }),
      ),
    );
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await write({
      idempotencyKey: undefined,
      retryable: () => true,
      request: (id: string) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: {},
        noEffect: ["name_taken"],
      }),
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "unexpected", mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction with a definition timeout", () => {
  it("ends timeout, status 0, keeping mayHaveRun", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
    configureApi({ fetchFn });
    const outcome = await write({ timeout: 20, retry: undefined }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
