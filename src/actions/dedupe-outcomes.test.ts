// A joiner must inherit the primary's cancellation on both shapes of cancel,
// and must still settle when the primary never got as far as an outcome.
import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import type { ActionOutcome } from "./types.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  _resetApiConfigForTest();
  vi.clearAllMocks();
});

/** Turns a never-resolving outcome into a fast failure instead of a timeout. */
function outcomeOrPending<T>(outcome: Promise<ActionOutcome<T>>): Promise<ActionOutcome<T>> {
  return Promise.race([
    outcome,
    new Promise<ActionOutcome<T>>((r) => {
      setTimeout(() => {
        r({ status: "error", error: { message: "outcome never settled" } });
      }, 20);
    }),
  ]);
}

describe("deduped joiner of a cancelled primary", () => {
  it("reports cancelled when the primary's run rejects on abort", async () => {
    const action = defineAction<void, string>({
      name: "dedupe.cancel_rejecting_run",
      dedupe: true,
      error: false,
      run: (_args, signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    });

    const primary = action.dispatch();
    const joiner = action.dispatch();
    primary.abort();

    await expect(outcomeOrPending(joiner.outcome)).resolves.toEqual({ status: "cancelled" });
    await expect(primary.outcome).resolves.toEqual({ status: "cancelled" });
  });

  it("reports success to both when the primary's run completes after the abort", async () => {
    let release!: (v: string) => void;
    const gate = new Promise<string>((r) => {
      release = r;
    });
    const action = defineAction<void, string>({
      name: "dedupe.cancel_blind_run",
      dedupe: true,
      error: false,
      // Signal-blind: run finishes even though the dispatch was cancelled.
      run: async () => gate,
    });

    const primary = action.dispatch();
    const joiner = action.dispatch();
    primary.abort();
    release("late");

    await expect(outcomeOrPending(joiner.outcome)).resolves.toEqual({
      status: "success",
      value: "late",
    });
    await expect(primary.outcome).resolves.toEqual({
      status: "success",
      value: "late",
      attempts: 1,
    });
  });
});

describe("deduped joiner of a write cancelled after it was sent", () => {
  it("carries the primary's mayHaveRun", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    configureApi({ fetchFn });
    const action = apiAction<string>({
      name: "dedupe.cancel_sent_write",
      request: (id) => ({ method: "POST", path: `/api/notes/${id}`, body: {} }),
      dedupe: true,
      networkMode: "always",
      error: false,
    });

    const primary = action.dispatch("n1");
    const joiner = action.dispatch("n1");
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    primary.abort();

    const want = { status: "cancelled", mayHaveRun: true };
    await expect(primary.outcome).resolves.toEqual(want);
    await expect(outcomeOrPending(joiner.outcome)).resolves.toEqual(want);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("deduped joiner of a primary that threw before running", () => {
  it("fires the joiner's onSettled when the primary's idempotencyKey throws", async () => {
    const settled: string[] = [];
    const action = defineAction<void, string>({
      name: "dedupe.primary_setup_throws",
      dedupe: true,
      error: false,
      idempotencyKey: () => {
        throw new Error("key generator failed");
      },
      run: async () => "never reached",
    });

    const primary = action.dispatch();
    // The primary's own promise rejects here, which is the state the joiner has
    // to recover from; its rejection is not this test's subject.
    primary.catch(() => undefined);
    const joiner = action.dispatch(undefined, {
      onSettled: () => {
        settled.push("joiner");
      },
    });

    await expect(joiner).resolves.toBeNull();
    expect(settled).toEqual(["joiner"]);
  });

  it("reports the primary's thrown setup error as the joiner's outcome", async () => {
    const action = defineAction<void, string>({
      name: "dedupe.primary_setup_throws_outcome",
      dedupe: true,
      error: false,
      idempotencyKey: () => {
        throw new Error("key generator failed");
      },
      run: async () => "never reached",
    });

    const primary = action.dispatch();
    primary.catch(() => undefined);
    const joiner = action.dispatch();

    await expect(outcomeOrPending(joiner.outcome)).resolves.toMatchObject({
      status: "error",
      error: { message: "key generator failed" },
    });
  });
});

describe("dedupe: false", () => {
  it("keeps two concurrent dispatches with identical args independent", async () => {
    let calls = 0;
    let release!: (v: string) => void;
    const gate = new Promise<string>((r) => {
      release = r;
    });
    const action = defineAction<{ id: string }, string>({
      name: "dedupe.disabled",
      dedupe: false,
      run: async () => {
        calls += 1;
        return gate;
      },
    });

    const first = action.dispatch({ id: "same" });
    const second = action.dispatch({ id: "same" });
    release("ok");
    await Promise.all([first, second]);

    expect(calls).toBe(2);
  });
});
