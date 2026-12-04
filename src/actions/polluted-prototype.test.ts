import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { notifyError, notifySuccess } from "./notifier.js";
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { apiAction, configureApi, _resetApiConfigForTest } from "./api.js";
import { getActionLog, _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { ActionError } from "./error.js";
import { pollUntil } from "./poll-until.js";
import { pollAction } from "./poll.js";
import { debouncedDispatch } from "./debounce.js";
import { bindLoadingState } from "./loading.js";
import { withAsyncFeedback } from "./async-feedback.js";
import type { ActionContext } from "./types.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.clearAllMocks();
});
afterEach(() => {
  _resetApiConfigForTest();
});

// Each case pollutes Object.prototype only while it defines and dispatches.
async function polluted<R>(fields: Record<string, unknown>, fn: () => Promise<R>): Promise<R> {
  for (const [field, value] of Object.entries(fields)) {
    Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  }
  try {
    return await fn();
  } finally {
    for (const field of Object.keys(fields)) {
      Reflect.deleteProperty(Object.prototype, field);
    }
  }
}

const fail = (): Promise<never> => Promise.reject(new ActionError("down", { code: "network" }));

describe("an action definition under a polluted Object.prototype", () => {
  it("takes no retry, retryable or networkMode the definition omits", async () => {
    const run = vi.fn(fail);
    const outcome = await polluted(
      { retry: { count: 3, delay: 1 }, retryable: () => true, networkMode: "always" },
      () =>
        defineAction({ name: "test.polluted.retry", error: false, run }).dispatch(undefined)
          .outcome,
    );
    expect(outcome).toMatchObject({ status: "error" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("queues no action behind another through a scope the definitions omit", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    const second = vi.fn(() => Promise.resolve("b"));
    const started = await polluted({ scope: "shared" }, async () => {
      const a = defineAction({ name: "test.polluted.scope.a", run: () => held }).dispatch(
        undefined,
      );
      const b = defineAction({ name: "test.polluted.scope.b", run: second }).dispatch(undefined);
      await new Promise((r) => setTimeout(r, 0));
      const calls = second.mock.calls.length;
      release();
      await Promise.all([a.outcome, b.outcome]);
      return calls;
    });
    expect(started).toBe(1);
  });

  it("toasts as the definition says when silent, success and error are polluted", async () => {
    await polluted({ silent: true, success: "smuggled", error: false }, async () => {
      await defineAction({
        name: "test.polluted.toast.saved",
        success: "saved",
        run: () => Promise.resolve(1),
      }).dispatch(undefined).outcome;
      await defineAction({
        name: "test.polluted.toast.saved",
        success: "saved",
        run: () => Promise.resolve(1),
      }).dispatch(undefined, {}).outcome;
      await defineAction({
        name: "test.polluted.toast.none",
        run: () => Promise.resolve(1),
      }).dispatch(undefined).outcome;
      await defineAction({ name: "test.polluted.toast.failed", run: fail }).dispatch(undefined)
        .outcome;
    });
    expect(vi.mocked(notifySuccess).mock.calls).toEqual([["saved"], ["saved"]]);
    expect(notifyError).toHaveBeenCalledTimes(1);
  });

  it("calls no polluted callback from the definition or the dispatch options", async () => {
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onSettled = vi.fn();
    const outcomes = await polluted({ onSuccess, onError, onSettled }, async () => {
      const ok = defineAction({
        name: "test.polluted.cb.ok",
        error: false,
        run: () => Promise.resolve(1),
      });
      const bad = defineAction({ name: "test.polluted.cb.bad", error: false, run: fail });
      return Promise.all([
        ok.dispatch(undefined).outcome,
        ok.dispatch(undefined, {}).outcome,
        bad.dispatch(undefined).outcome,
        bad.dispatch(undefined, {}).outcome,
      ]);
    });
    expect(outcomes.map((o) => o.status)).toEqual(["success", "success", "error", "error"]);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it("is not cancelled by a polluted signal", async () => {
    const outcome = await polluted(
      { signal: AbortSignal.abort() },
      () =>
        defineAction({ name: "test.polluted.signal", run: () => Promise.resolve(1) }).dispatch(
          undefined,
        ).outcome,
    );
    expect(outcome).toMatchObject({ status: "success", value: 1 });
  });

  it("takes no dedupe, idempotencyKey, optimistic, rollback, timeout or sensitive it omits", async () => {
    const optimistic = vi.fn();
    const rollback = vi.fn();
    const run = vi.fn(async (_args: string, signal: AbortSignal, ctx?: ActionContext) => {
      await new Promise((r) => setTimeout(r, 20));
      return { aborted: signal.aborted, key: ctx?.idempotencyKey };
    });
    const outcomes = await polluted(
      { dedupe: true, idempotencyKey: true, optimistic, rollback, timeout: 1, sensitive: true },
      async () => {
        const action = defineAction({ name: "test.polluted.misc", error: false, run });
        return Promise.all([action.dispatch("a").outcome, action.dispatch("a").outcome]);
      },
    );
    const value = { aborted: false, key: undefined };
    expect(outcomes).toMatchObject([
      { status: "success", value },
      { status: "success", value },
    ]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(optimistic).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(getActionLog().map((i) => i.args)).toEqual(["a", "a"]);
  });

  it("still takes a retry its class supplies", async () => {
    const run = vi.fn(fail);
    class Def {
      readonly name = "test.polluted.class";
      readonly error = false as const;
      readonly run = run;
      get retry() {
        return { count: 1, delay: 1 };
      }
      retryable(): boolean {
        return true;
      }
    }
    await polluted(
      { retry: { count: 3, delay: 1 } },
      () => defineAction(new Def()).dispatch(undefined).outcome,
    );
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("calls every function member its class supplies with the definition as this", async () => {
    type Member = "dedupe" | "success" | "error" | "onSuccess" | "onError" | "onSettled";
    const selves: Partial<Record<Member, unknown>> = {};
    class Def {
      readonly name = "test.class.this";
      readonly run = (ok: boolean): Promise<number> => (ok ? Promise.resolve(1) : fail());
      dedupe(ok: boolean): string {
        selves.dedupe = this;
        return String(ok);
      }
      success(): string {
        selves.success = this;
        return "saved";
      }
      error(): string {
        selves.error = this;
        return "failed";
      }
      onSuccess(): void {
        selves.onSuccess = this;
      }
      onError(): void {
        selves.onError = this;
      }
      onSettled(): void {
        selves.onSettled = this;
      }
    }
    const def = new Def();
    const action = defineAction(def);
    expect(await action.dispatch(true).outcome).toMatchObject({ status: "success" });
    expect(await action.dispatch(false).outcome).toMatchObject({ status: "error" });
    expect(selves).toEqual({
      dedupe: def,
      success: def,
      error: def,
      onSuccess: def,
      onError: def,
      onSettled: def,
    });
    expect(notifySuccess).toHaveBeenCalledWith("saved");
  });
});

describe("an apiAction definition under a polluted Object.prototype", () => {
  it("is not retried by a retry and retryable the definition omits", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 503 })));
    const outcome = await polluted({ retry: { count: 3, delay: 1 }, retryable: () => true }, () => {
      configureApi({ fetchFn });
      return apiAction<void, unknown>({
        name: "test.polluted.api",
        error: false,
        request: () => ({ method: "POST", path: "/polluted", body: { password: "x" } }),
      }).dispatch(undefined).outcome;
    });
    expect(outcome).toMatchObject({ status: "error", error: { status: 503 } });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("sends no Idempotency-Key the definition does not ask for", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })));
    await polluted({ idempotencyKey: "smuggled" }, () => {
      configureApi({ fetchFn });
      return apiAction<void, unknown>({
        name: "test.polluted.idem",
        request: () => ({ method: "POST", path: "/polluted", body: { a: 1 } }),
      }).dispatch(undefined).outcome;
    });
    const init = fetchFn.mock.calls[0]?.[1];
    expect(new Headers(init?.headers).has("Idempotency-Key")).toBe(false);
  });
});

describe("action helpers under a polluted Object.prototype", () => {
  it("decodes with no decode the apiAction definition omits", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ a: 1 })));
    const outcome = await polluted({ decode: () => "smuggled" }, () => {
      configureApi({ fetchFn });
      return apiAction<void, unknown>({
        name: "test.polluted.decode",
        request: () => ({ method: "GET", path: "/polluted" }),
      }).dispatch(undefined).outcome;
    });
    expect(outcome).toMatchObject({ status: "success", value: { a: 1 } });
  });

  it("gives an ActionError no status, code or cause its options omit", async () => {
    const err = await polluted({ status: 500, code: "smuggled", cause: "smuggled" }, () =>
      Promise.resolve(new ActionError("down", {})),
    );
    expect([err.status, err.code, err.cause]).toEqual([undefined, undefined, undefined]);
  });

  it("polls with no signal, onPoll or maxAttempts its options omit", async () => {
    const onPoll = vi.fn();
    let n = 0;
    const outcome = await polluted({ signal: AbortSignal.abort(), onPoll, maxAttempts: 1 }, () =>
      pollUntil(() => Promise.resolve(++n), { intervalMs: 1, until: (r: number) => r === 3 }),
    );
    expect(outcome).toEqual({ status: "done", result: 3 });
    expect(onPoll).toHaveBeenCalledTimes(0);
  });

  it("runs pollAction's first poll without a polluted onSuccess", async () => {
    const onSuccess = vi.fn();
    const run = vi.fn(() => Promise.resolve(1));
    const action = defineAction({ name: "test.polluted.poll", run });
    const stop = await polluted({ onSuccess }, async () => {
      const s = pollAction(action, undefined, { interval: 60_000 });
      await vi.waitFor(() => {
        expect(run).toHaveBeenCalledTimes(1);
      });
      await new Promise((r) => setTimeout(r, 0));
      return s;
    });
    stop();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it("debounces on the trailing edge when leading is polluted", async () => {
    const run = vi.fn(() => Promise.resolve(1));
    const action = defineAction({ name: "test.polluted.debounce", run });
    const debounced = await polluted({ leading: true }, () => {
      const d = debouncedDispatch(action, { wait: 60_000 });
      d(undefined);
      return Promise.resolve(d);
    });
    expect(run).not.toHaveBeenCalled();
    debounced.cancel();
  });

  it("marks a pending button busy as bindLoadingState's defaults say", async () => {
    let release!: () => void;
    const action = defineAction({
      name: "test.polluted.loading",
      run: () =>
        new Promise<void>((r) => {
          release = r;
        }),
    });
    const btn = document.createElement("button");
    const pending = await polluted({ preserveAriaBusy: true, pendingClass: "smuggled" }, () => {
      bindLoadingState("test.polluted.loading", btn, {});
      // Wrapped: the handle is a promise, which Promise.resolve would wait on.
      return Promise.resolve({ handle: action.dispatch(undefined) });
    });
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(btn.classList.contains("smuggled")).toBe(false);
    release();
    await pending.handle;
  });

  it("renders withAsyncFeedback's default pending glyph when renderPending is polluted", async () => {
    const btn = document.createElement("button");
    btn.textContent = "Save";
    document.body.append(btn);
    let during = "";
    try {
      await polluted({ renderPending: () => document.createTextNode("smuggled") }, () =>
        withAsyncFeedback(
          btn,
          () => {
            during = btn.textContent;
            return Promise.resolve();
          },
          { resetMs: 0 },
        ),
      );
    } finally {
      btn.remove();
    }
    expect(during).not.toContain("smuggled");
  });
});
