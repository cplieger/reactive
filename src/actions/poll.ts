import { createRoot } from "../signal/signal.js";

import { registerCleanup } from "./cleanup.js";
import type { Action } from "./types.js";

/** Options for {@link pollAction}. `interval` is the gap between one poll
 *  settling and the next starting rather than a fixed cadence, so a slow action
 *  cannot queue polls behind itself. `backoffOnError` stretches that gap by
 *  `factor` per consecutive failure, capped at `max`; a failure means the
 *  dispatch resolved `null`, which is the only failure signal a poller gets
 *  because the action has already absorbed the error itself. `onSuccess` fires
 *  only for a non-null result, and a throw from it is logged rather than
 *  stopping the loop. */
export interface PollOptions<TResult = unknown> {
  readonly interval: number;
  /** Default true: pause while document.hidden. */
  readonly pauseWhenHidden?: boolean;
  /** Default true: fire an immediate poll on window focus. */
  readonly refreshOnFocus?: boolean;
  readonly backoffOnError?: { readonly factor: number; readonly max: number };
  readonly onSuccess?: (result: TResult) => void;
}

/** Start polling an action in the background and return its stop function.
 *  Polling is for a repeatable operation: a poll whose write may have run
 *  (`mayHaveRun`) or settled `waiting` stops the loop, so it is never sent again.
 *  Single-flight: a tick, focus-triggered ones included, that lands during a
 *  dispatch is dropped. The first poll runs at once unless the document is
 *  hidden, then waits until it is shown. `stop()` is idempotent, runs on page
 *  unload and aborts the poll in flight, which then fires no notice. Without
 *  `document` or `window` the loop is a plain interval. */
export function pollAction<TArgs, TResult>(
  action: Action<TArgs, TResult>,
  args: TArgs,
  opts: PollOptions<TResult>,
): () => void {
  const pauseWhenHidden = opts.pauseWhenHidden !== false;
  const refreshOnFocus = opts.refreshOnFocus !== false;
  const baseInterval = opts.interval;
  const backoff = opts.backoffOnError;
  const onSuccess = opts.onSuccess;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let paused = false;
  let inFlight = false;
  let failures = 0;

  // First, so an owner already being disposed throws before anything starts.
  const releaseOwner = createRoot((dispose, owner) => {
    owner.onDispose(stop);
    return dispose;
  });

  function nextDelay(): number {
    if (backoff === undefined || failures === 0) {
      return baseInterval;
    }
    return Math.min(baseInterval * Math.pow(backoff.factor, failures), backoff.max);
  }

  function schedule(): void {
    if (stopped || paused) {
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      void tick();
    }, nextDelay());
  }

  async function tick(): Promise<void> {
    if (stopped || paused) {
      return;
    }
    if (inFlight) {
      return;
    }
    inFlight = true;
    try {
      // `silent` is read when the success notice would fire, so a poll stopped in flight fires none.
      const handle = action.dispatch(args, {
        signal: loop.signal,
        get silent() {
          return loop.signal.aborted;
        },
      });
      const result = await handle;
      const outcome = await handle.outcome;
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- state changes during async
      if (stopped) {
        return;
      }
      if (
        outcome.status === "waiting" ||
        (outcome.status === "error" && outcome.error.mayHaveRun === true) ||
        (outcome.status === "cancelled" && outcome.mayHaveRun === true)
      ) {
        stop();
        return;
      }
      if (result === null) {
        failures += 1;
      } else {
        failures = 0;
        if (onSuccess !== undefined) {
          try {
            onSuccess(result);
          } catch (e) {
            console.error("[pollAction] onSuccess threw", e);
          }
        }
      }
    } finally {
      inFlight = false;
    }
    schedule();
  }

  const onVisibility = (): void => {
    if (document.hidden) {
      paused = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    } else if (paused) {
      paused = false;
      void tick();
    }
  };

  const onFocus = (): void => {
    // No guard here: `tick` drops a poll that is stopped, paused or already in
    // flight, so re-checking would make its own guard unreachable.
    void tick();
  };

  function stop(): void {
    if (stopped) {
      return;
    }
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    loop.abort();
    unregisterCleanup();
    releaseOwner();
  }

  const loop = new AbortController();

  if (pauseWhenHidden && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility, { signal: loop.signal });
    if (document.hidden) {
      paused = true;
    }
  }
  if (refreshOnFocus && typeof window !== "undefined") {
    window.addEventListener("focus", onFocus, { signal: loop.signal });
  }

  const unregisterCleanup = registerCleanup(stop);

  if (!paused) {
    void tick();
  }

  return stop;
}
