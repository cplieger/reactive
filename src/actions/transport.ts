import { KEY_ENDED_CODES } from "../fetch/action.js";
import { isStrings } from "../fetch/client.js";

import { createAction, PAST_BOUND } from "./define.js";
import { checkHooks } from "./define-helpers.js";
import { ActionError, toActionError } from "./error.js";
import type { Action, ActionDefinition, ErrorDecision } from "./types.js";
import {
  decideFailure,
  failedAttempt,
  NO_LISTS,
  refused,
  waitingOf,
  windowEnded,
  windowEndedFailure,
  writeOutcome,
} from "./write-outcome.js";
import type { Decided, Failed, Lists, Sends, WriteOutcome } from "./write-outcome.js";

/** Result returned by the transport send function.
 *  `ok: true` means the command was accepted; `ok: false` triggers the
 *  action's error branch, and a failure that may have been delivered is
 *  `mayHaveRun`: no rollback, and resent only under its key. */
export interface TransportSendResult {
  readonly ok: boolean;
  /** The answer's HTTP status, or 0 when none was read. */
  readonly status: number;
  /** The server's or the adapter's text for a failure: developer text, never shown. */
  readonly error?: string;
  readonly code?: string;
  /** On a failure with status 0, `false` only when the command never left the page. Absent, the
   *  command may have been delivered. */
  readonly sent?: boolean;
  /** The answer's parsed body, a success's or a failure's. Server-controlled: classification
   *  reads only whether it is present and the `action_unresolved` facts; `decode` and
   *  `decodeError` read the rest. */
  readonly body?: unknown;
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
 *  {@link transportAction}; a command that sets it itself is `invalid`. Exported so
 *  consumer-authored custom runners can share the wire convention instead of hand-copying the literal. */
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

/** Context passed to {@link TransportActionDefinition.decode}. */
export interface TransportDecodeContext {
  /** The status of the successful answer. */
  readonly status: number;
}

/** A failed send with a real answer, as `decodeError` sees it. */
export interface TransportErrorInfo {
  /** Greater than 0. */
  readonly status: number;
  readonly error?: string;
  readonly code?: string;
  /** Server-controlled: check its shape before reading a field. */
  readonly body?: unknown;
}

type TransportDecode<TResult> = (body: unknown, ctx: TransportDecodeContext) => TResult;

interface TransportFields<TArgs, TResult, TOp> extends Omit<
  ActionDefinition<TArgs, TResult, TOp>,
  "run"
> {
  /** Build the command for this dispatch; called once per dispatch, as a method of the
   *  definition, and every retry and the notification's Retry send a copy taken then. */
  command: (args: TArgs) => TransportCommand;
  /** Reinterpret a failed send that has a real answer: `{ kind: "success", value }` resolves the
   *  dispatch, `{ kind: "error", error }` replaces the error, `undefined` keeps it. Runs after the
   *  failure is classified, and the replacement, or a throw, keeps its `mayHaveRun`, `final` and
   *  `manualRetry`. A status not above 0, an aborted send, a code that ends the key and
   *  a 409 `action_unresolved` that settles the dispatch waiting never reach it; a return that is
   *  neither `undefined` nor a decision fails the dispatch with the code `bad_decision`. */
  decodeError?: (info: TransportErrorInfo) => ErrorDecision<TResult> | undefined;
  /** The server's replay window for the key: a keyed command that may have been delivered is
   *  resent under its key automatically, under `retry` and `retryable`, before half of `windowMs`
   *  has passed since its first send and never after a refusal, and by the notification's Retry
   *  within `windowMs`. Without it such a failure is final. */
  readonly replay?: { readonly windowMs: number };
  /** The codes the server answers when the command ran nothing. While no earlier copy may have
   *  run, such a code settles that the command ran nothing, and a failure outside `noEffect`
   *  follows the plain rule: a 4xx ran nothing and a 5xx may have run. After a copy that may have
   *  run, every failure keeps the command may-have-run. No list overrides the codes that always
   *  may have run, such as `upload_over_cap` and `outcome_unknown` (docs/lifecycle.md, "Writes
   *  that may have run"). */
  readonly noEffect?: readonly string[];
  /** @deprecated Changes no `/actions` verdict; its removal is decided at reactive's next breaking
   *  release. A list that is not strings still throws. */
  readonly preLookup?: readonly string[];
}

/** A transportAction definition. A result other than `void` needs `decode`; a `void` one's
 *  `decode` may only check the body, returning nothing. `decode` gets a successful answer's
 *  `body`, is called as a method of the definition, and its throw fails the dispatch
 *  `mayHaveRun`, since the server answered success. */
export type TransportActionDefinition<TArgs, TResult = void, TOp = unknown> = TransportFields<
  TArgs,
  TResult,
  TOp
> &
  // `undefined`, not `void`: any function is assignable to one returning `void`, so a
  // value-returning `decode` on `transportAction<A>` would compile and its value be lost.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- the void result is the branch's test
  ([TResult] extends [void]
    ? { readonly decode?: TransportDecode<undefined> }
    : { readonly decode: TransportDecode<TResult> });

/** The lists a definition gives, or `NO_LISTS`; a list that is not strings is a `TypeError`. */
function listsOf(noEffect: unknown, preLookup: unknown): Lists {
  if (
    !(noEffect === undefined || isStrings(noEffect)) ||
    !(preLookup === undefined || isStrings(preLookup))
  ) {
    throw new TypeError("transportAction: noEffect and preLookup must be string arrays");
  }
  return noEffect === undefined ? NO_LISTS : { noEffect: new Set(noEffect) };
}

/** A send result's fields, each read once inside the adapter's guard; `code` and `error` only as strings. */
interface Answer {
  readonly status: number;
  readonly code: string | undefined;
  readonly error: string | undefined;
  readonly sent: boolean | undefined;
  readonly body: unknown;
}

function answerOf(r: TransportSendResult): Answer {
  const { status, code, error, sent, body } = r as Readonly<
    Record<keyof TransportSendResult, unknown>
  >;
  return {
    status: status as number,
    code: typeof code === "string" ? code : undefined,
    error: typeof error === "string" ? error : undefined,
    sent: sent as boolean | undefined,
    body,
  };
}

function sendError(r: Answer, aborted: boolean): ActionError {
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
function failureOf(r: Answer, aborted: boolean, lists: Lists, first: boolean): Failed {
  const { status, code, body } = r;
  // An answer the abort cut short lost its code, so its effect is unknown.
  const outcome: WriteOutcome =
    aborted && status > 0 && code === undefined
      ? "mayHaveRun"
      : writeOutcome({ status, code, sent: r.sent, body }, lists, false, first);
  const error = sendError(r, aborted);
  const waiting = waitingOf({ status, code, body }, outcome);
  const ended =
    waiting !== undefined ||
    (status === 0 && code === "invalid") ||
    (status > 0 && code !== undefined && KEY_ENDED_CODES.has(code));
  return {
    error: ended ? { ...toActionError(error), final: true } : error,
    outcome,
    refused: refused({ status, code, body }),
    ...(waiting !== undefined && { waiting }),
  };
}

/** Build an Action from a transport command descriptor. The generated
 *  `run()` calls the configured send function and throws {@link ActionError}
 *  on a failure, classified as may-have-run or not before `decodeError` runs,
 *  so no hook can clear `mayHaveRun`, `final` or `manualRetry`. Every hook
 *  is called as a method of `def`. The key field is not checked against
 *  httpwire's key format: the key is the transport server's. Throws a
 *  `TypeError` unless `replay.windowMs` is a positive safe integer, each
 *  list an array of strings, and `decode` and `decodeError` functions when present. */
export function transportAction<TArgs, TResult = void, TOp = unknown>(
  def: TransportActionDefinition<TArgs, TResult, TOp>,
): Action<TArgs, TResult> {
  const windowMs: unknown = def.replay?.windowMs;
  if (def.replay !== undefined && !(Number.isSafeInteger(windowMs) && (windowMs as number) > 0)) {
    throw new TypeError("transportAction: replay.windowMs must be a positive integer");
  }
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- no verdict reads it; still checked
  const lists = listsOf(def.noEffect, def.preLookup);
  checkHooks("transportAction", def);
  // Either branch of the definition's `decode`; a `void` result's value is `undefined`.
  const hooks = def as TransportFields<TArgs, TResult, TOp> & {
    readonly decode?: TransportDecode<TResult>;
  };
  return createAction<TArgs, TResult, TOp>(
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
      ): Promise<Decided<TResult>> => {
        // Nothing is sent before the adapter is called.
        const unsent = (e: unknown): Decided<TResult> => ({
          ok: false,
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
            const built: unknown = def.command(args);
            if (
              typeof built !== "object" ||
              built === null ||
              typeof (built as Partial<TransportCommand>).type !== "string"
            ) {
              throw new ActionError("command must return an object with a string type", {
                code: "invalid",
                final: true,
              });
            }
            raw = built as TransportCommand;
            if (Object.hasOwn(raw, IDEMPOTENCY_COMMAND_FIELD)) {
              throw new ActionError(
                `command may not set ${IDEMPOTENCY_COMMAND_FIELD}: the library sets it`,
                { code: "invalid", final: true },
              );
            }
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
          return { ok: false, ...windowEndedFailure() };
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
        let ok: boolean;
        let answer: Answer;
        try {
          const r: unknown = await send(cmd, { signal });
          if (typeof r !== "object" || r === null) {
            throw new ActionError("transport send result is not an object", { code: "bad_result" });
          }
          ok = Boolean((r as { readonly ok?: unknown }).ok);
          answer = answerOf(r as TransportSendResult);
        } catch (e) {
          // The adapter was called, so a throw or a malformed result leaves the effect unknown.
          return { ok: false, error: toActionError(e), outcome: "mayHaveRun" };
        }
        if (ok) {
          const { decode } = hooks;
          if (decode === undefined) {
            return { ok: true, value: undefined as TResult };
          }
          try {
            const value = await Promise.resolve(
              decode.call(def, answer.body, { status: answer.status }),
            );
            return { ok: true, value };
          } catch (e) {
            // The server answered success, so the effect is unknown.
            return { ok: false, error: toActionError(e), outcome: "mayHaveRun" };
          }
        }
        const failed = failureOf(answer, signal.aborted, lists, !sends.uncertain);
        // No copy has left yet, so the window starts at the send that does.
        if (first && answer.sent === false && failed.outcome === "notRun") {
          delete sends.firstAt;
          delete sends.firstMono;
        }
        const { decodeError } = hooks;
        const { status, error, code, body } = answer;
        return decideFailure(
          failed,
          answer,
          signal.aborted,
          decodeError &&
            (() =>
              decodeError.call(def, {
                status,
                ...(error !== undefined && { error }),
                ...(code !== undefined && { code }),
                ...(body !== undefined && { body }),
              })),
        );
      };
      return async (args, signal, ctx, replayBound) => {
        const key = ctx?.idempotencyKey;
        const decided = await attempt(args, signal, key, replayBound);
        if (decided.ok) {
          return decided.value;
        }
        const { ok: _, ...failed } = decided;
        const error =
          pinned?.replayable === false
            ? { ...toActionError(failed.error), final: true }
            : failed.error;
        throw failedAttempt(
          sends,
          { ...failed, error },
          { keyed: key !== undefined, windowMs: windowMs as number | undefined, httpwire: false },
        );
      };
    },
    () => _send,
  );
}
