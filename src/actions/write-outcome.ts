// One table decides whether a failed write may have run, before any app hook sees the failure.
// It reads the same flags as keyedAction's `settled`, and the two agree for any spec whose
// preLookup codes are all noEffect, which wiregen guarantees.

import { MAY_HAVE_RUN_CODES } from "../fetch/action.js";

import { ActionError } from "./error.js";
import type { ActionErrorLike } from "./types.js";

/** Appended to a failure that leaves a write's effect unknown. */
export const MAY_HAVE_RUN = "it may already be saved; check before sending it again";

/** What one failed attempt of a write proves: it ran nothing, or it may have run. */
export type WriteOutcome = "notRun" | "mayHaveRun";

/** A row's codes answered with no effect, and those answered before the key lookup. */
export interface Lists {
  readonly noEffect: ReadonlySet<string>;
  readonly preLookup: ReadonlySet<string>;
}

export const NO_LISTS: Lists = { noEffect: new Set(), preLookup: new Set() };

/** One failed attempt, as an `ApiErr` or a `TransportSendResult` carries it. */
interface Failure {
  readonly status: number;
  readonly code?: string | undefined;
  readonly sent?: boolean | undefined;
  readonly body?: unknown;
}

/**
 * Classify one failed attempt of a write. `httpwire` is the layer's `wireVersion` being set, and
 * `first` is whether no earlier copy of the dispatch may have run: a refusal before the key
 * lookup proves only that this copy ran nothing.
 */
export function writeOutcome(
  err: Failure,
  lists: Lists,
  httpwire: boolean,
  first: boolean,
): WriteOutcome {
  const copy = first ? "notRun" : "mayHaveRun";
  const { status, code } = err;
  if (status === 0) {
    const unsent =
      err.sent === false && (code === "network" || code === "timeout" || code === "cancelled");
    return code === "invalid" || unsent ? copy : "mayHaveRun";
  }
  const clientError = status >= 400 && status < 500;
  if (code === undefined) {
    return clientError && !httpwire ? copy : "mayHaveRun";
  }
  if (
    (code === "decode" && ((status >= 200 && status < 300) || status === 304)) ||
    (code === "unexpected" && err.body === undefined) ||
    MAY_HAVE_RUN_CODES.has(code)
  ) {
    return "mayHaveRun";
  }
  // httpwire's client contract, rule 4: a 409 wire_mismatch ran nothing, before any lookup.
  if (httpwire && status === 409 && code === "wire_mismatch") {
    return copy;
  }
  if (lists.noEffect.has(code)) {
    return lists.preLookup.has(code) ? copy : "notRun";
  }
  return clientError && !httpwire && code !== "upload_over_cap" ? copy : "mayHaveRun";
}

/** One dispatch's sends, shared by its retries and its Retry. */
export interface Sends {
  /** The `Date.now()` before the first copy was sent. */
  firstAt?: number;
  /** A copy may have run, and no answer since has settled it. */
  uncertain: boolean;
}

/**
 * The error a failed attempt of a write delivers: `err`'s words with `outcome` applied, which a
 * hook's flags can add to and never remove. Records the outcome in `sends`. A keyed `mayHaveRun`
 * carries `replayUntil` when the row has a window.
 */
export function failedAttempt(
  sends: Sends,
  err: ActionErrorLike,
  outcome: WriteOutcome,
  call: {
    readonly keyed: boolean;
    readonly windowMs: number | undefined;
    readonly manualRetry: boolean;
  },
): ActionError {
  const mayHaveRun = outcome === "mayHaveRun" || err.mayHaveRun === true;
  sends.uncertain = mayHaveRun;
  const until =
    mayHaveRun && call.keyed && call.windowMs !== undefined && sends.firstAt !== undefined
      ? sends.firstAt + call.windowMs
      : undefined;
  const message =
    mayHaveRun && !err.message.endsWith(MAY_HAVE_RUN)
      ? `${err.message}: ${MAY_HAVE_RUN}`
      : err.message;
  return new ActionError(message, {
    ...(err.status !== undefined && { status: err.status }),
    ...(err.code !== undefined && { code: err.code }),
    ...(err.cause !== undefined && { cause: err.cause }),
    mayHaveRun,
    final: err.final === true,
    manualRetry: call.manualRetry || err.manualRetry === true,
    ...(until !== undefined && { replayUntil: until }),
  });
}
