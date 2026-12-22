import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ASYNC_TIMING, withAsyncFeedback } from "./index.js";
import type { AsyncStatus } from "./index.js";

const busyDelay = 150;
const busyMin = 400;
const successHold = 1600;

interface Drawn {
  readonly status: AsyncStatus;
  readonly attr: string | null;
  readonly ariaBusy: string | null;
  readonly disabled: boolean;
  readonly ariaDisabled: string | null;
  readonly focused: boolean;
}

/** A focused button in the page, and every `draw` call with the button as it was then. */
function setup(): { btn: HTMLButtonElement; drawn: Drawn[]; draw: (s: AsyncStatus) => void } {
  const btn = document.createElement("button");
  btn.textContent = "Save";
  document.body.append(btn);
  btn.focus();
  const drawn: Drawn[] = [];
  const draw = (status: AsyncStatus): void => {
    drawn.push({
      status,
      attr: btn.getAttribute("data-async-status"),
      ariaBusy: btn.getAttribute("aria-busy"),
      disabled: btn.disabled,
      ariaDisabled: btn.getAttribute("aria-disabled"),
      focused: document.activeElement === btn,
    });
  };
  return { btn, drawn, draw };
}

/** Work that settles when the test says so. */
function deferred(): {
  work: () => Promise<void>;
  resolve: () => void;
  reject: (e: unknown) => void;
} {
  let resolve = (): void => undefined;
  let reject = (_: unknown): void => undefined;
  const p = new Promise<void>((res, rej) => {
    resolve = () => res();
    reject = rej;
  });
  return { work: vi.fn(() => p), resolve, reject };
}

/** Whether `p` has settled, after the microtasks queued so far run. */
async function settled(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  await vi.advanceTimersByTimeAsync(0);
  return done;
}

function statusOf(btn: HTMLButtonElement): string | null {
  return btn.getAttribute("data-async-status");
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("ASYNC_TIMING", () => {
  it("holds the shared numbers, frozen", () => {
    expect(ASYNC_TIMING).toEqual({ busyDelay, busyMin, successHold });
    expect(Object.isFrozen(ASYNC_TIMING)).toBe(true);
  });
});

describe("withAsyncFeedback", () => {
  it("marks the press pending at once and shows busy only once the work has run 150 ms", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn, draw, drawn } = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw }));
    expect(w.work).toHaveBeenCalledOnce();
    expect(statusOf(btn)).toBe("pending");
    expect(btn.hasAttribute("aria-busy")).toBe(false);
    await vi.advanceTimersByTimeAsync(busyDelay - 1);
    expect(statusOf(btn)).toBe("pending");
    expect(btn.hasAttribute("aria-busy")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusOf(btn)).toBe("busy");
    expect(btn.getAttribute("aria-busy")).toBe("true");
    expect(drawn.map((d) => d.status)).toEqual(["pending", "busy"]);
    w.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("shows no busy state for work that ends within 150 ms", async () => {
    const { btn, draw, drawn } = setup();
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work, { draw });
    await vi.advanceTimersByTimeAsync(busyDelay - 1);
    w.resolve();
    await expect(run).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(successHold);
    expect(drawn.map((d) => d.status)).toEqual(["pending", "success", "rest"]);
    expect(drawn.every((d) => d.ariaBusy === null)).toBe(true);
  });

  it("holds a shown busy state at least 400 ms before success", async () => {
    const { btn, draw, drawn } = setup();
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work, { draw });
    await vi.advanceTimersByTimeAsync(busyDelay + 50);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin - 50 - 1);
    expect(statusOf(btn)).toBe("busy");
    expect(await settled(run)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(statusOf(btn)).toBe("success");
    await expect(run).resolves.toBe(true);
    expect(drawn.map((d) => d.status)).toEqual(["pending", "busy", "success"]);
  });

  it("goes straight to success when busy has shown 400 ms already", async () => {
    const { btn } = setup();
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work);
    await vi.advanceTimersByTimeAsync(busyDelay + busyMin + 100);
    w.resolve();
    await expect(run).resolves.toBe(true);
    expect(statusOf(btn)).toBe("success");
  });

  it("shows success for 1600 ms, then rests with neither attribute", async () => {
    const { btn, draw, drawn } = setup();
    const run = withAsyncFeedback(btn, () => Promise.resolve(), { draw });
    await expect(run).resolves.toBe(true);
    expect(statusOf(btn)).toBe("success");
    await vi.advanceTimersByTimeAsync(successHold - 1);
    expect(statusOf(btn)).toBe("success");
    await vi.advanceTimersByTimeAsync(1);
    expect(btn.hasAttribute("data-async-status")).toBe(false);
    expect(btn.hasAttribute("aria-busy")).toBe(false);
    expect(drawn.at(-1)?.status).toBe("rest");
  });

  it("takes successHold for the success state's length", async () => {
    const { btn } = setup();
    await withAsyncFeedback(btn, () => Promise.resolve(), { successHold: 300 });
    await vi.advanceTimersByTimeAsync(299);
    expect(statusOf(btn)).toBe("success");
    await vi.advanceTimersByTimeAsync(1);
    expect(statusOf(btn)).toBeNull();
  });

  it("goes from busy straight to rest with successHold 0", async () => {
    const { btn, draw, drawn } = setup();
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work, { draw, successHold: 0 });
    await vi.advanceTimersByTimeAsync(busyDelay);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin);
    await expect(run).resolves.toBe(true);
    expect(statusOf(btn)).toBeNull();
    expect(drawn.map((d) => d.status)).toEqual(["pending", "busy", "rest"]);
  });

  it("skips success with a negative successHold", async () => {
    const { btn, draw, drawn } = setup();
    await expect(
      withAsyncFeedback(btn, () => Promise.resolve(), { draw, successHold: -1 }),
    ).resolves.toBe(true);
    expect(statusOf(btn)).toBeNull();
    expect(drawn.map((d) => d.status)).toEqual(["pending", "rest"]);
  });

  it("writes data-async-status and aria-busy before each draw, aria-busy only while busy", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn, draw, drawn } = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw }));
    await vi.advanceTimersByTimeAsync(busyDelay);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin + successHold);
    expect(drawn.map((d) => [d.status, d.attr, d.ariaBusy])).toEqual([
      ["pending", "pending", null],
      ["busy", "busy", "true"],
      ["success", "success", null],
      ["rest", null, null],
    ]);
    await Promise.all(kept);
  });

  it("keeps the button enabled and focused, with no aria-disabled, in every state", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn, draw, drawn } = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw }));
    await vi.advanceTimersByTimeAsync(busyDelay);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin + successHold);
    expect(drawn).toHaveLength(4);
    expect(drawn.every((d) => !d.disabled && d.ariaDisabled === null && d.focused)).toBe(true);
    expect(document.activeElement).toBe(btn);
    await Promise.all(kept);
  });

  it("keeps focus through a failure", async () => {
    const { btn } = setup();
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work);
    await vi.advanceTimersByTimeAsync(busyDelay);
    w.reject(new Error("nope"));
    await expect(run).rejects.toThrow("nope");
    expect(document.activeElement).toBe(btn);
    expect(btn.disabled).toBe(false);
  });

  it("ignores a press while pending: resolves false without running the work", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn } = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work));
    const second = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(btn, second)).resolves.toBe(false);
    expect(second).not.toHaveBeenCalled();
    expect(statusOf(btn)).toBe("pending");
    w.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("ignores a press while busy, the 400 ms hold included", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn } = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work));
    await vi.advanceTimersByTimeAsync(busyDelay);
    const second = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(btn, second)).resolves.toBe(false);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin - 1);
    expect(statusOf(btn)).toBe("busy");
    await expect(withAsyncFeedback(btn, second)).resolves.toBe(false);
    expect(second).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("ends success on a press there, drawing rest, and starts the next run", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn, draw, drawn } = setup();
    await withAsyncFeedback(btn, () => Promise.resolve(), { draw });
    await vi.advanceTimersByTimeAsync(successHold - 100);
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw }));
    expect(w.work).toHaveBeenCalledOnce();
    expect(statusOf(btn)).toBe("pending");
    await vi.advanceTimersByTimeAsync(100);
    expect(statusOf(btn)).toBe("pending");
    await vi.advanceTimersByTimeAsync(busyDelay - 100);
    expect(statusOf(btn)).toBe("busy");
    expect(drawn.map((d) => d.status)).toEqual(["pending", "success", "rest", "pending", "busy"]);
    w.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("ends each call's draw on rest when a press takes over its success", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn } = setup();
    const first: AsyncStatus[] = [];
    const second: AsyncStatus[] = [];
    await withAsyncFeedback(btn, () => Promise.resolve(), { draw: (s) => first.push(s) });
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw: (s) => second.push(s) }));
    await vi.advanceTimersByTimeAsync(busyDelay);
    expect(first).toEqual(["pending", "success", "rest"]);
    expect(second).toEqual(["pending", "busy"]);
    w.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("ignores a takeover press when the ended call's rest draw pressed first", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn } = setup();
    const inner = deferred();
    const first: AsyncStatus[] = [];
    const draw = (status: AsyncStatus): void => {
      first.push(status);
      if (status === "rest") {
        kept.push(withAsyncFeedback(btn, inner.work));
      }
    };
    await withAsyncFeedback(btn, () => Promise.resolve(), { draw });
    const outer = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(btn, outer)).resolves.toBe(false);
    expect(outer).not.toHaveBeenCalled();
    expect(inner.work).toHaveBeenCalledOnce();
    expect(first).toEqual(["pending", "success", "rest"]);
    expect(statusOf(btn)).toBe("pending");
    await vi.advanceTimersByTimeAsync(busyDelay);
    expect(statusOf(btn)).toBe("busy");
    await vi.advanceTimersByTimeAsync(successHold);
    expect(statusOf(btn)).toBe("busy");
    inner.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("goes back to rest at once on failure and rejects with the same reason", async () => {
    const { btn, draw, drawn } = setup();
    const reason = new Error("refused");
    const w = deferred();
    const run = withAsyncFeedback(btn, w.work, { draw });
    await vi.advanceTimersByTimeAsync(busyDelay + 10);
    w.reject(reason);
    await expect(run).rejects.toBe(reason);
    expect(statusOf(btn)).toBeNull();
    expect(btn.hasAttribute("aria-busy")).toBe(false);
    expect(drawn.map((d) => d.status)).toEqual(["pending", "busy", "rest"]);
  });

  it("passes a failure while pending through, with no busy or error state", async () => {
    const { btn, draw, drawn } = setup();
    const reason = { code: "conflict" };
    const run = withAsyncFeedback(btn, () => Promise.reject(reason), { draw });
    await expect(run).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(busyDelay + busyMin + successHold);
    expect(drawn.map((d) => d.status)).toEqual(["pending", "rest"]);
  });

  it("passes a throw from work through the same way", async () => {
    const { btn } = setup();
    const reason = new TypeError("bad");
    const run = withAsyncFeedback(btn, () => {
      throw reason;
    });
    await expect(run).rejects.toBe(reason);
    expect(statusOf(btn)).toBeNull();
  });

  it("starts a fresh run after a failure", async () => {
    const { btn } = setup();
    await expect(withAsyncFeedback(btn, () => Promise.reject(new Error("x")))).rejects.toThrow();
    const again = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(btn, again)).resolves.toBe(true);
    expect(again).toHaveBeenCalledOnce();
  });

  it("announces nothing and leaves the button's content and the page alone", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn, draw } = setup();
    const label = btn.firstChild;
    const w = deferred();
    kept.push(withAsyncFeedback(btn, w.work, { draw }));
    await vi.advanceTimersByTimeAsync(busyDelay);
    w.resolve();
    await vi.advanceTimersByTimeAsync(busyMin);
    expect(statusOf(btn)).toBe("success");
    expect([...btn.childNodes]).toEqual([label]);
    expect([...document.body.children]).toEqual([btn]);
    expect(document.querySelector("[aria-live], [role='status'], [role='alert']")).toBeNull();
    await Promise.all(kept);
  });

  it("runs without a draw", async () => {
    const { btn } = setup();
    await expect(withAsyncFeedback(btn, () => Promise.resolve())).resolves.toBe(true);
    expect(statusOf(btn)).toBe("success");
  });

  it("logs a draw that throws and carries the cycle on", async () => {
    const { btn } = setup();
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const boom = new Error("draw");
    const run = withAsyncFeedback(btn, () => Promise.resolve(), {
      draw: () => {
        throw boom;
      },
    });
    await expect(run).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(successHold);
    expect(statusOf(btn)).toBeNull();
    expect(error).toHaveBeenCalledWith(expect.any(String), boom);
    error.mockRestore();
  });

  it("keeps a run started from a success draw busy, with its own presses ignored", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const { btn } = setup();
    const next = deferred();
    let pressed = false;
    const draw = (status: AsyncStatus): void => {
      if (status === "success" && !pressed) {
        pressed = true;
        kept.push(withAsyncFeedback(btn, next.work));
      }
    };
    await expect(withAsyncFeedback(btn, () => Promise.resolve(), { draw })).resolves.toBe(true);
    expect(next.work).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(successHold);
    expect(statusOf(btn)).toBe("busy");
    expect(btn.getAttribute("aria-busy")).toBe("true");
    const third = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(btn, third)).resolves.toBe(false);
    expect(third).not.toHaveBeenCalled();
    next.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  it("runs each button's cycle on its own", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const a = setup();
    const b = setup();
    const w = deferred();
    kept.push(withAsyncFeedback(a.btn, w.work));
    const other = vi.fn(() => Promise.resolve());
    await expect(withAsyncFeedback(b.btn, other)).resolves.toBe(true);
    expect(other).toHaveBeenCalledOnce();
    expect(statusOf(a.btn)).toBe("pending");
    w.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(kept);
  });

  describe("signal", () => {
    it("ignores a press whose signal has already aborted", async () => {
      const { btn, draw, drawn } = setup();
      const work = vi.fn(() => Promise.resolve());
      const run = withAsyncFeedback(btn, work, { draw, signal: AbortSignal.abort() });
      await expect(run).resolves.toBe(false);
      expect(work).not.toHaveBeenCalled();
      expect(statusOf(btn)).toBeNull();
      expect(drawn).toEqual([]);
    });

    it("puts a pending button back at rest and shows nothing when the work then ends", async () => {
      const { btn, draw, drawn } = setup();
      const ctl = new AbortController();
      const w = deferred();
      const run = withAsyncFeedback(btn, w.work, { draw, signal: ctl.signal });
      ctl.abort();
      expect(statusOf(btn)).toBeNull();
      expect(drawn.map((d) => d.status)).toEqual(["pending", "rest"]);
      await vi.advanceTimersByTimeAsync(busyDelay);
      w.resolve();
      await expect(run).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(busyMin + successHold);
      expect(statusOf(btn)).toBeNull();
      expect(drawn.map((d) => d.status)).toEqual(["pending", "rest"]);
    });

    it("rests for good when draw aborts the signal on pending", async () => {
      const { btn } = setup();
      const ctl = new AbortController();
      const w = deferred();
      const draw = (status: AsyncStatus): void => {
        if (status === "pending") {
          ctl.abort();
        }
      };
      const run = withAsyncFeedback(btn, w.work, { draw, signal: ctl.signal });
      await vi.advanceTimersByTimeAsync(busyDelay);
      expect(statusOf(btn)).toBeNull();
      expect(btn.hasAttribute("aria-busy")).toBe(false);
      w.resolve();
      await expect(run).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(busyMin + successHold);
      expect(statusOf(btn)).toBeNull();
      expect(btn.hasAttribute("aria-busy")).toBe(false);
    });

    it("lets a press after the abort start the next run while the first work runs", async () => {
      const kept: PromiseLike<unknown>[] = [];
      const { btn } = setup();
      const ctl = new AbortController();
      const first = deferred();
      kept.push(withAsyncFeedback(btn, first.work, { signal: ctl.signal }));
      ctl.abort();
      const second = deferred();
      kept.push(withAsyncFeedback(btn, second.work));
      expect(second.work).toHaveBeenCalledOnce();
      first.resolve();
      await vi.advanceTimersByTimeAsync(busyDelay);
      expect(statusOf(btn)).toBe("busy");
      second.resolve();
      await vi.runAllTimersAsync();
      await Promise.all(kept);
    });

    it("ends the 400 ms hold at once", async () => {
      const { btn } = setup();
      const ctl = new AbortController();
      const w = deferred();
      const run = withAsyncFeedback(btn, w.work, { signal: ctl.signal });
      await vi.advanceTimersByTimeAsync(busyDelay);
      w.resolve();
      await vi.advanceTimersByTimeAsync(10);
      expect(statusOf(btn)).toBe("busy");
      ctl.abort();
      expect(statusOf(btn)).toBeNull();
      expect(btn.hasAttribute("aria-busy")).toBe(false);
      expect(await settled(run)).toBe(true);
      await vi.advanceTimersByTimeAsync(busyMin + successHold);
      expect(statusOf(btn)).toBeNull();
    });

    it("ends success at once", async () => {
      const { btn, draw, drawn } = setup();
      const ctl = new AbortController();
      await withAsyncFeedback(btn, () => Promise.resolve(), { draw, signal: ctl.signal });
      ctl.abort();
      expect(statusOf(btn)).toBeNull();
      expect(drawn.map((d) => d.status)).toEqual(["pending", "success", "rest"]);
    });

    it("still passes a rejection through after the abort", async () => {
      const { btn } = setup();
      const ctl = new AbortController();
      const reason = new Error("late");
      const w = deferred();
      const run = withAsyncFeedback(btn, w.work, { signal: ctl.signal });
      ctl.abort();
      w.reject(reason);
      await expect(run).rejects.toBe(reason);
      expect(statusOf(btn)).toBeNull();
    });

    it("does nothing once its run is over or another run has taken the button", async () => {
      const kept: PromiseLike<unknown>[] = [];
      const { btn, draw, drawn } = setup();
      const ctl = new AbortController();
      await withAsyncFeedback(btn, () => Promise.resolve(), { draw, signal: ctl.signal });
      const w = deferred();
      kept.push(withAsyncFeedback(btn, w.work, { draw }));
      ctl.abort();
      expect(statusOf(btn)).toBe("pending");
      w.resolve();
      await vi.advanceTimersByTimeAsync(successHold);
      ctl.abort();
      expect(drawn.map((d) => d.status)).toEqual([
        "pending",
        "success",
        "rest",
        "pending",
        "success",
        "rest",
      ]);
      await Promise.all(kept);
    });
  });
});
