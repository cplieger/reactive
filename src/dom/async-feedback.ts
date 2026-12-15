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
  /** Called on each state change, after `data-async-status` and `aria-busy` are written. */
  readonly draw?: (status: AsyncStatus) => void;
  /** How long `success` shows, in ms; 0 goes from busy straight to rest. Default 1600. */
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
  /** Ends the busy hold early; set while the work has settled and the hold has not. */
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

/** Ends `run`'s hold on the button, drawing `rest` only when `drawRest`. */
function end(btn: HTMLButtonElement, run: Run, drawRest: boolean): void {
  clearTimeout(run.timer);
  run.release?.();
  run.signal?.removeEventListener("abort", run.onAbort);
  runs.delete(btn);
  if (drawRest) {
    show(btn, run, "rest");
  }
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
  const current = runs.get(btn);
  if (signal?.aborted === true || (current !== undefined && current.status !== "success")) {
    return false;
  }
  if (current !== undefined) {
    end(btn, current, false);
  }

  const run: Run = {
    status: "pending",
    draw: opts.draw,
    signal,
    onAbort: () => {
      if (runs.get(btn) === run) {
        end(btn, run, true);
      }
    },
    timer: undefined,
    release: undefined,
    holdOver: false,
  };
  const live = (): boolean => runs.get(btn) === run;
  runs.set(btn, run);
  signal?.addEventListener("abort", run.onAbort, { once: true });
  show(btn, run, "pending");
  run.timer = setTimeout(() => {
    show(btn, run, "busy");
    run.timer = setTimeout(() => {
      run.timer = undefined;
      run.holdOver = true;
      run.release?.();
    }, ASYNC_TIMING.busyMin);
  }, ASYNC_TIMING.busyDelay);

  try {
    await work();
  } catch (e) {
    if (live()) {
      end(btn, run, true);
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
    show(btn, run, "success");
    run.timer = setTimeout(() => {
      end(btn, run, true);
    }, hold);
  } else {
    end(btn, run, true);
  }
  return true;
}
