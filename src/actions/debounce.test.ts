import { describe, it, expect, vi, beforeEach } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { createRoot } from "../index.js";
import { debouncedDispatch, type DebouncedDispatch } from "./debounce.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  vi.useFakeTimers();
});

function makeAction() {
  const run = vi.fn(async (args: string) => args);
  const action = defineAction({ name: "test.debounce", run });
  return { action, run };
}

describe("debouncedDispatch — trailing (default)", () => {
  it("dispatches after the wait period", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledWith("a", expect.anything(), expect.anything());
  });

  it("coalesces rapid calls — only last args dispatched", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 50 });
    debounced("a");
    debounced("b");
    debounced("c");
    vi.advanceTimersByTime(50);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("c", expect.anything(), expect.anything());
  });

  it("cancel() prevents the pending dispatch", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    debounced.cancel();
    vi.advanceTimersByTime(200);
    expect(run).not.toHaveBeenCalled();
  });

  it("flush() fires immediately with pending args", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("x");
    kept.push(debounced.flush());
    expect(run).toHaveBeenCalledWith("x", expect.anything(), expect.anything());
    await Promise.all(kept);
  });

  it("flush(args) overrides pending args", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("old");
    kept.push(debounced.flush("override"));
    expect(run).toHaveBeenCalledWith("override", expect.anything(), expect.anything());
    await Promise.all(kept);
  });

  it("isPending() reflects scheduled state", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    expect(debounced.isPending()).toBe(false);
    debounced("a");
    expect(debounced.isPending()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(debounced.isPending()).toBe(false);
  });
});

describe("debouncedDispatch — leading", () => {
  it("fires immediately on first call", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("first");
    expect(run).toHaveBeenCalledWith("first", expect.anything(), expect.anything());
  });

  it("suppresses calls within the cooldown window", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    debounced("b");
    debounced("c");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("a", expect.anything(), expect.anything());
  });

  it("fires trailing with last suppressed args after cooldown", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    debounced("b");
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith("b", expect.anything(), expect.anything());
  });

  it("cancel after leading fire prevents trailing fire", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    debounced("b");
    debounced.cancel();
    vi.advanceTimersByTime(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("isPending() is false during the cooldown window when nothing is scheduled", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    expect(debounced.isPending()).toBe(false);
    vi.advanceTimersByTime(100);
    expect(debounced.isPending()).toBe(false);
  });

  it("isPending() is true only while a suppressed call waits for the trailing fire", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    expect(debounced.isPending()).toBe(false);
    debounced("b");
    expect(debounced.isPending()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(debounced.isPending()).toBe(false);
  });
});

describe("debouncedDispatch — flush() releases the timer and the pending flag", () => {
  it("leaves no timer armed after flushing a scheduled dispatch", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    expect(vi.getTimerCount()).toBe(1);
    kept.push(debounced.flush());
    expect(vi.getTimerCount()).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    await Promise.all(kept);
  });

  it("does not fire a second time when the original wait elapses", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    kept.push(debounced.flush());
    vi.advanceTimersByTime(500);
    expect(run).toHaveBeenCalledTimes(1);
    await Promise.all(kept);
  });

  it("does not pull a later scheduled dispatch forward onto the discarded timer", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    kept.push(debounced.flush());
    vi.advanceTimersByTime(50);
    debounced("b");
    vi.advanceTimersByTime(50);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith("b", expect.anything(), expect.anything());
    await Promise.all(kept);
  });

  it("reports isPending() false once flushed", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    expect(debounced.isPending()).toBe(true);
    kept.push(debounced.flush());
    expect(debounced.isPending()).toBe(false);
    await Promise.all(kept);
  });

  it("counts as a leading-edge fire, so the next call is suppressed into the cooldown", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);

    kept.push(debounced.flush("f"));
    expect(run).toHaveBeenCalledTimes(2);

    debounced("b");
    // The flush restarted the quiet window, so "b" waits for the trailing edge.
    expect(run).toHaveBeenCalledTimes(2);
    expect(debounced.isPending()).toBe(true);

    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenLastCalledWith("b", expect.anything(), expect.anything());
    await Promise.all(kept);
  });
});

describe("debouncedDispatch — an action whose args are undefined", () => {
  // Scheduled args ARE `undefined` here, so "nothing coalesced" can't be
  // spelled with `undefined` without silently dropping a real call.
  function makeVoidAction() {
    const run = vi.fn(() => Promise.resolve("ok"));
    const action = defineAction<undefined, string>({ name: "test.debounce.void", run });
    return { action, run };
  }

  it("dispatches a trailing call whose args are undefined", () => {
    const { action, run } = makeVoidAction();
    const debounced = debouncedDispatch<undefined, string>(action, { wait: 100 });
    debounced(undefined);
    expect(debounced.isPending()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(debounced.isPending()).toBe(false);
  });

  it("fires the coalesced undefined-args call at the trailing edge of a leading window", () => {
    const { action, run } = makeVoidAction();
    const debounced = debouncedDispatch<undefined, string>(action, { wait: 100, leading: true });
    debounced(undefined);
    expect(run).toHaveBeenCalledTimes(1);
    debounced(undefined);
    expect(debounced.isPending()).toBe(true);
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(2);
    expect(debounced.isPending()).toBe(false);
  });

  it("flushes a pending undefined-args call", async () => {
    const kept: (PromiseLike<unknown> | undefined)[] = [];
    const { action, run } = makeVoidAction();
    const debounced = debouncedDispatch<undefined, string>(action, { wait: 100 });
    debounced(undefined);
    kept.push(debounced.flush());
    expect(run).toHaveBeenCalledTimes(1);
    expect(debounced.isPending()).toBe(false);
    await Promise.all(kept);
  });

  it("still treats a cooldown that closes on an empty queue as nothing to fire", () => {
    const { action, run } = makeVoidAction();
    const debounced = debouncedDispatch<undefined, string>(action, { wait: 100, leading: true });
    debounced(undefined);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(debounced.isPending()).toBe(false);
    expect(debounced.flush()).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("debouncedDispatch — cancel() releases the timer and the pending flag", () => {
  it("leaves no timer armed after cancelling a scheduled dispatch", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    expect(vi.getTimerCount()).toBe(1);
    debounced.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer armed after cancelling a leading-edge cooldown", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100, leading: true });
    debounced("a");
    expect(vi.getTimerCount()).toBe(1);
    debounced.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports isPending() false once cancelled", () => {
    const { action } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    expect(debounced.isPending()).toBe(true);
    debounced.cancel();
    expect(debounced.isPending()).toBe(false);
  });
});

describe("debouncedDispatch — under a reactive owner", () => {
  function underRoot(leading = false) {
    const { action, run } = makeAction();
    let debounced!: DebouncedDispatch<string>;
    const disposeRoot = createRoot((dispose) => {
      debounced = debouncedDispatch(action, { wait: 100, leading });
      return dispose;
    });
    return { debounced, disposeRoot, run };
  }

  it("drops the scheduled dispatch when its owner is disposed, and dispatches nothing after", () => {
    const { debounced, disposeRoot, run } = underRoot();
    debounced("a");
    disposeRoot();
    expect(vi.getTimerCount()).toBe(0);
    expect(debounced.isPending()).toBe(false);

    debounced("b");
    expect(debounced.flush("c")).toBeUndefined();
    debounced.cancel();
    vi.advanceTimersByTime(500);
    expect(run).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends a leading-edge cooldown with its owner", () => {
    const { debounced, disposeRoot, run } = underRoot(true);
    debounced("a");
    debounced("b");
    expect(run).toHaveBeenCalledTimes(1);

    disposeRoot();
    expect(vi.getTimerCount()).toBe(0);
    debounced("c");
    vi.advanceTimersByTime(500);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("arms no cooldown when a leading dispatch disposes its own owner", () => {
    const run = vi.fn(async (args: string) => {
      disposeRoot();
      return args;
    });
    const action = defineAction({ name: "test.debounce.self_dispose", run });
    let debounced!: DebouncedDispatch<string>;
    const disposeRoot = createRoot((dispose) => {
      debounced = debouncedDispatch(action, { wait: 100, leading: true });
      return dispose;
    });

    debounced("a");
    expect(run).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(debounced.isPending()).toBe(false);
  });

  it("keeps working outside any owner", () => {
    const { action, run } = makeAction();
    const debounced = debouncedDispatch(action, { wait: 100 });
    debounced("a");
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
