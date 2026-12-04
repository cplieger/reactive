import type { Action } from "./types.js";

// Cleanup hooks must be idempotent: cancellation can fire multiple times
// (e.g. a cancelled navigation followed by a confirmed one).

/** Minimal shape needed for cleanup — avoids variance-unsafe casts. */
interface Cancellable {
  readonly name: string;
  cancel(): void;
}

const trackedActions = new Set<Cancellable>();
const cleanupHooks = new Set<() => void>();
let beforeunloadInstalled = false;

/** Internal: register an Action so cancelAllPending() can iterate it. */
export function _registerAction<TArgs, TResult>(action: Action<TArgs, TResult>): void {
  trackedActions.add(action);
  installBeforeunloadOnce();
}

/**
 * Register a cleanup function to run on page unload (or test invoke).
 */
export function registerCleanup(fn: () => void): () => void {
  cleanupHooks.add(fn);
  installBeforeunloadOnce();
  return () => cleanupHooks.delete(fn);
}

function cancelTracked(): void {
  for (const action of trackedActions) {
    try {
      action.cancel();
    } catch (e) {
      console.error(`[actions] cancel for ${action.name} threw`, e);
    }
  }
}

function cancelAllPending(): void {
  cancelTracked();
  for (const fn of [...cleanupHooks]) {
    try {
      fn();
    } catch (e) {
      console.error("[actions] cleanup hook threw", e);
    }
  }
}

function installBeforeunloadOnce(): void {
  if (beforeunloadInstalled) {
    return;
  }
  beforeunloadInstalled = true;
  if (typeof window !== "undefined") {
    window.addEventListener("beforeunload", cancelAllPending);
  }
}

/** Test-only: cancel every tracked action's dispatches, without running the
 *  cleanup hooks, so none outlives the test that made it. */
export function _cancelTrackedForTest(): void {
  cancelTracked();
}

/** Test-only: clear both registries + uninstall the listener. */
export function _resetForTest(): void {
  trackedActions.clear();
  cleanupHooks.clear();
  if (beforeunloadInstalled && typeof window !== "undefined") {
    window.removeEventListener("beforeunload", cancelAllPending);
  }
  beforeunloadInstalled = false;
}
