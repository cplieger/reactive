import { KEY_ENDED_CODES } from "../fetch/action.js";
import { isStrings } from "../fetch/client.js";

import { createAction, PAST_BOUND } from "./define.js";
import { ActionError, toActionError } from "./error.js";
import type { Action, ActionDefinition } from "./types.js";
import {
  failedAttempt,
  NO_LISTS,
  refused,
  waitingOf,
  windowEnded,
  windowEndedFailure,
  writeOutcome,
} from "./write-outcome.js";
import type { Failed, Lists, Sends, WriteOutcome } from "./write-outcome.js";

/** Result returned by the transport send function.
 *  `ok: true` means the command was accepted; `ok: false` triggers the
 *  action's error branch, and a failure that may have been delivered is
 *  `mayHaveRun`: no rollback, and resent only under its key. */
export interface TransportSendResult {
  readonly ok: boolean;
  /** The answer's HTTP status, or 0 when none was read. */
  readonly status: number;
  readonly error?: string;
  readonly code?: string;
  /** On a failure with status 0, `false` only when the command never left the page. Absent, the
   *  command may have been delivered. */
  readonly sent?: boolean;
}

/** A command object sent via the transport layer. Must include a `type`
 *  discriminator; additional fields carry the command payload. */
export interface TransportCommand {
  readonly type: string;
  [key: string]: unknown;
}

/** Signature of the consumer-provided send function.
 *  Receives the command and an options bag with an AbortSignal for cancellation. */
export type TransportSendFn = (
  cmd: TransportCommand,
  opts: { signal: AbortSignal },
) => Promise<TransportSendResult>;

/** Command field name carrying the per-dispatch idempotency key injected by
 *  {@link transportAction}. Exported so consumer-authored custom runners can
 *  share the wire convention instead of hand-copying the literal. */
export const IDEMPOTENCY_COMMAND_FIELD = "idempotency_key";

let _send: TransportSendFn | undefined;

/** Configure the global transport adapter. Call once at app boot;
 *  only needed if using `transportAction`. */
export function configureTransport(fn: TransportSendFn): void {
  _send = fn;
}

/** @internal Test-only: reset the transport to unconfigured state. */
export function _resetTransportForTest(): void {
  _send = undefined;
}

/** Caller-facing shape of a transportAction definition. `command`
 *  replaces `run`. Result is `void` because transport.send does not
 *  return a payload (the response arrives later via SSE events). */
interface TransportActionDefinition<TArgs, TOp = unknown> extends Omit<
  ActionDefinition<TArgs, void, TOp>,
  "run"
> {
  /** Build the command for this dispatch; called once per dispatch, as a method of the
   *  definition, and every retry and the notification's Retry send a copy taken then. */
  command: (args: TArgs) => TransportCommand;
  /** The server's replay window for the key: a keyed command that may have been delivered is
   *  resent under its key automatically, under `retry` and `retryable`, before half of `windowMs`
   *  has passed since its first send and never after a refusal, and by the notification's Retry
   *  within `windowMs`. Without it such a failure is final. */
  readonly replay?: { readonly windowMs: number };
  /** On an httpwire server, the row's codes answered with no effect, as `RequestSpec.noEffect`.
   *  With either list, a failure is read by httpwire's rules and, unless keyed with `replay`, only
   *  the notification's Retry resends it, as on an httpwire `apiAction`; with neither, a 4xx is a
   *  refusal and a 5xx may have run. */
  readonly noEffect?: readonly string[];
  /** On an httpwire server, the row's codes answered before the key lookup, as
   *  `RequestSpec.preLookup`. */
  readonly preLookup?: readonly string[];
}

/** The lists a definition gives, or `NO_LISTS`; a list that is not strings is a `TypeError`. */
function listsOf(noEffect: unknown, preLookup: unknown): Lists {
  if (noEffect === undefined && preLookup === undefined) {
    return NO_LISTS;
  }
  if (
    !(noEffect === undefined || isStrings(noEffect)) ||
    !(preLookup === undefined || isStrings(preLookup))
  ) {
    throw new TypeError("transportAction: noEffect and preLookup must be string arrays");
  }
  return { noEffect: new Set(noEffect), preLookup: new Set(preLookup) };
}

function sendError(r: TransportSendResult, aborted: boolean): ActionError {
  if (aborted || r.code === "cancelled") {
    return new ActionError("cancelled", { code: "cancelled" });
  }
  const fallback =
    r.code === "timeout"
      ? "Request timed out"
      : r.code === "network"
        ? "network error"
        : `send failed with status ${String(r.status)}`;
  return new ActionError(r.error ?? fallback, {
    status: r.status,
    ...(r.code !== undefined && { code: r.code }),
  });
}

/** Whether `v` holds a `SharedArrayBuffer`, which `structuredClone` shares rather than copies. */
function holdsShared(v: unknown, seen = new Set<object>()): boolean {
  if (typeof v !== "object" || v === null || seen.has(v)) {
    return false;
  }
  seen.add(v);
  const tag = Object.prototype.toString.call(v);
  if (tag === "[object SharedArrayBuffer]") {
    return true;
  }
  if (ArrayBuffer.isView(v)) {
    return holdsShared(v.buffer, seen);
  }
  const items =
    tag === "[object Map]" || tag === "[object Set]" ? [...(v as Iterable<unknown>)] : v;
  return Object.values(items).some((x) => holdsShared(x, seen));
}

/** What a failed result proves: its own code decides, and an abort only changes the words. */
function failureOf(
  r: TransportSendResult,
  aborted: boolean,
  lists: Lists,
  httpwire: boolean,
  first: boolean,
): Failed {
  const { status, code } = r;
  // An answer the abort cut short lost its code, so its effect is unknown.
  const outcome: WriteOutcome =
    aborted && status > 0 && code === undefined
      ? "mayHaveRun"
      : writeOutcome({ status, code, sent: r.sent }, lists, httpwire, first);
  const error = sendError(r, aborted);
  const waiting = waitingOf({ status, code });
  const ended =
    waiting !== undefined ||
    (status === 0 && code === "invalid") ||
    (status > 0 && code !== undefined && KEY_ENDED_CODES.has(code));
  return {
    error: ended ? { ...toActionError(error), final: true } : error,
    outcome,
    refused: refused({ status, code }),
    ...(waiting !== undefined && { waiting }),
  };
}

/** Build an Action from a transport command descriptor. The generated
 *  `run()` calls the configured send function and throws {@link ActionError}
 *  on `!ok`, so the dispatcher's error branch fires consistently. Every hook
 *  is called as a method of `def`. The key field is not checked against
 *  httpwire's key format: the key is the transport server's. Throws a
 *  `TypeError` unless `replay.windowMs` is a positive safe integer and each
 *  list an array of strings. */
export function transportAction<TArgs, TOp = unknown>(
  def: TransportActionDefinition<TArgs, TOp>,
): Action<TArgs, void> {
  const windowMs: unknown = def.replay?.windowMs;
  if (def.replay !== undefined && !(Number.isSafeInteger(windowMs) && (windowMs as number) > 0)) {
    throw new TypeError("transportAction: replay.windowMs must be a positive integer");
  }
  const lists = listsOf(def.noEffect, def.preLookup);
  // With lists the server is httpwire's, whose 4xx can come from a handler that ran.
  const httpwire = lists !== NO_LISTS;
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- void used as generic type argument
  return createAction<TArgs, void, TOp>(
    def,
    () => {
      // Taken when dispatch() is called, so a configureTransport call after it reaches no send of it.
      const send = _send;
      const sends: Sends = { uncertain: false };
      let pinned: { readonly cmd: TransportCommand; readonly replayable: boolean } | undefined;
      const attempt = async (
        args: TArgs,
        signal: AbortSignal,
        key: string | undefined,
        replayBound: number | undefined,
      ): Promise<Failed | undefined> => {
        // Nothing is sent before the adapter is called.
        const unsent = (e: unknown): Failed => ({
          error: toActionError(e),
          outcome: sends.uncertain ? "mayHaveRun" : "notRun",
        });
        if (send === undefined) {
          return unsent(
            new ActionError("Transport not configured. Call configureTransport() at boot.", {
              code: "transport_not_configured",
            }),
          );
        }
        if (pinned === undefined) {
          let raw: TransportCommand;
          try {
            raw = def.command(args);
          } catch (e) {
            return unsent(e);
          }
          const cmd = key === undefined ? raw : { ...raw, [IDEMPOTENCY_COMMAND_FIELD]: key };
          // A copy, so a change to the args' nested objects reaches no later send; a command that
          // cannot be copied, or whose copy shares memory with the args, cannot be replayed.
          try {
            const copy = structuredClone(cmd);
            pinned = { cmd: copy, replayable: !holdsShared(copy) };
          } catch {
            pinned = { cmd, replayable: false };
          }
        }
        // Checked at the send, after every callback the click ran.
        if (windowEnded(sends, key !== undefined, windowMs as number | undefined)) {
          return windowEndedFailure();
        }
        // Each send gets its own copy, so an adapter that changes the command changes no later send.
        const cmd = pinned.replayable ? structuredClone(pinned.cmd) : pinned.cmd;
        // Read after the copy, which a large command makes slow, as the last step before the send.
        if (replayBound !== undefined && performance.now() >= replayBound) {
          throw PAST_BOUND;
        }
        const first = sends.firstAt === undefined;
        sends.firstAt ??= Date.now();
        sends.firstMono ??= performance.now();
        try {
          const r = await send(cmd, { signal });
          if (r.ok) {
            return undefined;
          }
          const failed = failureOf(r, signal.aborted, lists, httpwire, !sends.uncertain);
          // No copy has left yet, so the window starts at the send that does.
          if (first && r.sent === false && failed.outcome === "notRun") {
            delete sends.firstAt;
            delete sends.firstMono;
          }
          return failed;
        } catch (e) {
          // The adapter was called, so a throw or a malformed result leaves the effect unknown.
          return { error: toActionError(e), outcome: "mayHaveRun" };
        }
      };
      return async (args, signal, ctx, replayBound) => {
        const key = ctx?.idempotencyKey;
        const failed = await attempt(args, signal, key, replayBound);
        if (failed === undefined) {
          return undefined;
        }
        const error =
          pinned?.replayable === false
            ? { ...toActionError(failed.error), final: true }
            : failed.error;
        throw failedAttempt(
          sends,
          { ...failed, error },
          { keyed: key !== undefined, windowMs: windowMs as number | undefined, httpwire },
        );
      };
    },
    () => _send,
  );
}
