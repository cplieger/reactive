import type { ClientResult } from "./client.js";
import { KEY, newIdempotencyKey, SLOT_GRACE_MS } from "./key.js";

/**
 * What a Keyed write's answers settle about its effect: `done` it ran, `notRun` it did not and a
 * same-key resend cannot change that, `mayHaveRun` only the server's record of the key knows.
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
   * Whether `send` would send: nothing in flight, no answer `idempotency_record_expired` or
   * `idempotency_record_stale` yet, and either no copy sent or the outcome `mayHaveRun` within
   * `windowMs` of the first send, where the server replays rather than runs.
   */
  canSend(): boolean;
  /**
   * Call `request` with the key and answer its result, or `invalid` with nothing sent when
   * {@link canSend} is false. `outcome` and `firstSentAt` are set before `request` is called, so
   * they can be saved during the send; a result that sent nothing (`invalid`, `sent: false`) puts
   * them back. A throw from `request` is rethrown and counts as `mayHaveRun`.
   */
  send<R extends ClientResult<unknown, string>>(
    request: (key: string) => Promise<R>,
  ): Promise<R | ClientResult<never, never>>;
}

/** Codes whose `http` result leaves the effect unknown: the key's state, or a handler that may still commit. */
const MAY_HAVE_RUN_CODES = new Set([
  "internal_error",
  "timeout",
  "outcome_unknown",
  "store_unavailable",
  "idempotency_in_flight",
  "idempotency_key_reused",
  "idempotency_credential_changed",
]);

/**
 * httpwire's routing refusals, answered before any handler and not flagged NoEffect in its catalog
 * (httpwire catalog.go `serverPreLookup`): nothing ran, and a resend meets the same route.
 */
const ROUTING_CODES = new Set([
  "not_found",
  "method_not_allowed",
  "host_not_allowed",
  "loopback_only",
]);

/**
 * @internal Codes on which the server has no answer for the key and runs nothing under it: a
 * resend under the key gets the same refusal, and only reading the outcome tells.
 */
export const KEY_ENDED_CODES: ReadonlySet<string> = new Set([
  "idempotency_record_expired",
  "idempotency_record_stale",
]);

const INVALID = Object.freeze({ ok: false, failure: "invalid", status: 0 } as const);

/** What one result settles, or `undefined` when nothing was sent. */
function settled(r: ClientResult<unknown, string>): KeyedOutcome | undefined {
  if (r.ok) {
    return "done";
  }
  switch (r.failure) {
    case "invalid":
      return undefined;
    case "network":
    case "timeout":
    case "cancelled":
      return r.sent ? "mayHaveRun" : undefined;
    case "http":
      if (MAY_HAVE_RUN_CODES.has(r.code) || KEY_ENDED_CODES.has(r.code) || r.preLookup) {
        return "mayHaveRun";
      }
      return r.noEffect || ROUTING_CODES.has(r.code) ? "notRun" : "done";
    case "refused":
      return ROUTING_CODES.has(r.code) ? "notRun" : "mayHaveRun";
    case "unexpected":
    case "decode":
    case "truncated":
      return "mayHaveRun";
  }
}

/**
 * Start one intent of a Keyed row whose spec has `replay.windowMs` of `windowMs`, or restore a
 * `saved` one as `mayHaveRun`; a changed request is a new intent. Throws a `TypeError` unless
 * `windowMs` is a positive integer of at most 30 days, under httpwire's `SlotGrace` so no key the
 * server has forgotten is sent again, and a `saved` key is a key and its time a finite number.
 */
export function keyedAction(windowMs: number, saved?: KeyedSaved): KeyedAction {
  if (!Number.isSafeInteger(windowMs) || windowMs <= 0 || windowMs > SLOT_GRACE_MS) {
    throw new TypeError("keyedAction: windowMs must be a positive integer of at most 30 days");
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
  let inFlight = false;
  let ended = false;
  const canSend = (): boolean =>
    !inFlight &&
    !ended &&
    (firstSentAt === undefined ||
      (outcome === "mayHaveRun" && Date.now() - firstSentAt < windowMs));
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
      const before = { outcome, firstSentAt };
      outcome = "mayHaveRun";
      firstSentAt ??= Date.now();
      try {
        const result = await request(key);
        const now = settled(result);
        if (now === undefined) {
          ({ outcome, firstSentAt } = before);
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
