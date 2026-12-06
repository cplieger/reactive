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
import { _resetForTest as resetRegistry } from "./registry.js";
import { RETRY_STANDARD } from "./types.js";

const WIRE = "0123456789abcdef";
/** httpwire's SlotGrace. */
const SLOT_GRACE_MS = 30 * 24 * 60 * 60 * 1000;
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
const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[1];
const messageOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0];

const write = (over: Record<string, unknown> = {}) =>
  apiAction<string, unknown, string>({
    name: "test.may_have_run",
    request: (id) => ({ method: "POST", path: `/api/notes/${id}`, body: { text: "t" } }),
    idempotencyKey: true,
    retryable: retryNetwork,
    retry: RETRY_STANDARD,
    networkMode: "always",
    error: "Save failed",
    ...over,
  });

describe("apiAction, a write whose reply is lost", () => {
  it("is sent once before any click, keeps its optimistic state, and Retry resends its key", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const outcome = await write({ optimistic: () => "op", rollback }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "network", status: 0, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
    expect(messageOf(0)).toBe(
      "Save failed: connection reset: it may already be saved; check before sending it again",
    );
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

  it("is sent once when its error body is cut off, which is not a malformed body", async () => {
    const cut = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"code":'));
        c.error(new TypeError("cut"));
      },
    });
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(new Response(cut, { status: 503 })));
    configureApi({ fetchFn });
    const outcome = await write().dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "network", mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("is retried on a malformed error body, which was read", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response("<html>busy</html>", { status: 503 })),
    );
    configureApi({ fetchFn });
    vi.useFakeTimers();
    const handle = write().dispatch("n1");
    await vi.runAllTimersAsync();
    vi.useRealTimers();
    expect(await handle.outcome).toMatchObject({ status: "error", error: { status: 503 } });
    expect(fetchFn).toHaveBeenCalledTimes(3);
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

describe("apiAction, a write answered outcome_unknown", () => {
  it.each([
    ["unkeyed", undefined],
    ["keyed", true],
  ] as const)("is sent once, %s, and kept as may have run", async (_name, idempotencyKey) => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      json(
        { error: "e", code: "outcome_unknown", message: "m", remediation: "r", request_id: "q" },
        502,
      ),
    );
    configureApi({ fetchFn, wireVersion: WIRE });
    const rollback = vi.fn();
    const outcome = await write({ idempotencyKey, optimistic: () => "op", rollback }).dispatch("n1")
      .outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 502, code: "outcome_unknown", mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
    expect(retryOf(0) !== undefined).toBe(idempotencyKey === true);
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

  it("sends nothing from SlotGrace after the first send, through a chain of Retries", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    await write({ retry: undefined }).dispatch("n1").outcome;
    now.mockReturnValue(1_000_000 + SLOT_GRACE_MS - 1);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(notifyError).toHaveBeenCalledTimes(2);
    });
    now.mockReturnValue(1_000_000 + SLOT_GRACE_MS);
    retryOf(1)?.onClick();
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("apiAction, a keyed write answered with a terminal code", () => {
  const hooks: readonly (readonly [string, () => unknown])[] = [
    ["turns it into success", () => ({ kind: "success", value: "saved" })],
    [
      "turns it into a retryable error",
      () => ({ kind: "error", error: { message: "fix it", status: 422, code: "validation" } }),
    ],
  ];
  it.each(
    ["idempotency_record_expired", "idempotency_record_stale"].flatMap((code) =>
      hooks.map(([name, hook]) => [code, name, hook] as const),
    ),
  )("%s fails before a decodeError that %s", async (code, _name, hook) => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      json({ error: "e", code, message: "m", remediation: "r", request_id: "q" }, 422),
    );
    configureApi({ fetchFn, wireVersion: WIRE });
    const decodeError = vi.fn((_i: ApiErrorInfo) => hook() as never);
    const outcome = await write({ decodeError, retryable: () => true }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code, mayHaveRun: true } });
    expect(decodeError).not.toHaveBeenCalled();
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
