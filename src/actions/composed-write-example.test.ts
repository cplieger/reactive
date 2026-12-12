import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { defineAction } from "./define.js";
import { ActionError } from "./error.js";
import { notifyError } from "./notifier.js";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";
import { _resetTransportForTest, configureTransport, transportAction } from "./transport.js";
import type { Action, ActionDefinition, ActionErrorLike, ActionOutcome } from "./types.js";

// docs/http.md "Writes that are more than one request", run as written there.

const WINDOW = 60_000;

const ran = (o: ActionOutcome<unknown>): boolean =>
  o.status === "success" ||
  (o.status === "error" && o.error.mayHaveRun === true) ||
  (o.status === "cancelled" && o.mayHaveRun === true);

type Over<A> = Partial<ActionDefinition<A, void, string>>;

/** The documented fan-out over the child `remove`. */
const fanOut = (remove: Action<string, unknown>, over: Over<readonly string[]> = {}) =>
  defineAction<readonly string[], void, string>({
    name: "files.remove_all",
    error: "Remove failed",
    ...over,
    run: async (names, signal) => {
      // Fan-out: every request in flight together.
      const outcomes = await Promise.all(names.map((n) => remove.dispatch(n, { signal }).outcome));
      if (signal.aborted) {
        throw new ActionError("cancelled", { code: "cancelled", mayHaveRun: outcomes.some(ran) });
      }
      const failed = outcomes.filter((o) => o.status !== "success");
      if (failed.length > 0) {
        throw new ActionError(`${failed.length} of ${outcomes.length} failed`, {
          code: "partial",
          mayHaveRun: outcomes.some(ran),
        });
      }
    },
  });

/** The documented sequential write over `steps`. */
const sequential = (steps: readonly Action<string, unknown>[], over: Over<string> = {}) =>
  defineAction<string, void, string>({
    name: "notes.publish",
    error: "Publish failed",
    ...over,
    run: async (args, signal) => {
      // Sequential: each request after the one before it succeeded.
      const done: ActionOutcome<unknown>[] = [];
      for (const step of steps) {
        const o = await step.dispatch(args, { signal }).outcome;
        if (o.status === "success") {
          done.push(o);
          continue;
        }
        const before = done.some(ran);
        if (signal.aborted) {
          throw new ActionError("cancelled", { code: "cancelled", mayHaveRun: before || ran(o) });
        }
        const e: ActionErrorLike =
          o.status === "error"
            ? o.error
            : {
                message: o.status,
                code: o.status === "waiting" ? "action_unresolved" : "cancelled",
                mayHaveRun: ran(o),
              };
        throw new ActionError(e.message, {
          ...(e.status !== undefined && { status: e.status }),
          ...(e.code !== undefined && { code: e.code }),
          ...(e.cause !== undefined && { cause: e.cause }),
          final: e.final === true,
          manualRetry: e.manualRetry === true,
          mayHaveRun: before || e.mayHaveRun === true,
        });
      }
    },
  });

/** A child POST to `/api/<path>/<arg>`, keyed with a replay window when `keyed`. */
const post = (path: string, keyed = false) =>
  apiAction<string>({
    name: `child.${path}`,
    request: (arg) => ({
      method: "POST",
      path: `/api/${path}/${arg}`,
      body: {},
      ...(keyed && { replay: { windowMs: WINDOW } }),
    }),
    error: false,
    ...(keyed && { idempotencyKey: true }),
  });

const answer =
  (status: number, body: unknown = {}) =>
  () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    );

const hang = (init: RequestInit | undefined) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

type Answer = (init: RequestInit | undefined) => Promise<Response>;

/** A fetch answering each request by its path; `sent(path)` counts the requests to one. */
function serve(routes: Record<string, Answer>) {
  const fetchFn = vi.fn<typeof fetch>((url, init) => {
    const path = new URL(String(url), location.href).pathname;
    const route = Object.hasOwn(routes, path) ? routes[path] : undefined;
    return route?.(init) ?? Promise.reject(new Error(`no route for ${path}`));
  });
  configureApi({ fetchFn });
  const sent = (path: string) =>
    fetchFn.mock.calls.filter(([url]) => new URL(String(url), location.href).pathname === path)
      .length;
  return { fetchFn, sent };
}

const noticeOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0];

beforeEach(() => {
  resetActionFramework();
  vi.mocked(notifyError).mockClear();
});

afterEach(() => {
  _resetApiConfigForTest();
  _resetTransportForTest();
  vi.restoreAllMocks();
});

describe("a fan-out parent over child apiActions", () => {
  it("ends timeout with mayHaveRun when its own timeout fires mid-fan-out", async () => {
    const { fetchFn } = serve({ "/api/trash/a": hang, "/api/trash/b": hang });
    const outcome = await fanOut(post("trash"), { timeout: 30 }).dispatch(["a", "b"]).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, mayHaveRun: true },
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("ends cancelled with mayHaveRun when handle.abort() stops it mid-fan-out", async () => {
    const { fetchFn } = serve({ "/api/trash/a": hang, "/api/trash/b": hang });
    const handle = fanOut(post("trash")).dispatch(["a", "b"]);
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(2);
    });
    handle.abort();
    await expect(handle.outcome).resolves.toEqual({ status: "cancelled", mayHaveRun: true });
  });

  it("ends partial with mayHaveRun when one child's 502 sits among successes", async () => {
    serve({
      "/api/trash/a": answer(200),
      "/api/trash/b": answer(502, { error: "bad gateway" }),
      "/api/trash/c": answer(200),
    });
    const outcome = await fanOut(post("trash")).dispatch(["a", "b", "c"]).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "1 of 3 failed", code: "partial", mayHaveRun: true },
    });
  });

  it("ends partial with mayHaveRun after a success and a 4xx, and keeps the optimistic state", async () => {
    serve({ "/api/trash/a": answer(200), "/api/trash/b": answer(400, { error: "bad" }) });
    const rollback = vi.fn();
    const action = fanOut(post("trash"), { optimistic: () => "hidden", rollback });
    const outcome = await action.dispatch(["a", "b"]).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "1 of 2 failed", code: "partial", mayHaveRun: true },
    });
    expect(rollback).not.toHaveBeenCalled();
  });

  it("ends partial with no flag when every child is refused, and rolls back", async () => {
    serve({
      "/api/trash/a": answer(400, { error: "bad" }),
      "/api/trash/b": answer(404, { error: "gone" }),
    });
    const rollback = vi.fn();
    const action = fanOut(post("trash"), { optimistic: () => "hidden", rollback });
    const outcome = await action.dispatch(["a", "b"]).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "2 of 2 failed", code: "partial" },
    });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
    expect(rollback).toHaveBeenCalledTimes(1);
  });
});

describe("a sequential parent over child apiActions", () => {
  const locked = answer(409, { error: "locked", code: "note_locked" });

  it("ends with the 4xx's error plus mayHaveRun after a step that landed", async () => {
    serve({ "/api/create/n1": answer(200), "/api/publish/n1": locked });
    const outcome = await sequential([post("create"), post("publish")]).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "locked", status: 409, code: "note_locked", mayHaveRun: true },
    });
  });

  it("ends with the first step's own error and no flag when it is refused", async () => {
    const { sent } = serve({ "/api/create/n1": locked, "/api/publish/n1": answer(200) });
    const outcome = await sequential([post("create"), post("publish")]).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "locked", status: 409, code: "note_locked" },
    });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
    expect(sent("/api/publish/n1")).toBe(0);
  });
});

describe("a keyed, retryable parent once a child may have run", () => {
  const keyed: Over<string> = { idempotencyKey: true, retryable: () => true };

  it("ends final with no replay window and no Retry after a success then a 502", async () => {
    const { sent } = serve({
      "/api/create/n1": answer(200),
      "/api/publish/n1": answer(502, { error: "bad gateway" }),
    });
    const steps = [post("create", true), post("publish", true)];
    const outcome = await sequential(steps, keyed).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 502, mayHaveRun: true, final: true },
    });
    expect(outcome.status === "error" && outcome.error.replayUntil).toBeUndefined();
    expect(vi.mocked(notifyError)).toHaveBeenCalledTimes(1);
    expect(noticeOf(0)?.retry).toBeUndefined();
    expect(sent("/api/create/n1")).toBe(1);
  });

  it("ends timeout, final, with no Retry when a keyed replay child's timeout fires after the send", async () => {
    const send = vi.fn(
      (_cmd: unknown, opts: { signal: AbortSignal }) =>
        new Promise<{ ok: false; status: 0; code: string }>((resolve) => {
          opts.signal.addEventListener(
            "abort",
            () => {
              resolve({ ok: false, status: 0, code: "cancelled" });
            },
            { once: true },
          );
        }),
    );
    configureTransport(send);
    const { fetchFn } = serve({});
    const save = transportAction<string>({
      name: "child.save",
      command: (id) => ({ type: "save", id }),
      error: false,
      idempotencyKey: true,
      replay: { windowMs: WINDOW },
      timeout: 30,
    });
    const outcome = await sequential([save, post("publish")], keyed).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, mayHaveRun: true, final: true },
    });
    expect(outcome.status === "error" && outcome.error.replayUntil).toBeUndefined();
    expect(vi.mocked(notifyError)).toHaveBeenCalledTimes(1);
    expect(noticeOf(0)?.retry).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
