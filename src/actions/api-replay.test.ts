import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { IDEMPOTENCY_HEADER, _resetForTest as resetDefine } from "./define.js";
import { retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import { isPending, _resetForTest as resetRegistry } from "./registry.js";

const NAME = "test.replay";
const WINDOW = 60_000;
const WORDS = "it may already be saved; check before sending it again";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.mocked(notifyError).mockClear();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
});

afterEach(() => {
  _resetApiConfigForTest();
  vi.restoreAllMocks();
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
});

const lost = () => Promise.reject(new TypeError("connection reset"));
const json = (body: unknown, status = 200) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[1];
const messageOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0];
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

/** Every send's URL, key and body bytes, which a replay repeats exactly. */
const sendsOf = (fetchFn: ReturnType<typeof vi.fn<typeof fetch>>) =>
  fetchFn.mock.calls.map(([url, init]) => ({
    url: String(url),
    key: new Headers(init?.headers).get(IDEMPOTENCY_HEADER),
    body: init?.body,
  }));
const expectOneRequest = (fetchFn: ReturnType<typeof vi.fn<typeof fetch>>) => {
  const [first, ...rest] = sendsOf(fetchFn);
  expect(first?.key).toMatch(/^"[0-9a-f-]{36}"$/);
  expect(first?.body).toBeDefined();
  for (const s of rest) {
    expect(s).toEqual(first);
  }
};

const save = (over: Record<string, unknown> = {}) =>
  apiAction<string, unknown, string>({
    name: NAME,
    request: (id) => ({
      method: "POST",
      path: `/api/notes/${id}`,
      body: { text: "t" },
      replay: { windowMs: WINDOW },
    }),
    idempotencyKey: true,
    retryable: retryNetwork,
    retry: { count: 2, delay: 1 },
    networkMode: "always",
    error: "Save failed",
    ...over,
  });

describe("apiAction, a keyed write that may have run inside its replay window", () => {
  it("is replayed after a network blip and saves with no notice", async () => {
    let pendingAtReplay: boolean | undefined;
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(lost)
      .mockImplementationOnce(() => {
        pendingAtReplay = isPending(NAME);
        return json({ id: 1 });
      });
    configureApi({ fetchFn });
    const onError = vi.fn();
    const rollback = vi.fn();
    const outcome = await save({ onError, optimistic: () => "op", rollback }).dispatch("n1")
      .outcome;
    expect(outcome).toEqual({ status: "success", value: { id: 1 }, attempts: 2 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expectOneRequest(fetchFn);
    expect(pendingAtReplay).toBe(true);
    expect(notifyError).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it("out of attempts inside the window, shows the words once and offers Retry until its end", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const onError = vi.fn();
    const rollback = vi.fn();
    const before = Date.now();
    const outcome = await save({ onError, optimistic: () => "op", rollback }).dispatch("n1")
      .outcome;
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expectOneRequest(fetchFn);
    expect(outcome).toMatchObject({
      status: "error",
      attempts: 3,
      error: { code: "network", mayHaveRun: true },
    });
    const until = outcome.status === "error" ? outcome.error.replayUntil : undefined;
    expect(until).toBeGreaterThanOrEqual(before + WINDOW);
    expect(until).toBeLessThanOrEqual(Date.now() + WINDOW);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(messageOf(0)).toBe(`Save failed: connection reset: ${WORDS}`);
    expect(retryOf(0)?.until).toBe(until);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
  });

  it.each([
    ["a backoff", "always", false],
    ["the offline wait", "online", true],
  ] as const)(
    "whose window ends during %s shows the words, offers no Retry and sends nothing more",
    async (_wait, networkMode, offline) => {
      const windowMs = 150;
      const fetchFn = vi.fn<typeof fetch>(() => {
        Object.defineProperty(navigator, "onLine", { value: !offline, configurable: true });
        return lost();
      });
      configureApi({ fetchFn });
      const onError = vi.fn();
      const outcome = await save({
        onError,
        networkMode,
        retry: { count: 2, delay: 5000 },
        request: (id: string) => ({
          method: "POST",
          path: `/api/notes/${id}`,
          body: { text: "t" },
          replay: { windowMs },
        }),
      }).dispatch("n1").outcome;
      const deliveredAt = Date.now();
      expect(outcome).toMatchObject({
        status: "error",
        attempts: 1,
        error: { mayHaveRun: true, final: true },
      });
      const until = outcome.status === "error" ? outcome.error.replayUntil : undefined;
      expect(until).toBeDefined();
      expect(deliveredAt).toBeGreaterThanOrEqual(until ?? Infinity);
      expect(messageOf(0)).toBe(`Save failed: connection reset: ${WORDS}`);
      expect(retryOf(0)).toBeUndefined();
      expect(onError).toHaveBeenCalledTimes(1);
      await tick(50);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("unkeyed, is never resent", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const outcome = await save({ idempotencyKey: undefined }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("keyed with no replay window, is never resent", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const outcome = await save({
      request: (id: string) => ({ method: "POST", path: `/api/notes/${id}`, body: { text: "t" } }),
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true, final: true } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("answered by a post-lookup refusal on a replay settles that nothing ran and rolls back", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(lost)
      .mockImplementation(() => json({ error: "e", code: "stale_version" }, 409));
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const outcome = await save({
      optimistic: () => "op",
      rollback,
      request: (id: string) => ({
        method: "POST",
        path: `/api/notes/${id}`,
        body: { text: "t" },
        replay: { windowMs: WINDOW },
        noEffect: ["stale_version"],
      }),
    }).dispatch("n1").outcome;
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expectOneRequest(fetchFn);
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 409, code: "stale_version" },
    });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).not.toBe(true);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(messageOf(0)).not.toContain(WORDS);
  });

  it("cancelled by its view's teardown during a replay's wait is cancelled as may have run", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const view = new AbortController();
    const onError = vi.fn();
    const rollback = vi.fn();
    const handle = save({
      onError,
      optimistic: () => "op",
      rollback,
      retry: { count: 2, delay: 1000 },
    }).dispatch("n1", { signal: view.signal });
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    await tick();
    expect(isPending(NAME)).toBe(true);
    view.abort();
    expect(await handle.outcome).toEqual({ status: "cancelled", mayHaveRun: true });
    await tick(50);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(rollback).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(messageOf(0)).toBe(`Save failed: connection reset: ${WORDS}`);
    expect(retryOf(0)?.until).toBeGreaterThan(Date.now());
  });

  it("timed out during a replay's wait delivers the last attempt's error with Retry", async () => {
    const fetchFn = vi.fn<typeof fetch>(lost);
    configureApi({ fetchFn });
    const rollback = vi.fn();
    const outcome = await save({
      optimistic: () => "op",
      rollback,
      timeout: 100,
      retry: { count: 2, delay: 1000 },
    }).dispatch("n1").outcome;
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      status: "error",
      attempts: 1,
      error: { code: "network", mayHaveRun: true },
    });
    expect(outcome.status === "error" && outcome.error.final).not.toBe(true);
    expect(rollback).not.toHaveBeenCalled();
    expect(messageOf(0)).toBe(`Save failed: connection reset: ${WORDS}`);
    expect(retryOf(0)?.until).toBeGreaterThan(Date.now());
  });

  it("joined through dedupe during a replay, gives the joiner the settled outcome alone", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(lost)
      .mockImplementationOnce(() => json({ id: 1 }));
    configureApi({ fetchFn });
    const joinerError = vi.fn();
    const action = save({ dedupe: true, retry: { count: 2, delay: 100 } });
    const leader = action.dispatch("n1");
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    await tick();
    expect(isPending(NAME)).toBe(true);
    const joiner = action.dispatch("n1", { onError: joinerError });
    expect(await joiner.outcome).toEqual({ status: "success", value: { id: 1 } });
    expect(await leader.outcome).toMatchObject({ status: "success", attempts: 2 });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expectOneRequest(fetchFn);
    expect(joinerError).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });
});
