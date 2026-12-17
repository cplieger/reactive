import { WIRE_CODES } from "@cplieger/httpwire";

import type { ClientResult } from "./client.js";
import { KEY, newIdempotencyKey } from "./key.js";

/**
 * What a Keyed write's answers settle about its effect: `done` the server gave its final answer, a
 * success or a refusal of the app's own to the first copy, `notRun` it did not run and the intent
 * ends, `mayHaveRun` a copy may have run and no answer since has settled it.
 */
export type KeyedOutcome = "done" | "notRun" | "mayHaveRun";

/** What an app saves of a `mayHaveRun` intent, in flight or settled, to restore it on reload. */
export interface KeyedSaved {
  readonly key: string;
  readonly firstSentAt: number;
}

/** One persisted intent of a Keyed row: one key, every send of it a person's. */
export interface KeyedAction {
  readonly key: string;
  /** What the sends settled so far, `mayHaveRun` while one is in flight; `undefined` before any. */
  readonly outcome: KeyedOutcome | undefined;
  /** The `Date.now()` at which the first copy that may have been sent was started. */
  readonly firstSentAt: number | undefined;
  /**
   * Whether `send` would send: nothing in flight, no answer yet whose code ends the intent
   * (`idempotency_credential_changed`, `account_mismatch`), and either no copy sent or the
   * outcome `mayHaveRun` within `windowMs` of the first send. The window ends on the wall clock
   * or on `performance.now()`, whichever comes first, and stays ended in this page.
   */
  canSend(): boolean;
  /**
   * Call `request` with the key and answer its result, or `invalid` with nothing sent when
   * {@link canSend} is false. `outcome` and `firstSentAt` are set before `request` is called, so
   * they can be saved during the send; a result that sent nothing (`invalid`, `sent: false`) puts
   * them back. A throw from `request` is rethrown and counts as `mayHaveRun`. `request` returns
   * `clientRequest`'s result, or a wiregen client's, unchanged: its codes and flags are read as
   * httpwire's.
   */
  send<R extends ClientResult<unknown, string>>(
    request: (key: string) => Promise<R>,
  ): Promise<R | ClientResult<never, never>>;
}

/**
 * @internal Codes whose `http` result leaves the effect unknown: the key's state, or a handler
 * that may still commit.
 */
export const MAY_HAVE_RUN_CODES: ReadonlySet<string> = new Set([
  "internal_error",
  "timeout",
  "outcome_unknown",
  "idempotency_in_flight",
  "idempotency_key_reused",
  "idempotency_credential_changed",
]);

/** httpwire's own codes: one its catalog does not flag NoEffect may come from a handler that ran. */
const LIBRARY_CODES: ReadonlySet<string> = new Set(WIRE_CODES);

/**
 * @internal Codes after which an intent sends no more: the key's record is another sign-in's, or
 * the server's expected-account check failed.
 */
export const KEY_ENDED_CODES: ReadonlySet<string> = new Set([
  "idempotency_credential_changed",
  "account_mismatch",
]);

/** @internal httpwire's 409 for a press refused with no effect while an earlier press of the act is
 *  unresolved (`app-api-layer.md` 4.7). */
export const UNRESOLVED = "action_unresolved";

const INVALID = Object.freeze({ ok: false, failure: "invalid", status: 0 } as const);

/**
 * @internal What a failed answer to a copy sent after one that may have run settles, for
 * `keyedAction` and `/actions` alike. Only httpwire's 409 `action_unresolved` (app-api-layer.md
 * 4.7) answers from the key's slot that no copy under the key ran. Any other refusal, a final one
 * of the app's own included, can come before the server read the slot or, like
 * `idempotency_key_reused`, says nothing of what the earlier copy did, so it settles nothing.
 */
export function laterFailure(
  status: number,
  code: string | undefined,
  httpwire: boolean,
): "notRun" | "mayHaveRun" {
  return httpwire && status === 409 && code === UNRESOLVED ? "notRun" : "mayHaveRun";
}

/**
 * What one result settles, or `undefined` when nothing was sent. `first` is whether no earlier
 * copy may have been sent.
 */
function settled(r: ClientResult<unknown, string>, first: boolean): KeyedOutcome | undefined {
  if (r.ok) {
    return "done";
  }
  if (r.failure === "invalid" || ("sent" in r && !r.sent)) {
    return undefined;
  }
  const code = r.failure === "http" || r.failure === "refused" ? r.code : undefined;
  if (!first) {
    // clientRequest reads a write's envelope only under its wire version: its codes are httpwire's.
    return laterFailure(r.status, code, true);
  }
  // No copy under the key ran, whether or not the row lists the code.
  if (r.status === 409 && code === UNRESOLVED) {
    return "notRun";
  }
  if (r.failure !== "http" || MAY_HAVE_RUN_CODES.has(r.code)) {
    return "mayHaveRun";
  }
  if (r.noEffect) {
    return "notRun";
  }
  return LIBRARY_CODES.has(r.code) ? "mayHaveRun" : "done";
}

/**
 * Start one intent of a Keyed row whose spec has `replay.windowMs` of `windowMs`, or restore a
 * `saved` one as `mayHaveRun`; a changed request is a new intent. Throws a `TypeError` unless
 * `windowMs` is a positive safe integer, a `saved` key a key and its time a finite number.
 */
export function keyedAction(windowMs: number, saved?: KeyedSaved): KeyedAction {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0) {
    throw new TypeError("keyedAction: windowMs must be a positive integer");
  }
  const restored = saved === undefined ? undefined : { key: saved.key, at: saved.firstSentAt };
  if (
    restored !== undefined &&
    (typeof restored.key !== "string" || !KEY.test(restored.key) || !Number.isFinite(restored.at))
  ) {
    throw new TypeError("keyedAction: saved must hold a key and a finite firstSentAt");
  }
  const key = restored?.key ?? newIdempotencyKey();
  let outcome: KeyedOutcome | undefined = restored && "mayHaveRun";
  let firstSentAt: number | undefined = restored?.at;
  // The intent's age is also counted on `performance.now()`, which restarts with each page, from
  // its first send here, or from its restore at the age the wall clock gave it then. A saved time
  // ahead of the wall clock shows the clock went back, so that age is unknown.
  let since: { readonly mono: number; readonly age: number } | undefined = restored && {
    mono: performance.now(),
    age: Date.now() - restored.at,
  };
  let inFlight = false;
  let ended = false;
  // A window seen ended stays ended, whatever the wall clock does next.
  let expired = since !== undefined && since.age < 0;
  const inWindow = (at: number): boolean => {
    expired ||=
      Date.now() - at >= windowMs ||
      (since !== undefined && since.age + performance.now() - since.mono >= windowMs);
    return !expired;
  };
  const canSend = (): boolean =>
    !inFlight &&
    !ended &&
    (firstSentAt === undefined || (outcome === "mayHaveRun" && inWindow(firstSentAt)));
  return {
    key,
    get outcome() {
      return outcome;
    },
    get firstSentAt() {
      return firstSentAt;
    },
    canSend,
    async send(request) {
      if (!canSend()) {
        return INVALID;
      }
      inFlight = true;
      const before = { outcome, firstSentAt, since };
      outcome = "mayHaveRun";
      if (firstSentAt === undefined) {
        firstSentAt = Date.now();
        since = { mono: performance.now(), age: 0 };
      }
      try {
        const result = await request(key);
        const now = settled(result, before.outcome === undefined);
        if (now === undefined) {
          ({ outcome, firstSentAt, since } = before);
        } else {
          outcome = now;
        }
        ended ||= "code" in result && KEY_ENDED_CODES.has(result.code);
        return result;
      } finally {
        inFlight = false;
      }
    },
  };
}
