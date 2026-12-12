import { newIdempotencyKey } from "../fetch/key.js";
import { withTimeout } from "../fetch/timeout.js";

import { notifyError, notifySuccess } from "./notifier.js";
import type { ErrorNotice, NotifierRetry } from "./notifier.js";
import { ActionError, toActionError } from "./error.js";
import { record } from "./registry.js";
import { sleep, waitForOnline, attachAttempts, readAttempts, untilMono } from "./retry.js";
import { _registerAction } from "./cleanup.js";
import {
  copyForm,
  safeInvoke,
  safeStringify,
  unstableKey,
  _resetSymbols,
} from "./define-helpers.js";
import { attemptOf, windowEndedError } from "./write-outcome.js";
import type {
  Action,
  ActionContext,
  ActionDefinition,
  ActionErrorLike,
  ActionInstanceFields,
  ActionOutcome,
  ActionWaiting,
  DispatchHandle,
  DispatchOptions,
} from "./types.js";

let instanceCounter = 0;

// Prefixed onto dedupe keys so two definitions sharing a name can never join
// each other's in-flight promise (cross-definition `as TResult` hazard).
let defCounter = 0;

const registeredNames = new Set<string>();

const NO_OPTS = Object.freeze({}) as DispatchOptions;
const NOOP = (): void => {
  /* noop */
};

/** Whether an abort reason is the one `withTimeout` and `AbortSignal.timeout` give. */
function isTimeoutReason(reason: unknown): reason is DOMException {
  return reason instanceof DOMException && reason.name === "TimeoutError";
}

/** Preserves TimeoutError when aborted via AbortSignal.timeout(). */
function signalAbortError(signal: AbortSignal): DOMException {
  return isTimeoutReason(signal.reason) ? signal.reason : new DOMException("aborted", "AbortError");
}

/** Whether the server still replays the key a write that may have run was sent under. */
function replayLive(err: ActionErrorLike): boolean {
  return err.replayUntil !== undefined && err.replayUntil > Date.now();
}

function nextInstanceID(name: string): string {
  instanceCounter += 1;
  return `${name}#${String(instanceCounter)}`;
}

/** Header name used by apiAction when an idempotency key is generated. */
export const IDEMPOTENCY_HEADER = "Idempotency-Key";

const scopeChains = new Map<string, Promise<unknown>>();

function makeHandle<T>(
  promise: Promise<T | null>,
  abortFn: () => void,
  outcome: Promise<ActionOutcome<T>>,
): DispatchHandle<T> {
  const handle = promise as DispatchHandle<T> & { outcome: Promise<ActionOutcome<T>> };
  handle.abort = abortFn;
  handle.outcome = outcome;
  return handle;
}

/** How the leader dispatch ended, written by `runOnce` and read by every
 *  dispatch that joined its in-flight promise. `error`, `waiting` and
 *  `succeeded` are exhaustive: a leader that resolves `null` with none set was
 *  cancelled. `mayHaveRun` is the write's uncertainty so far, set by each failed
 *  attempt, so a joiner that detaches during a replay's wait keeps it too. */
interface DedupeOutcome {
  error?: ActionErrorLike;
  waiting?: ActionWaiting;
  succeeded?: boolean;
  mayHaveRun?: boolean;
}
/** A slot reaches `activeDedupes` only once its leader's promise exists, which
 *  is what lets a joiner read `promise` without a presence check. */
interface DedupeSlot extends DedupeOutcome {
  promise: Promise<unknown>;
}
const activeDedupes = new Map<string, DedupeSlot>();

type InstanceFields = Omit<ActionInstanceFields, "name"> & { readonly error?: ActionErrorLike };

/**
 * Register an action and return the handle callers dispatch; call it once per
 * action at module scope. A duplicate `def.name` only warns, and name-keyed
 * helpers then answer for both definitions. Throws a TypeError for a
 * `sensitive` definition with `retry` or `retryable`. Cancellation (`timeout`,
 * `abort()`, `cancel()`, the dispatch's `signal`, page unload) only aborts the
 * signal passed to `run`; a run that ignores it and resolves is a success.
 */
export function defineAction<TArgs, TResult, TOp = unknown>(
  def: ActionDefinition<TArgs, TResult, TOp>,
): Action<TArgs, TResult> {
  const attempt: Attempt<TArgs, TResult, TOp> = (args, signal, ctx) => def.run(args, signal, ctx);
  return createAction(def, () => attempt);
}

/** One attempt of a dispatch, as `ActionDefinition.run`. A builder's attempt also gets
 *  `replayBound` on an automatic replay, and throws {@link PAST_BOUND} rather than send at or
 *  past it on `performance.now()`. */
type Attempt<TArgs, TResult, TOp> = (
  ...a: [...Parameters<ActionDefinition<TArgs, TResult, TOp>["run"]>, replayBound?: number]
) => ReturnType<ActionDefinition<TArgs, TResult, TOp>["run"]>;

/** Thrown by a builder's attempt that reached its replay bound before sending. */
export const PAST_BOUND = new Error("replay bound reached before the send");

/** What a dispatch's notification Retry resends: its key, if any, and its attempt, which keeps
 *  the API layer and the request it prepared; `until` is when a resend stops being a replay, and
 *  `op` the optimistic update of a write that may have run, which the resend keeps rather than
 *  applying another. */
interface Resend<TArgs, TResult, TOp> {
  readonly key: string | null;
  readonly run: Attempt<TArgs, TResult, TOp>;
  readonly until?: number;
  readonly op?: { readonly value: TOp | undefined };
}

// Numbers each layer a builder sends through, so a dedupe key never joins another layer's run.
const layerIds = new WeakMap<object, number>();
let layerCounter = 0;
function layerId(layer: unknown): number {
  if ((typeof layer !== "object" && typeof layer !== "function") || layer === null) {
    return 0;
  }
  let id = layerIds.get(layer);
  if (id === undefined) {
    layerCounter += 1;
    id = layerCounter;
    layerIds.set(layer, id);
  }
  return id;
}

/**
 * `defineAction` with one seam for the action builders in this package: `begin` runs
 * synchronously at the top of every `dispatch()`, before any definition callback, and returns
 * the function that performs each of that dispatch's attempts, so a builder can close it over
 * state taken at `dispatch()` and its definition stays every hook's `this`. A joining dispatch
 * calls `begin` but never its attempt. `layer`, read then too, is what the attempt sends
 * through; dedupe joins only the same layer.
 */
export function createAction<TArgs, TResult, TOp = unknown>(
  def: Omit<ActionDefinition<TArgs, TResult, TOp>, "run">,
  begin: () => Attempt<TArgs, TResult, TOp>,
  layer: () => unknown = () => undefined,
): Action<TArgs, TResult> {
  if (def.sensitive === true && (def.retry !== undefined || def.retryable !== undefined)) {
    throw new TypeError(
      `[actions] "${def.name}" is sensitive, so it takes neither retry nor retryable: a retry button would hold its args`,
    );
  }
  defCounter += 1;
  const defId = defCounter;
  if (registeredNames.has(def.name)) {
    console.warn(
      `[actions] duplicate action name "${def.name}" — the registry log and name-keyed helpers (isPending, subscribeByName, bindLoadingState) will conflate the two definitions`,
    );
  } else {
    registeredNames.add(def.name);
  }
  const inFlight = new Map<string, AbortController>();
  const started = new Set<string>();
  const scopeSkips = new Map<
    string,
    { readonly prev: Promise<unknown>; readonly resolve: () => void }
  >();
  const scopeCancelResolvers = new Map<string, () => void>();
  const activeDedupeKeys = new Set<string>();
  const publishedSlots = new Map<string, { readonly key: string; readonly slot: DedupeSlot }>();

  // Every registry write goes through here. A `sensitive` record copies only
  // the lifecycle fields by name, never a spread, so args, result, an error
  // whose message or cause holds them, and any field added later stay out of
  // the log and every listener.
  function recordState(
    fields: InstanceFields,
    args: TArgs,
    success?: { readonly result: TResult },
  ): void {
    if (def.sensitive !== true) {
      record({ ...fields, name: def.name, args, ...success });
      return;
    }
    const { id, status, dispatchedAt, startedAt, completedAt, attempts } = fields;
    record({
      id,
      name: def.name,
      status,
      dispatchedAt,
      startedAt,
      ...(completedAt !== undefined && { completedAt }),
      ...(attempts !== undefined && { attempts }),
      sensitive: true,
    });
  }

  function fireDefSuccess(result: TResult, args: TArgs): void {
    if (def.onSuccess) {
      safeInvoke(def.name, "def.onSuccess", () => {
        def.onSuccess?.(result, args);
      });
    }
  }
  function fireDefError(err: ActionErrorLike, args: TArgs): void {
    if (def.onError) {
      safeInvoke(def.name, "def.onError", () => {
        def.onError?.(err, args);
      });
    }
  }
  function fireDefSettled(args: TArgs): void {
    if (def.onSettled) {
      safeInvoke(def.name, "def.onSettled", () => {
        def.onSettled?.(args);
      });
    }
  }
  // Shared by the executing path and the dedupe-join path.
  function fireSuccessCallbacks(
    result: TResult,
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult>,
  ): void {
    fireDefSuccess(result, args);
    const onSuccessCb = opts.onSuccess;
    if (onSuccessCb) {
      safeInvoke(def.name, "onSuccess", () => {
        onSuccessCb(result, args);
      });
    }
  }
  // Shared by the executing path and the dedupe-join path.
  function fireErrorCallbacks(
    err: ActionErrorLike,
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult>,
  ): void {
    fireDefError(err, args);
    const onErrorCb = opts.onError;
    if (onErrorCb) {
      safeInvoke(def.name, "onError", () => {
        onErrorCb(err, args);
      });
    }
  }

  // A joiner owns no run, so aborting it (handle or signal) settles this call
  // alone as cancelled and leaves the dispatch it joined running.
  function joinDispatch(
    entry: DedupeSlot,
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult>,
    outcomePromise: Promise<ActionOutcome<TResult>>,
    resolveOutcome: (o: ActionOutcome<TResult>) => void,
    fireSettledHooks: () => void,
  ): DispatchHandle<TResult> {
    const ext = opts.signal;
    let done = false;
    let resolveHandle!: (v: TResult | null) => void;
    const handlePromise = new Promise<TResult | null>((r) => {
      resolveHandle = r;
    });
    const finish = (): boolean => {
      if (done) {
        return false;
      }
      done = true;
      ext?.removeEventListener("abort", detach);
      return true;
    };
    function detach(): void {
      if (finish()) {
        resolveOutcome(
          entry.mayHaveRun === true
            ? { status: "cancelled", mayHaveRun: true }
            : { status: "cancelled" },
        );
        fireSettledHooks();
        resolveHandle(null);
      }
    }
    (entry.promise as Promise<TResult | null>).then(
      (v) => {
        if (!finish()) {
          return;
        }
        if (v !== null || entry.succeeded === true) {
          fireSuccessCallbacks(v as TResult, args, opts);
          resolveOutcome({ status: "success", value: v as TResult });
        } else if (entry.waiting !== undefined) {
          resolveOutcome({ status: "waiting", ...entry.waiting });
        } else if (entry.error !== undefined) {
          const capturedErr = entry.error;
          fireErrorCallbacks(capturedErr, args, opts);
          resolveOutcome({ status: "error", error: capturedErr });
        } else {
          resolveOutcome(
            entry.mayHaveRun === true
              ? { status: "cancelled", mayHaveRun: true }
              : { status: "cancelled" },
          );
        }
        fireSettledHooks();
        resolveHandle(v);
      },
      (reason: unknown) => {
        // Reached only when the leader's `runOnce` threw before recording an outcome.
        if (!finish()) {
          return;
        }
        resolveOutcome({ status: "error", error: toActionError(reason) });
        fireSettledHooks();
        resolveHandle(null);
      },
    );
    if (ext?.aborted === true) {
      detach();
    } else {
      ext?.addEventListener("abort", detach);
    }
    return makeHandle(handlePromise, detach, outcomePromise);
  }

  // A dispatch still queued behind its scope settles here at once and frees
  // its place in the chain; a started one is left to runOnce, which sees the
  // aborted signal.
  function abortDispatch(id: string, reason?: unknown): void {
    const controller = inFlight.get(id);
    if (controller === undefined) {
      return;
    }
    controller.abort(reason);
    // An aborted run's result is unknown until it settles, so a same-key dispatch made before
    // then runs fresh rather than joining it.
    const published = publishedSlots.get(id);
    if (published !== undefined) {
      publishedSlots.delete(id);
      evictDedupeSlot(published.key, published.slot);
    }
    if (started.has(id)) {
      return;
    }
    inFlight.delete(id);
    const queued = scopeSkips.get(id);
    if (queued !== undefined) {
      scopeSkips.delete(id);
      void queued.prev.then(queued.resolve, queued.resolve);
    }
    const earlyCancel = scopeCancelResolvers.get(id);
    if (earlyCancel !== undefined) {
      scopeCancelResolvers.delete(id);
      earlyCancel();
    }
  }

  function dispatch(
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult> = NO_OPTS,
  ): DispatchHandle<TResult> {
    return dispatchWithKey(args, opts, null);
  }

  /** `resend`, when set, is the retry button's: it runs the failed dispatch's attempt, under its key if it had one. */
  function dispatchWithKey(
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult>,
    resend: Resend<TArgs, TResult, TOp> | null,
  ): DispatchHandle<TResult> {
    const run = resend?.run ?? begin();
    const layerKey = layerId(layer());
    // Kept OUT of the legacy promise chain so existing resolution timing is untouched.
    let resolveOutcome!: (o: ActionOutcome<TResult>) => void;
    const outcomePromise = new Promise<ActionOutcome<TResult>>((r) => {
      resolveOutcome = r;
    });
    const fireSettledHooks = (): void => {
      fireDefSettled(args);
      const onSettledCb = opts.onSettled;
      if (onSettledCb) {
        safeInvoke(def.name, "onSettled", () => {
          onSettledCb(args);
        });
      }
    };
    // A resend joins no dispatch of the same args: those carry another key.
    const dedupeKey = resend === null ? dedupeKeyFor(args, layerKey) : null;
    if (dedupeKey !== null) {
      const entry = activeDedupes.get(dedupeKey);
      if (entry !== undefined) {
        return joinDispatch(entry, args, opts, outcomePromise, resolveOutcome, fireSettledHooks);
      }
    }

    const scopeKey =
      typeof def.scope === "function"
        ? def.scope(args)
        : typeof def.scope === "string"
          ? def.scope
          : null;

    const ac = new AbortController();
    const id = nextInstanceID(def.name);
    inFlight.set(id, ac);
    const dispatchedAt = Date.now();
    const ext = opts.signal;
    const onExtAbort = (): void => {
      abortDispatch(id, ext?.reason);
    };
    // Aborted before runOnce, which starts synchronously when unscoped and
    // must take its cancelled branch without calling `run`; a scoped dispatch
    // is released from its queue once the chain below exists.
    if (ext?.aborted === true) {
      ac.abort();
    } else {
      ext?.addEventListener("abort", onExtAbort);
    }

    const dedupeEntry: DedupeOutcome | null = dedupeKey !== null ? {} : null;

    let result: Promise<TResult | null>;
    if (scopeKey === null) {
      result = runOnce(
        args,
        opts,
        ac,
        id,
        dedupeEntry,
        dedupeKey,
        dispatchedAt,
        resolveOutcome,
        run,
        resend,
      );
    } else {
      const prev = scopeChains.get(scopeKey) ?? Promise.resolve();
      const next = prev.then(() =>
        runOnce(
          args,
          opts,
          ac,
          id,
          dedupeEntry,
          dedupeKey,
          dispatchedAt,
          resolveOutcome,
          run,
          resend,
        ),
      );
      let tailResolve!: () => void;
      const tail = new Promise<void>((r) => {
        tailResolve = r;
      });
      // Paired in one entry because a skip that resolved ahead of `prev` would
      // let a cancelled dispatch jump its own scope chain.
      scopeSkips.set(id, { prev, resolve: tailResolve });
      void next.then(tailResolve, tailResolve);
      scopeChains.set(scopeKey, tail);
      void next
        .finally(() => {
          scopeSkips.delete(id);
          scopeCancelResolvers.delete(id);
          if (scopeChains.get(scopeKey) === tail) {
            scopeChains.delete(scopeKey);
          }
        })
        .catch(NOOP);
      let earlyCancelResolve!: (v: TResult | null) => void;
      const earlyCancel = new Promise<TResult | null>((r) => {
        earlyCancelResolve = r;
      });
      scopeCancelResolvers.set(id, () => {
        try {
          const now = Date.now();
          evictDedupeSlot(dedupeKey, dedupeEntry);
          recordState(
            {
              id,
              status: "cancelled",
              dispatchedAt,
              startedAt: now,
              completedAt: now,
            },
            args,
          );
        } finally {
          fireSettledHooks();
          resolveOutcome({ status: "cancelled" });
          earlyCancelResolve(null);
        }
      });
      result = Promise.race([next, earlyCancel]);
      if (ac.signal.aborted) {
        abortDispatch(id);
      }
    }
    if (ext !== undefined) {
      void result
        .finally(() => {
          ext.removeEventListener("abort", onExtAbort);
        })
        .catch(NOOP);
    }

    // A dedupe slot describes a running dispatch: a synchronous failure has left
    // `inFlight` and a run cancelled before its first await is aborted, and a slot
    // for either would hand the next same-key dispatch a finished result.
    if (dedupeKey !== null && dedupeEntry !== null && inFlight.has(id) && !ac.signal.aborted) {
      // `Object.assign` rather than a fresh object: `runOnce` holds this same
      // reference and writes the leader's outcome onto it after publication.
      const published: DedupeSlot = Object.assign(dedupeEntry, { promise: result });
      activeDedupes.set(dedupeKey, published);
      activeDedupeKeys.add(dedupeKey);
      publishedSlots.set(id, { key: dedupeKey, slot: published });
      void result
        .finally(() => {
          publishedSlots.delete(id);
          if (activeDedupes.get(dedupeKey) === published) {
            activeDedupes.delete(dedupeKey);
            activeDedupeKeys.delete(dedupeKey);
          }
        })
        .catch(NOOP);
    }

    return makeHandle(
      result,
      () => {
        abortDispatch(id);
      },
      outcomePromise,
    );
  }

  function dedupeKeyFor(args: TArgs, layerKey: number): string | null {
    if (def.dedupe === undefined || def.dedupe === false) {
      return null;
    }
    // Two different forms or callbacks serialize alike, so default dedupe would join two intents.
    if (def.dedupe === true && unstableKey(args)) {
      return null;
    }
    const argKey = typeof def.dedupe === "function" ? def.dedupe(args) : safeStringify(args);
    // Without the defId prefix, two same-named definitions would join each
    // other's in-flight promise and coerce a foreign result via `as TResult`.
    return `${String(defId)}:${String(layerKey)}::${def.name}::${argKey}`;
  }

  function evictDedupeSlot(dk: string | null, entry: DedupeOutcome | null): void {
    if (dk !== null && entry !== null && activeDedupes.get(dk) === entry) {
      activeDedupes.delete(dk);
      activeDedupeKeys.delete(dk);
    }
  }

  async function runOnce(
    args: TArgs,
    opts: DispatchOptions<TArgs, TResult>,
    ac: AbortController,
    id: string,
    dedupeEntry: DedupeOutcome | null,
    dedupeKey: string | null,
    dispatchedAt: number,
    resolveOutcome: (o: ActionOutcome<TResult>) => void,
    run: Attempt<TArgs, TResult, TOp>,
    resend: Resend<TArgs, TResult, TOp> | null,
  ): Promise<TResult | null> {
    started.add(id);
    if (!inFlight.has(id) && ac.signal.aborted) {
      started.delete(id);
      resolveOutcome({ status: "cancelled" });
      return null;
    }
    const settle = (): void => {
      inFlight.delete(id);
      started.delete(id);
      const onSettledCb = opts.onSettled;
      if (onSettledCb) {
        safeInvoke(def.name, "onSettled", () => {
          onSettledCb(args);
        });
      }
    };

    // Reached only by an unscoped dispatch whose signal was aborted before it,
    // so no dedupe slot was published yet.
    if (ac.signal.aborted) {
      const now = Date.now();
      recordState(
        {
          id,
          status: "cancelled",
          dispatchedAt,
          startedAt: now,
          completedAt: now,
        },
        args,
      );
      fireDefSettled(args);
      resolveOutcome({ status: "cancelled" });
      settle();
      return null;
    }

    const startedAt = Date.now();

    let idemKey: string | null = null;
    let runSignal = ac.signal;
    let setupFailure: ActionErrorLike | undefined;
    try {
      idemKey =
        resend !== null
          ? resend.key
          : typeof def.idempotencyKey === "function"
            ? def.idempotencyKey(args)
            : def.idempotencyKey === true
              ? newIdempotencyKey()
              : null;
      if (def.timeout !== undefined) {
        runSignal = withTimeout(ac.signal, def.timeout);
      }
    } catch (e) {
      // Nothing was sent; the same definition fails the same way again.
      setupFailure = { ...toActionError(e), final: true };
    }
    const ctx: ActionContext =
      idemKey !== null ? { instanceID: id, idempotencyKey: idemKey } : { instanceID: id };
    const again: Resend<TArgs, TResult, TOp> = { key: idemKey, run };

    // A failure before run() is called: no rollback, as nothing was applied.
    const failBeforeRun = (err: ActionErrorLike): null => {
      if (dedupeEntry !== null) {
        dedupeEntry.error = err;
      }
      evictDedupeSlot(dedupeKey, dedupeEntry);
      recordState(
        {
          id,
          status: "error",
          dispatchedAt,
          startedAt,
          completedAt: Date.now(),
          error: err,
        },
        args,
      );
      emitErrorToast(args, err, again);
      fireErrorCallbacks(err, args, opts);
      fireDefSettled(args);
      resolveOutcome({ status: "error", error: err });
      settle();
      return null;
    };
    if (setupFailure !== undefined) {
      return failBeforeRun(setupFailure);
    }
    // At or past the deadline the server may run the write again rather than replay it.
    if (resend?.until !== undefined && Date.now() >= resend.until) {
      return failBeforeRun(windowEndedError());
    }

    let optOp: TOp | undefined = resend?.op?.value;
    if (def.optimistic !== undefined && resend?.op === undefined) {
      try {
        optOp = def.optimistic(args);
      } catch (e) {
        const raw = toActionError(e);
        return failBeforeRun(raw.code !== undefined ? raw : { ...raw, code: "optimistic_failed" });
      }
    }

    recordState(
      {
        id,
        status: "pending",
        dispatchedAt,
        startedAt,
      },
      args,
    );

    try {
      const { result, attempts } = await runWithRetry(run, args, runSignal, ctx, dedupeEntry);
      recordState(
        {
          id,
          status: "success",
          dispatchedAt,
          startedAt,
          completedAt: Date.now(),
          attempts,
        },
        args,
        { result },
      );
      if (dedupeEntry !== null) {
        dedupeEntry.succeeded = true;
      }
      evictDedupeSlot(dedupeKey, dedupeEntry);
      emitSuccessToast(args, result, opts);
      // A run that resolved is a success even if cancelled, but the dispatcher's view may be gone.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- signal state changes during async
      fireSuccessCallbacks(result, args, ac.signal.aborted ? NO_OPTS : opts);
      fireDefSettled(args);
      resolveOutcome({ status: "success", value: result, attempts });
      return result;
    } catch (e: unknown) {
      const caught = toActionError(e);
      const cancelled = ac.signal.aborted as boolean;
      // Only the dispatch knows its own timeout fired: a run sees an aborted signal and words it
      // `cancelled`. A plain snapshot, so a rethrow of the outcome error drops its `replayUntil`.
      const raw: ActionErrorLike =
        caught.code === "cancelled" &&
        !cancelled &&
        runSignal.aborted &&
        isTimeoutReason(runSignal.reason)
          ? { ...caught, code: "timeout", status: 0 }
          : caught;
      // A keyed write that may have run is resent only while the server replays its key.
      const err =
        idemKey !== null && raw.mayHaveRun === true && raw.final !== true && !replayLive(raw)
          ? new ActionError(raw.message, { ...raw, final: true })
          : raw;
      const attempts = readAttempts(e);
      const mayHaveRun = err.mayHaveRun === true;
      const status = cancelled ? "cancelled" : "error";
      // The act is in progress elsewhere, never a failure to notify.
      const waiting = cancelled ? undefined : attemptOf(e)?.waiting;
      if (dedupeEntry !== null && waiting !== undefined) {
        dedupeEntry.waiting = waiting;
      } else if (dedupeEntry !== null && !cancelled) {
        dedupeEntry.error = err;
      } else if (dedupeEntry !== null && mayHaveRun) {
        dedupeEntry.mayHaveRun = true;
      }
      evictDedupeSlot(dedupeKey, dedupeEntry);
      recordState(
        {
          id,
          status,
          dispatchedAt,
          startedAt,
          completedAt: Date.now(),
          ...(!cancelled && { error: err }),
          ...(attempts !== undefined && { attempts }),
        },
        args,
      );
      // A write that may have run keeps its optimistic state: rolling it back could hide a save.
      if (def.rollback !== undefined && !mayHaveRun) {
        try {
          const rbError = cancelled ? { message: "cancelled", code: "cancelled" } : err;
          def.rollback(args, optOp, rbError);
        } catch (rbCaught) {
          console.error(`[actions] rollback for ${def.name} threw`, rbCaught);
        }
      }
      if (waiting === undefined && (!cancelled || mayHaveRun)) {
        emitErrorToast(
          args,
          err,
          mayHaveRun && def.optimistic !== undefined ? { ...again, op: { value: optOp } } : again,
        );
      }
      if (waiting === undefined && !cancelled) {
        fireErrorCallbacks(err, args, opts);
      }
      fireDefSettled(args);
      if (waiting !== undefined) {
        resolveOutcome({
          status: "waiting",
          ...waiting,
          ...(attempts !== undefined && { attempts }),
        });
      } else if (cancelled) {
        resolveOutcome(mayHaveRun ? { status: "cancelled", mayHaveRun } : { status: "cancelled" });
      } else {
        resolveOutcome({
          status: "error",
          error: err,
          ...(attempts !== undefined && { attempts }),
        });
      }
      return null;
    } finally {
      settle();
    }
  }

  async function runWithRetry(
    run: Attempt<TArgs, TResult, TOp>,
    args: TArgs,
    signal: AbortSignal,
    ctx: ActionContext,
    slot: DedupeOutcome | null,
  ): Promise<{ result: TResult; attempts: number }> {
    const cfg = def.retry;
    const maxAttempts = (cfg?.count ?? 0) + 1;
    const baseDelay = cfg?.delay;
    const factor = cfg?.factor ?? 2;
    const networkMode = def.networkMode ?? "online";
    let attempt = 0;
    let replayBound: number | undefined;
    // The last attempt's error once it may have run: a cancel, timeout or replay bound during the
    // wait throws it, so that stop never reads as a write that ran nothing.
    let carried: ActionError | undefined;
    const stop = (): never => {
      const out = carried ?? signalAbortError(signal);
      attachAttempts(out, attempt);
      throw out;
    };
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- intentional infinite loop with throw exits
    while (true) {
      if (signal.aborted) {
        stop();
      }
      try {
        attempt++;
        const result = await run(args, signal, ctx, replayBound);
        return { result, attempts: attempt };
      } catch (e) {
        if (e === PAST_BOUND) {
          attempt--;
          stop();
        }
        if (signal.aborted) {
          attachAttempts(e, attempt);
          throw e;
        }
        if (attempt >= maxAttempts) {
          attachAttempts(e, attempt);
          throw e;
        }
        const err = toActionError(e);
        // Only a builder's attempt carries a replay bound: a custom run() is never replayed.
        const bound = err.mayHaveRun === true ? attemptOf(e)?.replayBound : undefined;
        const replaying = bound !== undefined && performance.now() < bound;
        if (!shouldRetry(err, false, ctx.idempotencyKey !== undefined, replaying)) {
          attachAttempts(e, attempt);
          throw e;
        }
        carried = err.mayHaveRun === true ? new ActionError(err.message, { ...err }) : undefined;
        if (slot !== null) {
          slot.mayHaveRun = carried !== undefined;
        }
        replayBound = bound;
        // A replay's wait ends at its bound rather than running its full backoff.
        let wait: ReturnType<typeof untilMono> | undefined;
        try {
          wait = bound === undefined ? undefined : untilMono(signal, bound);
        } catch {
          stop();
        }
        const waitSignal = wait?.signal ?? signal;

        if (networkMode === "online") {
          try {
            await waitForOnline(waitSignal);
          } catch {
            wait?.dispose();
            stop();
          }
        }

        let delayMs: number;
        if (typeof baseDelay === "function") {
          try {
            delayMs = baseDelay(attempt, err);
          } catch {
            delayMs = 0;
          }
        } else if (typeof baseDelay === "number") {
          delayMs = Math.min(baseDelay * Math.pow(factor, attempt - 1), 5000);
        } else {
          delayMs = 0;
        }

        try {
          await sleep(delayMs, waitSignal);
        } catch {
          stop();
        } finally {
          wait?.dispose();
        }
      }
    }
  }

  // Construction refuses retry and retryable on a sensitive definition; this
  // check ignores them too, for a definition that gains them later. Both the
  // automatic retry and the retry button (`byPerson`) go through it. A write that
  // may have run is resent only under its key (`keyed`), and automatically only
  // before its replay bound (`replaying`) and while no `manualRetry` keeps it for a person.
  function shouldRetry(
    err: ActionErrorLike,
    byPerson: boolean,
    keyed: boolean,
    replaying = false,
  ): boolean {
    if (
      def.sensitive === true ||
      def.retryable === undefined ||
      err.final === true ||
      (!byPerson && (err.manualRetry === true || (err.mayHaveRun === true && !replaying))) ||
      (err.mayHaveRun === true && !keyed)
    ) {
      return false;
    }
    try {
      return def.retryable(err);
    } catch {
      return false;
    }
  }

  function emitSuccessToast(
    args: TArgs,
    result: TResult,
    opts: DispatchOptions<TArgs, TResult>,
  ): void {
    if (opts.silent === true) {
      return;
    }
    try {
      const msg = typeof def.success === "function" ? def.success(args, result) : def.success;
      if (typeof msg === "string") {
        notifySuccess(msg);
      }
    } catch (e) {
      console.error(`[actions] emitSuccessToast for ${def.name} threw`, e);
    }
  }

  function emitErrorToast(
    args: TArgs,
    err: ActionErrorLike,
    again: Resend<TArgs, TResult, TOp>,
  ): void {
    const spec = def.error;
    if (spec === false) {
      return;
    }
    let words: string | undefined;
    if (typeof spec === "string") {
      words = spec;
    } else if (typeof spec === "function") {
      try {
        const w: unknown = spec.call(def, args, err);
        words = typeof w === "string" ? w : undefined;
      } catch (e) {
        console.error(`[actions] error words for ${def.name} threw`, e);
      }
    }
    const retry = buildRetryButton(args, err, again);
    const notice: ErrorNotice = {
      action: def.name,
      error: err,
      ...(words !== undefined && { words }),
      ...(retry !== undefined && { retry }),
    };
    // The notifier is app code: its throw must not change the dispatch's result.
    try {
      notifyError(notice);
    } catch (e) {
      console.error(`[actions] notifier error for ${def.name} threw`, e);
    }
  }

  function buildRetryButton(
    args: TArgs,
    err: ActionErrorLike,
    again: Resend<TArgs, TResult, TOp>,
  ): NotifierRetry | undefined {
    if (!shouldRetry(err, true, again.key !== null)) {
      return undefined;
    }
    let frozenArgs: TArgs;
    try {
      frozenArgs = structuredClone(args);
    } catch {
      if (args instanceof FormData) {
        frozenArgs = copyForm(args) as TArgs;
      } else if (args === null || args === undefined || typeof args !== "object") {
        frozenArgs = args;
      } else {
        try {
          frozenArgs = (Array.isArray(args) ? [...args] : { ...args }) as TArgs;
        } catch {
          frozenArgs = args;
        }
      }
    }
    const until = err.replayUntil;
    const resend = until === undefined ? again : { ...again, until };
    let used = false;
    return {
      onClick: () => {
        if (used) {
          return;
        }
        used = true;
        void dispatchWithKey(frozenArgs, NO_OPTS, resend);
      },
      ...(until !== undefined && { until }),
    };
  }

  function cancel(): void {
    if (inFlight.size === 0) {
      return;
    }
    for (const dk of activeDedupeKeys) {
      activeDedupes.delete(dk);
    }
    activeDedupeKeys.clear();
    for (const id of [...inFlight.keys()]) {
      abortDispatch(id);
    }
  }

  const action: Action<TArgs, TResult> = {
    name: def.name,
    dispatch,
    cancel,
  };

  _registerAction(action);

  return action;
}

export function _resetForTest(): void {
  instanceCounter = 0;
  defCounter = 0;
  registeredNames.clear();
  _resetSymbols();
  scopeChains.clear();
  activeDedupes.clear();
}

// deadset:ignore DS1102 -- the leak tests read the private registry sizes to prove they drain to empty
export function _internalsForTest(): { scopeChains: number; activeDedupes: number } {
  return { scopeChains: scopeChains.size, activeDedupes: activeDedupes.size };
}
