import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetForTest as resetCleanup } from "./cleanup.js";
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { ActionError, retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import { _resetForTest as resetRegistry } from "./registry.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.mocked(notifyError).mockClear();
});

const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

/** A keyed custom run() whose reply is lost, as a run() keeps its Retry: `replayUntil` set itself. */
const keyedRun = (replayUntil: number) => {
  const run = vi.fn(() =>
    Promise.reject(
      new ActionError("lost", { status: 0, code: "network", mayHaveRun: true, replayUntil }),
    ),
  );
  const rollback = vi.fn();
  const action = defineAction<string, void, string>({
    name: "test.custom_run",
    run,
    idempotencyKey: true,
    retryable: retryNetwork,
    retry: { count: 2, delay: 1 },
    networkMode: "always",
    optimistic: () => "op",
    rollback,
  });
  return { action, run, rollback };
};

describe("defineAction, a keyed custom run() that may have run", () => {
  it("is never replayed automatically and offers Retry until its replayUntil", async () => {
    const until = Date.now() + 60_000;
    const { action, run, rollback } = keyedRun(until);
    const outcome = await action.dispatch("n1").outcome;
    expect(run).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(rollback).not.toHaveBeenCalled();
    expect(retryOf(0)?.until).toBe(until);
  });

  it("with a replayUntil that never ends, keeps its uncertainty and is sent once", async () => {
    const { action, run, rollback } = keyedRun(Infinity);
    const outcome = await action.dispatch("n1").outcome;
    expect(run).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "lost", code: "network", mayHaveRun: true },
    });
    expect(rollback).not.toHaveBeenCalled();
  });
});

describe("defineAction with a timeout", () => {
  it.each([
    ["finishes in time", 5, { status: "success", value: "done", attempts: 1 }],
    ["times out", undefined, { status: "error", error: { code: "timeout" } }],
  ] as const)(
    "where the platform has no AbortSignal.any, a run that %s settles so",
    { timeout: 2000 },
    async (_case, finishMs, want) => {
      const any = Object.getOwnPropertyDescriptor(AbortSignal, "any");
      Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true });
      try {
        const action = defineAction<void, string>({
          name: "test.timeout_floor",
          // Settles on its own only after finishMs; otherwise only its signal ends it.
          run: (_a, signal) =>
            new Promise((resolve, reject) => {
              signal.addEventListener("abort", () => {
                reject(new ActionError("timed out", { code: "timeout" }));
              });
              if (finishMs !== undefined) {
                setTimeout(() => {
                  resolve("done");
                }, finishMs);
              }
            }),
          timeout: 50,
        });
        expect(await action.dispatch().outcome).toMatchObject(want);
      } finally {
        Object.defineProperty(AbortSignal, "any", any ?? { value: undefined, configurable: true });
      }
    },
  );
});
