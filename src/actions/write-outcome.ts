// Whether a failed write may have run, decided before any app hook sees the failure.

import { copyOutcome, MAY_HAVE_RUN_CODES, UNRESOLVED } from "../fetch/action.js";
import { retryOf } from "../fetch/client.js";

import { ActionError, toActionError } from "./error.js";
import type { ActionErrorLike, ActionWaiting, ErrorDecision } from "./types.js";

/** The code of a keyed resend stopped at the end of the server's replay window. */
export const REPLAY_WINDOW_ENDED = "replay_window_ended";

/** What one failed attempt of a write proves: it ran nothing, or it may have run. */
export type WriteOutcome = "notRun" | "mayHaveRun";

/** A row's codes answered with no effect. */
export interface Lists {
  readonly noEffect: ReadonlySet<string>;
}

export const NO_LISTS: Lists = { noEffect: new Set() };

/** One failed attempt, as an `ApiErr` or a `TransportSendResult` carries it. */
interface Failure {
  readonly status: number;
  readonly code?: string | undefined;
  readonly sent?: boolean | undefined;
  readonly body?: unknown;
  readonly redirected?: boolean | undefined;
  readonly headers?: Headers | undefined;
}

/** A failed attempt: its error and what the attempt proves about the write. `refused` is
 *  a server answer refusing the action, and `waiting` the facts of an `action_unresolved`. */
export interface Failed {
  readonly error: ActionErrorLike;
  readonly outcome: WriteOutcome;
  readonly refused?: boolean;
  readonly waiting?: ActionWaiting;
}

/** Codes that leave the first copy's outcome still to come, so they refuse nothing. */
const OPEN_CODES: ReadonlySet<string> = new Set([
  "internal_error",
  "timeout",
  "outcome_unknown",
  "idempotency_in_flight",
]);

/** Whether a write's answer refuses the action, which a resend under its key would meet again. */
export function refused(err: Failure): boolean {
  const { status, code } = err;
  if (status < 400) {
    return false;
  }
  // A 5xx with no code, or not from this API, refuses nothing.
  if (status >= 500 && (code === undefined || (code === "unexpected" && err.body === undefined))) {
    return false;
  }
  return code === undefined || !OPEN_CODES.has(code);
}

/** The facts of httpwire's 409 `action_unresolved`, or `undefined` for any other answer, a
 *  followed redirect's included. Only a string `detail.action_id` or `detail.since` and a
 *  non-negative integer `retry_after_ms` of the untrusted body are read. */
export function waitingOf(err: Failure): ActionWaiting | undefined {
  if (err.status !== 409 || err.code !== UNRESOLVED || err.redirected === true) {
    return undefined;
  }
  const body = record(err.body);
  const facts = record(body?.["detail"]);
  const ms = body?.["retry_after_ms"];
  const detail: { action_id?: string; since?: string } = {};
  for (const name of ["action_id", "since"] as const) {
    const v = facts?.[name];
    if (typeof v === "string") {
      detail[name] = v;
    }
  }
  return {
    code: UNRESOLVED,
    detail,
    ...retryOf(
      err.headers ?? new Headers(),
      Number.isSafeInteger(ms) && (ms as number) >= 0 ? (ms as number) : undefined,
    ),
  };
}

function record(v: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
}

/**
 * Classify one failed attempt of a write. `httpwire` is whether the answer is from an httpwire
 * API: an `apiAction` layer with `wireVersion` set, and never a transport, whose answers the
 * library cannot check against the wire. `first` is whether no earlier copy of the dispatch may
 * have run, since a refusal with no effect proves only that its own copy ran nothing.
 */
export function writeOutcome(
  err: Failure,
  lists: Lists,
  httpwire: boolean,
  first: boolean,
): WriteOutcome {
  const copy = copyOutcome(first);
  const { status, code } = err;
  if (status === 0) {
    const unsent =
      err.sent === false && (code === "network" || code === "timeout" || code === "cancelled");
    return code === "invalid" || unsent ? copy : "mayHaveRun";
  }
  // A followed redirect answers for another request, after this one may have run.
  if (err.redirected === true) {
    return "mayHaveRun";
  }
  const clientError = status >= 400 && status < 500;
  if (code === undefined) {
    return clientError && !httpwire ? copy : "mayHaveRun";
  }
  if (
    (code === "decode" && ((status >= 200 && status < 300) || status === 304)) ||
    (code === "unexpected" && err.body === undefined) ||
    // httpwire's wire.md: the handler stored part of the upload before the cap stopped it.
    code === "upload_over_cap" ||
    MAY_HAVE_RUN_CODES.has(code)
  ) {
    return "mayHaveRun";
  }
  // httpwire's app-api-layer.md 4.7: refused with no effect. On a replay this trusts the server to
  // answer a same-key resend from its key, as httpwire's Keyed rows do (2.3).
  if (status === 409 && code === UNRESOLVED) {
    return "notRun";
  }
  // httpwire's client contract, rule 4: a 409 wire_mismatch ran nothing, before any lookup.
  if (httpwire && status === 409 && code === "wire_mismatch") {
    return copy;
  }
  if (lists.noEffect.has(code)) {
    return copy;
  }
  return clientError && !httpwire ? copy : "mayHaveRun";
}

/** One dispatch's sends, shared by its retries and its Retry. */
export interface Sends {
  /** The `Date.now()` before the first copy was sent. */
  firstAt?: number;
  /** The `performance.now()` before the first copy was sent. */
  firstMono?: number;
  /** A copy may have run, and no answer since has settled it. */
  uncertain: boolean;
}

/** Whether a resend under the key is past the window the server replays it in, on the wall clock
 *  or the monotonic one, whichever reaches its end first. */
export function windowEnded(sends: Sends, keyed: boolean, windowMs: number | undefined): boolean {
  return (
    sends.uncertain &&
    keyed &&
    windowMs !== undefined &&
    sends.firstAt !== undefined &&
    (Date.now() >= sends.firstAt + windowMs ||
      (sends.firstMono !== undefined && performance.now() >= sends.firstMono + windowMs))
  );
}

/** That failure: nothing was sent, and the server may run a further copy rather than replay it. */
export function windowEndedError(): ActionError {
  return new ActionError("replay window ended", {
    code: REPLAY_WINDOW_ENDED,
    mayHaveRun: true,
    final: true,
  });
}

/** The failure of a resend stopped at its deadline: the server may run it again rather than replay it. */
export function windowEndedFailure(): Failed {
  return { error: windowEndedError(), outcome: "mayHaveRun" };
}

/** A builder's attempt with its hooks applied: the value, or the failure it delivers. */
export type Decided<T> =
  { readonly ok: true; readonly value: T } | ({ readonly ok: false } & Failed);

/** Whether `v` is a `decodeError` decision, read by its `kind` alone. */
function isDecision(v: unknown): v is ErrorDecision<unknown> {
  if (typeof v !== "object" || v === null) {
    return false;
  }
  const { kind } = v as { readonly kind?: unknown };
  return kind === "success" || kind === "error";
}

/**
 * Apply a `decodeError` hook to a classified failure. The hook never sees an answer whose status
 * is not above 0, an aborted attempt, an `action_unresolved` or a final failure. A replacement error
 * keeps the failure's outcome, so {@link failedAttempt} lets it add `mayHaveRun` and `manualRetry`
 * and clear neither; a throw becomes the failure's error, and a malformed decision a `bad_decision`
 * one.
 */
export async function decideFailure<T>(
  failed: Failed,
  answer: { readonly status: number },
  aborted: boolean,
  hook: (() => ErrorDecision<T> | undefined) | undefined,
): Promise<Decided<T>> {
  const kept = { ok: false, ...failed } as const;
  if (
    hook === undefined ||
    !(answer.status > 0) ||
    aborted ||
    failed.waiting !== undefined ||
    failed.error.final === true
  ) {
    return kept;
  }
  try {
    const decision: unknown = await Promise.resolve(hook());
    if (decision === undefined) {
      return kept;
    }
    if (!isDecision(decision)) {
      throw new ActionError("decodeError returned neither undefined nor a decision", {
        code: "bad_decision",
      });
    }
    // A success settles even a write that may have run, and nothing is resent.
    if (decision.kind === "success") {
      return { ok: true, value: decision.value as T };
    }
    const e = decision.error;
    const error = new ActionError(e.message, {
      ...(e.status !== undefined && { status: e.status }),
      ...(e.code !== undefined && { code: e.code }),
      ...(e.cause !== undefined && { cause: e.cause }),
      ...(e.mayHaveRun === true && { mayHaveRun: true }),
      ...(e.final === true && { final: true }),
      ...(e.manualRetry === true && { manualRetry: true }),
    });
    return { ...kept, error };
  } catch (e) {
    return { ...kept, error: toActionError(e) };
  }
}

/** What a builder's failed attempt tells `define.ts` beside its error. */
interface Attempted {
  /** The `performance.now()` before which the attempt may be replayed automatically. */
  readonly replayBound?: number;
  readonly waiting?: ActionWaiting;
}

const attempts = new WeakMap<object, Attempted>();

/** What {@link failedAttempt} recorded for the error it threw, `undefined` for any other value. */
export function attemptOf(e: unknown): Attempted | undefined {
  return typeof e === "object" && e !== null ? attempts.get(e) : undefined;
}

/**
 * The error a failed attempt of a write delivers: `f.error` with its message as given and
 * `f.outcome` applied, which a hook's flags can add to and never remove. Records the outcome in `sends`. A keyed
 * `mayHaveRun` carries `replayUntil` when the row has a window that has not ended on the monotonic
 * clock, and is replayable only before half of it has passed on that clock: the server's record
 * lives `windowMs` from its own admission, which comes after the first send. A refusal of a keyed call whose row has a window,
 * or any failure of another `httpwire` call, is resent only by a person (`manualRetry`).
 */
export function failedAttempt(
  sends: Sends,
  f: Failed,
  call: {
    readonly keyed: boolean;
    readonly windowMs: number | undefined;
    readonly httpwire: boolean;
  },
): ActionError {
  const { error: err, outcome } = f;
  const mayHaveRun = outcome === "mayHaveRun" || err.mayHaveRun === true;
  sends.uncertain = mayHaveRun;
  const replays = call.keyed && call.windowMs !== undefined;
  const windowMs = mayHaveRun && call.keyed ? call.windowMs : undefined;
  const monoEnded =
    windowMs !== undefined &&
    sends.firstMono !== undefined &&
    performance.now() >= sends.firstMono + windowMs;
  const until =
    windowMs !== undefined && sends.firstAt !== undefined && !monoEnded
      ? sends.firstAt + windowMs
      : undefined;
  const bound =
    windowMs !== undefined && sends.firstMono !== undefined
      ? sends.firstMono + windowMs / 2
      : undefined;
  const thrown = new ActionError(err.message, {
    ...(err.status !== undefined && { status: err.status }),
    ...(err.code !== undefined && { code: err.code }),
    ...(err.cause !== undefined && { cause: err.cause }),
    mayHaveRun,
    final: err.final === true,
    manualRetry: (replays ? f.refused === true : call.httpwire) || err.manualRetry === true,
    ...(until !== undefined && { replayUntil: until }),
  });
  attempts.set(thrown, {
    ...(bound !== undefined && { replayBound: bound }),
    ...(f.waiting !== undefined && { waiting: f.waiting }),
  });
  return thrown;
}
