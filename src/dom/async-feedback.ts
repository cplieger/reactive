/** The cycle's shared numbers, in ms: busy shows once the work has run `busyDelay`, stays at least
 *  `busyMin` once shown, and success shows `successHold`. Hosts that time their own moments read
 *  these, so every control keeps one set of timings. */
export const ASYNC_TIMING: {
  readonly busyDelay: number;
  readonly busyMin: number;
  readonly successHold: number;
} = Object.freeze({ busyDelay: 150, busyMin: 400, successHold: 1600 });

/** The button's state, written to `data-async-status` (removed at `rest`). */
export type AsyncStatus = "pending" | "busy" | "success" | "rest";

/** Options for {@link withAsyncFeedback}. */
export interface AsyncFeedbackOptions {
  /** Called on each state change, after `data-async-status` and `aria-busy` are written. Each
   *  call's `draw` ends on `rest`, a press during `success` included. A throw is logged with
   *  `console.error` and the cycle goes on. */
  readonly draw?: (status: AsyncStatus) => void;
  /** How long `success` shows, in finite ms up to 2147483647; 0 or less goes straight to rest.
   *  Default 1600. A host that keeps its own done look up passes 0. */
  readonly successHold?: number;
  /** Aborting puts the button back at rest. */
  readonly signal?: AbortSignal;
}

interface Run {
  status: Exclude<AsyncStatus, "rest">;
  readonly draw: ((status: AsyncStatus) => void) | undefined;
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Resolves the wait on the busy hold; set while the work has settled and the hold has not. */
  release: (() => void) | undefined;
  holdOver: boolean;
}

const runs = new WeakMap<HTMLButtonElement, Run>();

function show(btn: HTMLButtonElement, run: Run, status: AsyncStatus): void {
  if (status === "rest") {
    btn.removeAttribute("data-async-status");
  } else {
    btn.setAttribute("data-async-status", status);
    run.status = status;
  }
  if (status === "busy") {
    btn.setAttribute("aria-busy", "true");
  } else {
    btn.removeAttribute("aria-busy");
  }
  try {
    run.draw?.(status);
  } catch (e) {
    console.error("[dom] withAsyncFeedback draw threw", e);
  }
}

function end(btn: HTMLButtonElement, run: Run): void {
  clearTimeout(run.timer);
  run.release?.();
  run.signal?.removeEventListener("abort", run.onAbort);
  runs.delete(btn);
  show(btn, run, "rest");
}

/** Run `work` through the button's pending, busy, success and rest cycle (`ASYNC_TIMING`). The
 *  button stays enabled and focused: the cycle never sets `disabled` or `aria-disabled`, moves
 *  focus, changes the button's content or announces anything. `aria-busy="true"` is set exactly
 *  while `busy`. A press while pending or busy, or with an aborted `signal`, resolves `false`
 *  without running `work`; a press during `success` ends it. Resolves `true` once `work`
 *  succeeded, after any busy hold; when `work` rejects or throws the button rests at once and the
 *  call rejects with the same reason. */
export async function withAsyncFeedback(
  btn: HTMLButtonElement,
  work: () => Promise<unknown>,
  opts: AsyncFeedbackOptions = {},
): Promise<boolean> {
  const signal = opts.signal;
  if (signal?.aborted === true) {
    return false;
  }
  const current = runs.get(btn);
  if (current?.status === "success") {
    end(btn, current);
  }
  // A rest draw can press the button again, so check ownership after ending success.
  if (runs.has(btn)) {
    return false;
  }

  const run: Run = {
    status: "pending",
    draw: opts.draw,
    signal,
    onAbort: () => {
      end(btn, run);
    },
    timer: undefined,
    release: undefined,
    holdOver: false,
  };
  const live = (): boolean => runs.get(btn) === run;
  runs.set(btn, run);
  signal?.addEventListener("abort", run.onAbort);
  // Each timer is set before the show() that draws, so a draw that ends the run clears it.
  run.timer = setTimeout(() => {
    run.timer = setTimeout(() => {
      run.holdOver = true;
      run.release?.();
    }, ASYNC_TIMING.busyMin);
    show(btn, run, "busy");
  }, ASYNC_TIMING.busyDelay);
  show(btn, run, "pending");

  try {
    await work();
  } catch (e) {
    if (live()) {
      end(btn, run);
    }
    throw e;
  }

  if (live() && run.status === "busy" && !run.holdOver) {
    await new Promise<void>((resolve) => {
      run.release = resolve;
    });
    run.release = undefined;
  }
  if (!live()) {
    return true;
  }
  clearTimeout(run.timer);
  const hold = opts.successHold ?? ASYNC_TIMING.successHold;
  if (hold > 0) {
    run.timer = setTimeout(() => {
      end(btn, run);
    }, hold);
    show(btn, run, "success");
  } else {
    end(btn, run);
  }
  return true;
}
