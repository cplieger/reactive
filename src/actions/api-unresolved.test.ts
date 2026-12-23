import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { _resetForTest as resetDefine } from "./define.js";
import { notifyError } from "./notifier.js";
import { getActionLog, isPending, _resetForTest as resetRegistry } from "./registry.js";

const NAME = "test.unresolved";
const WIRE = "0123456789abcdef";
const WINDOW = 60_000;
const SINCE = "2026-12-08T10:00:00Z";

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
const answer = (
  body: Record<string, unknown>,
  status = 409,
  headers: Record<string, string> = {},
) =>
  Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json", "Wire-Version": WIRE, ...headers },
    }),
  );
const unresolved = (over: Record<string, unknown> = {}) => ({
  error: "e",
  code: "action_unresolved",
  message: "m",
  remediation: "r",
  request_id: "q",
  detail: { action_id: "grab-7", since: SINCE },
  ...over,
});

const LAYERS = [
  ["the plain layer", undefined],
  ["an httpwire layer", WIRE],
] as const;

const press = (noEffect: readonly string[], over: Record<string, unknown> = {}) =>
  apiAction<string, unknown, string>({
    name: NAME,
    request: (id) => ({
      method: "POST",
      path: `/api/grabs/${id}`,
      body: {},
      replay: { windowMs: WINDOW },
      noEffect,
    }),
    idempotencyKey: true,
    retryable: () => true,
    retry: { count: 2, delay: 1 },
    networkMode: "always",
    error: "Grab failed",
    ...over,
  });

describe("apiAction, a press answered action_unresolved", () => {
  it.each(
    LAYERS.flatMap(([layer, wireVersion]) =>
      [
        ["listed in noEffect", ["action_unresolved"]],
        ["not listed", []],
      ].flatMap(([listed, noEffect]) =>
        [
          ["with Retry-After", "30", 30_000],
          ["without Retry-After", undefined, undefined],
        ].map(
          ([after, header, ms]) =>
            [
              layer,
              listed,
              after,
              wireVersion,
              noEffect as string[],
              header as string | undefined,
              ms as number | undefined,
            ] as const,
        ),
      ),
    ),
  )(
    "on %s, %s, %s, settles waiting with its facts, rolls back, and offers nothing",
    async (_layer, _listed, _after, wireVersion, noEffect, header, ms) => {
      const fetchFn = vi.fn<typeof fetch>(() =>
        answer(unresolved(), 409, header === undefined ? {} : { "Retry-After": header }),
      );
      configureApi({ fetchFn, ...(wireVersion !== undefined && { wireVersion }) });
      const rollback = vi.fn();
      const onError = vi.fn();
      const onSettled = vi.fn();
      const decodeError = vi.fn(() => ({ kind: "success", value: "decoded" }) as const);
      const handle = press(noEffect, {
        optimistic: () => "op",
        rollback,
        onError,
        onSettled,
        decodeError,
      }).dispatch("g1");
      const outcome = await handle.outcome;
      expect(outcome).toMatchObject({
        status: "waiting",
        code: "action_unresolved",
        detail: { action_id: "grab-7", since: SINCE },
        ...(ms !== undefined && { retryAfterMs: ms }),
      });
      expect(Object.hasOwn(outcome, "retryAfterMs")).toBe(ms !== undefined);
      expect(await handle).toBeNull();
      expect(decodeError).not.toHaveBeenCalled();
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(notifyError).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(isPending(NAME)).toBe(false);
      expect(getActionLog().at(-1)).toMatchObject({
        status: "error",
        error: { code: "action_unresolved" },
      });
    },
  );

  it("takes the bound from the body's retry_after_ms ahead of the header", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      answer(unresolved({ retry_after_ms: 5000 }), 409, { "Retry-After": "30" }),
    );
    configureApi({ fetchFn, wireVersion: WIRE });
    const outcome = await press([]).dispatch("g1").outcome;
    expect(outcome).toMatchObject({ status: "waiting", retryAfterMs: 5000 });
  });

  it("reads only string facts from the body's detail", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      answer(unresolved({ detail: { action_id: 7, since: { at: SINCE } } })),
    );
    configureApi({ fetchFn });
    const outcome = await press([]).dispatch("g1").outcome;
    expect(outcome).toMatchObject({ status: "waiting", code: "action_unresolved", detail: {} });
    expect(outcome).not.toHaveProperty("detail.action_id");
    expect(outcome).not.toHaveProperty("detail.since");
  });

  it("on an httpwire layer, answered on a replay, settles waiting with no further send", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(lost)
      .mockImplementation(() => answer(unresolved()));
    configureApi({ fetchFn, wireVersion: WIRE });
    const rollback = vi.fn();
    const outcome = await press([], { optimistic: () => "op", rollback }).dispatch("g1").outcome;
    expect(outcome).toMatchObject({ status: "waiting", code: "action_unresolved" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it.each([
    ["listed in noEffect", ["action_unresolved"]],
    ["not listed", []],
  ] as const)(
    "on the plain layer, %s, answered on a replay, stays may have run and settles no waiting",
    async (_listed, noEffect) => {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(lost)
        .mockImplementation(() => answer(unresolved()));
      configureApi({ fetchFn });
      const rollback = vi.fn();
      const outcome = await press(noEffect, { optimistic: () => "op", rollback }).dispatch("g1")
        .outcome;
      expect(outcome).toMatchObject({
        status: "error",
        error: { code: "action_unresolved", mayHaveRun: true },
      });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(rollback).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalledTimes(1);
    },
  );

  it("gives a dispatch that joined it through dedupe the same waiting outcome", async () => {
    let release!: () => void;
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((r, fail) => {
            release = () => {
              answer(unresolved(), 409, { "Retry-After": "30" }).then(r, fail);
            };
          }),
      )
      .mockImplementation(() => answer(unresolved()));
    configureApi({ fetchFn });
    const action = press([], { dedupe: true });
    const leader = action.dispatch("g1");
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    const joinerError = vi.fn();
    const joiner = action.dispatch("g1", { onError: joinerError });
    release();
    const want = {
      status: "waiting",
      code: "action_unresolved",
      detail: { action_id: "grab-7", since: SINCE },
      retryAfterMs: 30_000,
    };
    expect(await leader.outcome).toMatchObject(want);
    expect(await joiner.outcome).toMatchObject(want);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(joinerError).not.toHaveBeenCalled();
  });

  it.each(LAYERS)(
    "on %s, reached through a followed redirect, is delivered as may have run",
    async (_layer, wireVersion) => {
      const fetchFn = vi.fn<typeof fetch>(async () => {
        const res = await answer(unresolved());
        Object.defineProperty(res, "redirected", { value: true });
        return res;
      });
      configureApi({ fetchFn, ...(wireVersion !== undefined && { wireVersion }) });
      const rollback = vi.fn();
      const outcome = await press([], { optimistic: () => "op", rollback }).dispatch("g1").outcome;
      expect(outcome).toMatchObject({
        status: "error",
        error: { code: "action_unresolved", mayHaveRun: true },
      });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(rollback).not.toHaveBeenCalled();
      expect(notifyError).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["action_running", 409],
    ["grab_in_progress", 409],
    ["action_unresolved", 400],
  ] as const)("does not read %s (%s) as waiting", async (code, status) => {
    const fetchFn = vi.fn<typeof fetch>(() => answer(unresolved({ code }), status));
    configureApi({ fetchFn });
    const outcome = await press([code], { retry: undefined }).dispatch("g1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code } });
    expect(notifyError).toHaveBeenCalledTimes(1);
  });
});
