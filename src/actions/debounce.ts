import { callerFields } from "../field.js";
import { createRoot } from "../signal/signal.js";

import type { Action } from "./types.js";

// A no-argument action's args ARE `undefined`, so it can't double as the
// empty-state marker; this sentinel is module-private and unforgeable as TArgs.
const NO_ARGS = Symbol("debounce.noArgs");

/** The callable {@link debouncedDispatch} returns: invoking it schedules a
 *  dispatch rather than performing one (except under `leading: true`, where the
 *  call that opens a window dispatches immediately), and the extra members
 *  drive whatever is currently scheduled. Only `flush` hands back the action's
 *  promise — every other path drops it, so results and errors are observed
 *  through the action's own notifications and callbacks. */
export interface DebouncedDispatch<TArgs> {
  /** Replaces any pending dispatch's args. */
  (args: TArgs): void;

  /** Fires immediately with the most-recent args, or the args given here.
   *  No-op if nothing is pending and no args supplied. */
  flush(args?: TArgs): Promise<unknown> | undefined;

  cancel(): void;

  isPending(): boolean;
}

interface DebounceOptions {
  readonly wait: number;
  /** Default false (trailing edge). */
  readonly leading?: boolean;
}

/** Wrap an action so a burst of calls collapses into one dispatch per `wait`
 *  window. Trailing edge by default (each call restarts the timer, last args
 *  win); `leading: true` fires the first call at once and holds the rest for
 *  one trailing fire. There is no `maxWait`: call `flush()` for a guaranteed
 *  fire. `wait` and `leading` are read once, here. `cancel()` drops scheduled
 *  args only, never a dispatch already started. Disposing the owner it was created under cancels it for good. */
export function debouncedDispatch<TArgs, TResult>(
  action: Action<TArgs, TResult>,
  opts: DebounceOptions,
): DebouncedDispatch<TArgs> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastArgs: TArgs | typeof NO_ARGS = NO_ARGS;
  let pending = false;
  let lastFiredAt = 0;
  let ended = false;
  const settings = callerFields(opts, ["wait", "leading"]);
  const wait = settings.wait ?? 0;
  const leading = settings.leading === true;

  const fn = ((args: TArgs): void => {
    if (ended) {
      return;
    }
    if (leading) {
      const now = Date.now();
      if (now - lastFiredAt < wait) {
        lastArgs = args;
        pending = true;
        if (timer === undefined) {
          const remaining = Math.max(0, wait - (now - lastFiredAt));
          timer = setTimeout(fireTrailing, remaining);
        }
        return;
      }
      void action.dispatch(args);
      // The action's synchronous prefix may have disposed the owner.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by owner disposal during dispatch
      if (ended) {
        return;
      }
      lastFiredAt = now;
      lastArgs = NO_ARGS;
      // The timer below is a cooldown re-arm, not a pending dispatch.
      pending = false;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      timer = setTimeout(fireTrailing, wait);
      return;
    }
    lastArgs = args;
    pending = true;
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      pending = false;
      const a = lastArgs;
      lastArgs = NO_ARGS;
      if (a !== NO_ARGS) {
        void action.dispatch(a);
      }
    }, wait);
  }) as DebouncedDispatch<TArgs>;

  function fireTrailing(): void {
    timer = undefined;
    const a = lastArgs;
    lastArgs = NO_ARGS;
    if (a !== NO_ARGS) {
      lastFiredAt = Date.now();
      pending = false;
      timer = setTimeout(fireTrailing, wait);
      void action.dispatch(a);
    } else {
      pending = false;
    }
  }

  fn.flush = (args?: TArgs): Promise<unknown> | undefined => {
    if (ended) {
      return undefined;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const a = args ?? lastArgs;
    lastArgs = NO_ARGS;
    pending = false;
    if (a !== NO_ARGS) {
      if (leading) {
        lastFiredAt = Date.now();
      }
      return action.dispatch(a);
    }
    return undefined;
  };

  fn.cancel = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    lastArgs = NO_ARGS;
    pending = false;
  };

  fn.isPending = (): boolean => pending;

  createRoot((_dispose, owner) => {
    owner.onDispose(() => {
      ended = true;
      fn.cancel();
    });
  });

  return fn;
}
