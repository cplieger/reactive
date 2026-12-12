import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry, subscribeByName, getActionLog } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { ActionError, retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import {
  _resetTransportForTest,
  configureTransport,
  IDEMPOTENCY_COMMAND_FIELD,
  transportAction,
} from "./transport.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("definition-level callbacks (TanStack pattern)", () => {
  it("onSuccess fires on every successful dispatch", async () => {
    const defOnSuccess = vi.fn();
    const action = defineAction({
      name: "def.ok",
      run: async (n: number) => n * 3,
      onSuccess: defOnSuccess,
    });
    await action.dispatch(2);
    await action.dispatch(4);
    expect(defOnSuccess).toHaveBeenCalledTimes(2);
    expect(defOnSuccess).toHaveBeenCalledWith(6, 2);
    expect(defOnSuccess).toHaveBeenCalledWith(12, 4);
  });

  it("onError fires on every failed dispatch", async () => {
    const defOnError = vi.fn();
    const action = defineAction({
      name: "def.err",
      run: async () => {
        throw new ActionError("boom");
      },
      onError: defOnError,
    });
    await action.dispatch("x");
    expect(defOnError).toHaveBeenCalledWith(expect.objectContaining({ message: "boom" }), "x");
  });

  it("onError does NOT fire on cancellation", async () => {
    const defOnError = vi.fn();
    const action = defineAction({
      name: "def.cancel-no-err",
      run: (_a, signal) =>
        new Promise<void>((_, rej) => {
          signal.addEventListener("abort", () => rej(new Error("aborted")));
        }),
      onError: defOnError,
    });
    const p = action.dispatch("a");
    action.cancel();
    await p;
    expect(defOnError).not.toHaveBeenCalled();
  });

  it("onSettled fires on success, error, and cancellation", async () => {
    const defOnSettled = vi.fn();
    const okAction = defineAction({
      name: "def.settled.ok",
      run: async () => "r",
      onSettled: defOnSettled,
    });
    await okAction.dispatch("s");
    expect(defOnSettled).toHaveBeenCalledWith("s");

    defOnSettled.mockClear();
    const errAction = defineAction({
      name: "def.settled.err",
      run: async () => {
        throw new ActionError("e");
      },
      onSettled: defOnSettled,
    });
    await errAction.dispatch("e");
    expect(defOnSettled).toHaveBeenCalledWith("e");

    defOnSettled.mockClear();
    const cancelAction = defineAction({
      name: "def.settled.cancel",
      run: (_a, signal) =>
        new Promise<void>((_, rej) => {
          signal.addEventListener("abort", () => rej(new Error("aborted")));
        }),
      onSettled: defOnSettled,
    });
    const p = cancelAction.dispatch("c");
    cancelAction.cancel();
    await p;
    expect(defOnSettled).toHaveBeenCalledWith("c");
  });

  it("definition-level fires BEFORE per-dispatch callbacks", async () => {
    const order: string[] = [];
    const action = defineAction({
      name: "def.order",
      run: async () => "ok",
      onSuccess: () => {
        order.push("def");
      },
    });
    await action.dispatch("a", {
      onSuccess: () => {
        order.push("dispatch");
      },
    });
    expect(order).toEqual(["def", "dispatch"]);
  });

  it("throwing in definition-level callback is caught", async () => {
    const consoleErr = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const action = defineAction({
      name: "def.throw",
      run: async () => "ok",
      onSuccess: () => {
        throw new Error("def boom");
      },
    });
    const result = await action.dispatch("a");
    expect(result).toBe("ok");
    expect(consoleErr).toHaveBeenCalled();
    consoleErr.mockRestore();
  });
});

describe("per-dispatch abort handle (RTK pattern)", () => {
  it("dispatch() returns a DispatchHandle with abort()", () => {
    const action = defineAction({ name: "handle.shape", run: async () => "ok" });
    const handle = action.dispatch("a");
    expect(handle).toBeInstanceOf(Promise);
    expect(typeof handle.abort).toBe("function");
  });

  it("abort() cancels only the specific dispatch", async () => {
    const resolvers: ((v: string) => void)[] = [];
    const action = defineAction({
      name: "handle.specific",
      run: (_args, signal) =>
        new Promise<string>((resolve, reject) => {
          resolvers.push(resolve);
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    });
    const h1 = action.dispatch("a");
    const h2 = action.dispatch("b");
    // Wait for both run() calls to register
    await new Promise((r) => setTimeout(r, 10));
    h1.abort();
    resolvers[1]!("two");
    const [r1, r2] = await Promise.all([h1, h2]);
    expect(r1).toBeNull(); // aborted
    expect(r2).toBe("two"); // unaffected
  });

  it("abort() after settlement does not re-fire settle callbacks", async () => {
    const onSettled = vi.fn();
    const action = defineAction({ name: "handle.after_settle", run: async () => "done" });
    const handle = action.dispatch("a", { onSettled });
    const result = await handle;
    expect(result).toBe("done");
    expect(onSettled).toHaveBeenCalledTimes(1);
    handle.abort(); // post-settlement abort must be a no-op
    await Promise.resolve();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("double abort() neither throws nor double-fires settle callbacks", async () => {
    const onSettled = vi.fn();
    const action = defineAction({
      name: "handle.double_abort",
      run: (_args, signal) =>
        new Promise<string>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          setTimeout(() => resolve("late"), 1000);
        }),
    });
    const handle = action.dispatch("x", { onSettled });
    handle.abort();
    handle.abort();
    const result = await handle;
    expect(result).toBeNull();
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("abort() records a run that honours its signal as cancelled", async () => {
    const run = vi.fn(
      (_args: string, signal: AbortSignal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        }),
    );
    const action = defineAction({ name: "handle.abort_in_flight", run });
    const handle = action.dispatch("x");
    handle.abort();
    const result = await handle;
    expect(result).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    expect(getActionLog().find((e) => e.name === "handle.abort_in_flight")?.status).toBe(
      "cancelled",
    );
  });
});

describe("timeout option on ActionDefinition", () => {
  it("aborts run() after timeout ms", async () => {
    const action = defineAction({
      name: "timeout.expire",
      timeout: 50,
      run: (_args, signal) =>
        new Promise<string>((resolve, reject) => {
          const t = setTimeout(() => resolve("late"), 200);
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            reject(signal.reason);
          });
        }),
    });
    const result = await action.dispatch("x");
    expect(result).toBeNull(); // timed out
  });

  it("does not abort if run() completes within timeout", async () => {
    const action = defineAction({
      name: "timeout.ok",
      timeout: 500,
      run: async () => "fast",
    });
    const result = await action.dispatch("x");
    expect(result).toBe("fast");
  });

  it("classifies a timeout as an error with code 'timeout', not 'cancelled'", async () => {
    const action = defineAction({
      name: "timeout.error_code",
      timeout: 10,
      run: (_a, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const result = await action.dispatch("x");
    expect(result).toBeNull();
    const entry = getActionLog().find(
      (e) => e.name === "timeout.error_code" && e.status !== "pending",
    );
    expect(entry?.status).toBe("error");
    expect(entry?.error?.code).toBe("timeout");
  });

  it("reports error code 'timeout' when the timeout fires during retry backoff", async () => {
    let attempt = 0;
    const action = defineAction({
      name: "timeout.during_backoff",
      timeout: 80,
      retry: { count: 3, delay: 200 },
      retryable: () => true,
      run: async () => {
        attempt++;
        throw new Error("transient");
      },
    });
    const result = await action.dispatch("x");
    expect(result).toBeNull();
    const entry = getActionLog().find((e) => e.name === "timeout.during_backoff");
    expect(entry?.status).toBe("error");
    expect(entry?.error?.code).toBe("timeout");
    expect(attempt).toBeGreaterThanOrEqual(1);
  });

  it("cancelling before the timeout fires leaves no dangling timeout error", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const action = defineAction({
      name: "timeout.cancel_before",
      timeout: 5000,
      run: (_a, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    });
    const handle = action.dispatch("x", { onError });
    handle.abort();
    const result = await handle;
    expect(result).toBeNull();
    // Advancing past the original timeout must not produce a late error callback.
    await vi.advanceTimersByTimeAsync(10000);
    expect(onError).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("subscribeByName (public API)", () => {
  it("receives events only for the named action", async () => {
    const events: string[] = [];
    subscribeByName("sub.target", (inst) => {
      events.push(inst.status);
    });
    const target = defineAction({ name: "sub.target", run: async () => "ok" });
    const other = defineAction({ name: "sub.other", run: async () => "ok" });
    await target.dispatch("a");
    await other.dispatch("b");
    expect(events).toEqual(["pending", "success"]);
  });

  it("unsubscribe stops events", async () => {
    const events: string[] = [];
    const unsub = subscribeByName("sub.unsub", (inst) => {
      events.push(inst.status);
    });
    const action = defineAction({ name: "sub.unsub", run: async () => "ok" });
    await action.dispatch("a");
    unsub();
    await action.dispatch("b");
    expect(events).toEqual(["pending", "success"]);
  });
});

describe("getActionLog (public API)", () => {
  it("returns recent action instances", async () => {
    const action = defineAction({ name: "log.test", run: async () => "r" });
    await action.dispatch("a");
    const log = getActionLog();
    expect(log.length).toBeGreaterThanOrEqual(1);
    expect(log.some((e) => e.name === "log.test" && e.status === "success")).toBe(true);
  });
});

describe("a definition timeout the run words as its own abort", () => {
  const hangThen =
    (reason: () => unknown) =>
    (_a: string, signal: AbortSignal): Promise<string> =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(reason()), { once: true });
      });

  it("ends timeout, status 0, for a run rejecting with an AbortError", async () => {
    const action = defineAction({
      name: "timeout.own_abort",
      timeout: 20,
      run: hangThen(() => new DOMException("aborted", "AbortError")),
    });
    const outcome = await action.dispatch("x").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, message: "aborted" },
    });
  });

  it("ends timeout for a cancelled-coded ActionError, keeping its message and flags", async () => {
    const action = defineAction({
      name: "timeout.cancelled_coded",
      timeout: 20,
      run: hangThen(
        () =>
          new ActionError("stopped", {
            code: "cancelled",
            mayHaveRun: true,
            manualRetry: true,
            replayUntil: Date.now() + 60_000,
          }),
      ),
    });
    const outcome = await action.dispatch("x").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: {
        code: "timeout",
        status: 0,
        message: "stopped",
        mayHaveRun: true,
        manualRetry: true,
      },
    });
    expect(outcome.status === "error" && outcome.error).not.toBeInstanceOf(ActionError);
    expect(outcome.status === "error" && outcome.error.replayUntil).toBeGreaterThan(Date.now());
  });

  it("stays cancelled when handle.abort() stops the run before the timeout", async () => {
    const action = defineAction({
      name: "timeout.abort_first",
      timeout: 5000,
      run: hangThen(() => new ActionError("stopped", { code: "cancelled", mayHaveRun: true })),
    });
    const handle = action.dispatch("x");
    handle.abort();
    await expect(handle.outcome).resolves.toEqual({ status: "cancelled", mayHaveRun: true });
  });

  it("stays cancelled, with no Retry, when a dispatch signal's TimeoutError stops the run", async () => {
    const action = defineAction({
      name: "timeout.signal_timeout",
      timeout: 5000,
      idempotencyKey: true,
      retryable: retryNetwork,
      error: "Save failed",
      run: hangThen(
        () =>
          new ActionError("stopped", {
            code: "cancelled",
            mayHaveRun: true,
            replayUntil: Date.now() + 60_000,
          }),
      ),
    });
    const outcome = await action.dispatch("x", { signal: AbortSignal.timeout(20) }).outcome;
    expect(outcome).toEqual({ status: "cancelled", mayHaveRun: true });
    const notice = vi.mocked(notifyError).mock.calls[0]?.[0];
    expect(notice?.error.code).toBe("cancelled");
    expect(notice?.retry).toBeUndefined();
  });

  it("keeps a code other than cancelled", async () => {
    const action = defineAction({
      name: "timeout.other_code",
      timeout: 20,
      run: hangThen(() => new ActionError("bad gateway", { status: 502, code: "upstream" })),
    });
    const outcome = await action.dispatch("x").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "upstream", status: 502 } });
  });
});

describe("a keyed replay transportAction whose definition timeout fires after the send", () => {
  afterEach(() => {
    _resetTransportForTest();
  });

  it("ends timeout as a plain snapshot with a live window, and its Retry resends under the same key", async () => {
    const keys: unknown[] = [];
    configureTransport((cmd, opts) => {
      keys.push(cmd[IDEMPOTENCY_COMMAND_FIELD]);
      if (keys.length > 1) {
        return Promise.resolve({ ok: true, status: 200 });
      }
      return new Promise((resolve) => {
        opts.signal.addEventListener(
          "abort",
          () => {
            resolve({ ok: false, status: 0, code: "cancelled" });
          },
          { once: true },
        );
      });
    });
    const action = transportAction<string>({
      name: "timeout.keyed_replay",
      command: (id) => ({ type: "save", id }),
      error: "Save failed",
      idempotencyKey: true,
      replay: { windowMs: 60_000 },
      retryable: () => true,
      timeout: 20,
    });
    const outcome = await action.dispatch("x").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, mayHaveRun: true },
    });
    expect(outcome.status === "error" && outcome.error).not.toBeInstanceOf(ActionError);
    expect(outcome.status === "error" && outcome.error.replayUntil).toBeGreaterThan(Date.now());
    vi.mocked(notifyError).mock.calls[0]?.[0]?.retry?.onClick();
    await vi.waitFor(() => {
      expect(keys).toHaveLength(2);
    });
    expect(keys[1]).toBe(keys[0]);
    expect(typeof keys[0]).toBe("string");
  });
});
