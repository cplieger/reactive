/** Lifecycle status of a single dispatched action instance.
 *
 *  - `"pending"` — optimistic ran (if any), run() in flight
 *  - `"success"` — run() resolved
 *  - `"error"` — run() threw; rollback ran
 *  - `"cancelled"` — action.cancel() called or signal aborted externally */
export type ActionLifecycleStatus = "pending" | "success" | "error" | "cancelled";

/** Errors thrown by an action's run() function. ActionError subclass
 *  in error.ts attaches HTTP status + server error code metadata. */
export interface ActionErrorLike {
  /** Developer text: the server's or the thrower's words as given, or reactive's own diagnostic.
   *  A failure reactive detects itself always carries a `code`; a failed transport send result
   *  with no `code` keeps only its `status`. reactive never shows it, and an app
   *  words a failure from `code`, `status` and `mayHaveRun`. */
  readonly message: string;
  /** HTTP status if applicable. */
  readonly status?: number;
  /** Server-side error code. */
  readonly code?: string;
  readonly cause?: unknown;
  /** The write may have run: its optimistic state is not rolled back, and only a keyed dispatch
   *  resends it, under the same key, before {@link replayUntil}. An `apiAction` or
   *  `transportAction` whose row declares `replay` resends it automatically under `retry` and
   *  `retryable`, before half the window has passed and never after a refusal; the notification
   *  offers Retry once those resends end. */
  readonly mayHaveRun?: boolean;
  /** No retry and no Retry runs: a resend gets the same answer, or would run again a write the
   *  server may have run. */
  readonly final?: boolean;
  /** No automatic retry resends it; only the notification's Retry, a person's resend. */
  readonly manualRetry?: boolean;
  /** The `Date.now()` before which a resend under the dispatch's key is replayed, not run again.
   *  A keyed `mayHaveRun` failure without it, or delivered at or past it, is final. */
  readonly replayUntil?: number;
}

/** @internal The lifecycle fields every action-log record carries, sensitive
 *  or not. Each is a number or a string the framework sets, so none can hold
 *  a value from args, result or run(); a payload-bearing field belongs on the
 *  non-sensitive arm of {@link ActionInstance}. */
export interface ActionInstanceFields {
  /** Unique per dispatch. */
  readonly id: string;
  /** Matches ActionDefinition.name. */
  readonly name: string;
  readonly status: ActionLifecycleStatus;
  /** Date.now() when dispatch() was called. */
  readonly dispatchedAt: number;
  /** Date.now() when run() begins (after scope queue). */
  readonly startedAt: number;
  /** Date.now() at terminal state. */
  readonly completedAt?: number;
  /** Total run() invocations (1 = no retry; >1 = retries fired). */
  readonly attempts?: number;
}

/** Snapshot of a single in-flight or historical action invocation, stored in
 *  the registry log. A `sensitive` definition's records carry no `args`,
 *  `result` or `error`; narrow on `sensitive` before reading `args`. */
export type ActionInstance<TArgs = unknown, TResult = unknown> =
  | (ActionInstanceFields & {
      readonly sensitive?: never;
      readonly args: TArgs;
      /** Present iff status === "success". */
      readonly result?: TResult;
      /** Present iff status === "error". */
      readonly error?: ActionErrorLike;
    })
  | (ActionInstanceFields & {
      readonly sensitive: true;
      readonly args?: never;
      readonly result?: never;
      readonly error?: never;
    });

/** A literal string, a function of the args and the payload, or `false` for no notification. */
export type NotificationSpec<TArgs, TPayload> =
  string | ((args: TArgs, payload: TPayload) => string) | false;

/** What a `decodeError` hook decides: resolve the dispatch with `value`, or replace the error. */
export type ErrorDecision<TResult> =
  | { readonly kind: "success"; readonly value: TResult }
  | { readonly kind: "error"; readonly error: ActionErrorLike };

/** Per-dispatch context passed to run() as the 3rd argument. Mostly
 *  populated by the framework so adapters (apiAction, transportAction)
 *  can read out values like the idempotency key without the caller
 *  having to plumb them. */
export interface ActionContext {
  /** Stable identifier for this dispatch (matches the registry's
   *  ActionInstance.id). */
  readonly instanceID: string;
  /** Set when ActionDefinition.idempotencyKey is configured. The
   *  framework generates this once per dispatch (not per retry). */
  readonly idempotencyKey?: string;
}

/** Configuration for automatic retry of transient failures. */
export interface RetryConfig {
  /** Additional attempts beyond the first (e.g. 2 = up to 3 total). */
  readonly count: number;
  /** Milliseconds before each retry. Number form: exponential backoff via
   *  `delay × factor^(attempt-1)`, capped at 5s. Function form: full
   *  control — receives the attempt number and the triggering error. */
  readonly delay: number | ((attempt: number, err: ActionErrorLike) => number);
  /** Backoff multiplier per retry. Default 2. Ignored when `delay` is a function. */
  readonly factor?: number;
}

/** Standard retry config: 2 retries, 300ms initial delay. */
export const RETRY_STANDARD: RetryConfig = { count: 2, delay: 300 } as const;

/** Declarative description of an action, consulted on every dispatch. Only
 *  `name` and `run` are required; function-valued members are re-evaluated
 *  per dispatch, each called as a method of the definition. A throw from a
 *  callback, `rollback` or a notification spec is logged and leaves the
 *  outcome unchanged; a throw from `optimistic` fails the dispatch before
 *  run(), with code `"optimistic_failed"` unless the error carries its own. */
export interface ActionDefinition<TArgs, TResult, TOp = unknown> {
  /** Stable identifier, e.g. "chat.delete", "files.create".
   *  Used in the registry log, and as the error notice's `action`. */
  readonly name: string;

  /** The work the action performs. Must throw ActionError on failure
   *  (or any Error — wrappers will normalise). */
  run: (args: TArgs, signal: AbortSignal, ctx?: ActionContext) => Promise<TResult>;

  /** Optional optimistic mutation. Runs synchronously before run(). */
  optimistic?: (args: TArgs) => TOp | undefined;

  /** Undo the optimistic mutation. Called on error OR cancellation, never on
   *  success, a run() that resolves after a cancellation included, and never
   *  for a failure that says `mayHaveRun`. The `err` carries
   *  {code:'cancelled'} on the cancellation path. */
  rollback?: (args: TArgs, op: TOp | undefined, err: ActionErrorLike) => void;

  /** Notification on success. Default: no notification. */
  success?: NotificationSpec<TArgs, TResult>;

  /** The words of this action's error notice: a string as given, a function's return, or
   *  `false` for no notice. Without it the notice carries no words, and the notifier words it. */
  error?: NotificationSpec<TArgs, ActionErrorLike>;

  /** Definition-level success callback. Fires on every successful dispatch.
   *  Mirrors TanStack Query's mutation-level onSuccess. */
  onSuccess?: (result: TResult, args: TArgs) => void;

  /** Definition-level error callback. Fires on every failed dispatch.
   *  Mirrors TanStack Query's mutation-level onError. */
  onError?: (err: ActionErrorLike, args: TArgs) => void;

  /** Definition-level settled callback. Fires after every dispatch
   *  (success, error, or cancellation). Mirrors TanStack Query's onSettled. */
  onSettled?: (args: TArgs) => void;

  /** Classify whether an error qualifies for retry. Without it the action
   *  never retries and its error notification has no retry button. */
  retryable?: (err: ActionErrorLike) => boolean;

  /** Auto-retry transient failures before surfacing the error notification.
   *  Without it the action makes one automatic attempt per dispatch; an
   *  at-most-once server effect needs server-side deduplication. */
  retry?: RetryConfig;

  /** Auto-retry behavior when offline. Default `"online"`. */
  networkMode?: "online" | "always";

  /** Timeout in milliseconds for the run() function. Uses AbortSignal.timeout()
   *  composed with the cancellation signal. If run() exceeds this duration,
   *  the signal aborts with a TimeoutError. */
  timeout?: number;

  /** Serialize concurrent dispatches sharing the same scope key. */
  scope?: string | ((args: TArgs) => string);

  /** Generate an idempotency key per dispatch. */
  idempotencyKey?: boolean | ((args: TArgs) => string);

  /** Collapse concurrent dispatches with matching key into one in-flight promise. */
  dedupe?: boolean | ((args: TArgs) => string);

  /** For a call carrying a plaintext secret: the action log and every
   *  registry listener get each instance without `args`, `result` and
   *  `error`, so the result and the error reach only the dispatch's handle,
   *  the callbacks and the notifications (the error notice carries the
   *  error, as `onError` does). Combined with `retry` or
   *  `retryable`, defineAction() throws: a retry button would hold the args.
   *  A dispatch ignores `retry` and `retryable` the definition gains later. */
  sensitive?: true;
}

/** A registered action, returned by defineAction(). Can be dispatched
 *  many times; each dispatch is a separate instance with its own
 *  cancellation token. */
export interface Action<TArgs, TResult> {
  readonly name: string;

  /** Run the action. Returns a DispatchHandle with the result promise
   *  and a per-dispatch abort() method (RTK pattern). */
  dispatch(args: TArgs, opts?: DispatchOptions<TArgs, TResult>): DispatchHandle<TResult>;

  /** Abort the signal of every in-flight instance. One that ends on the
   *  abort is "cancelled"; a run() that resolves anyway is a success. */
  cancel(): void;
}

/** Typed terminal outcome of a single dispatch, resolved by
 *  {@link DispatchHandle.outcome}. Distinguishes the states the handle's own
 *  `TResult | null` resolution collapses: success (including a legitimate
 *  `null` / `undefined` result), failure (carrying the normalized error),
 *  cancellation, and a write waiting on an earlier one ({@link ActionWaiting}). */
export type ActionOutcome<TResult> =
  | { readonly status: "success"; readonly value: TResult; readonly attempts?: number }
  | { readonly status: "error"; readonly error: ActionErrorLike; readonly attempts?: number }
  | { readonly status: "cancelled"; readonly mayHaveRun?: true }
  | ({ readonly status: "waiting"; readonly attempts?: number } & ActionWaiting);

/** A write the server refused with httpwire's 409 `action_unresolved`: it ran nothing because an
 *  earlier press of the act is unresolved, so it is rolled back and gets no notification, Retry,
 *  automatic resend or `onError`. `detail` holds the body's string `action_id` and `since`;
 *  `retryAfterMs` is the answer's `retry_after_ms` or `Retry-After`, when present. */
export interface ActionWaiting {
  readonly code: "action_unresolved";
  readonly detail: { readonly action_id?: string; readonly since?: string };
  readonly retryAfterMs?: number;
}

/** Handle returned by dispatch(). An augmented Promise with an abort()
 *  method for per-dispatch cancellation (mirrors RTK createAsyncThunk).
 *  Can be awaited directly as a Promise. */
export interface DispatchHandle<TResult> extends Promise<TResult | null> {
  /** Abort this specific dispatch; other in-flight dispatches of the same
   *  action are unaffected. One still queued behind its `scope` settles
   *  cancelled at once. On a handle that joined through `dedupe`, only this
   *  call settles cancelled: the dispatch it joined keeps running. */
  abort(): void;
  /** Opt-in typed terminal outcome. Resolves alongside the handle (it never
   *  rejects) with a discriminated {@link ActionOutcome}, letting a caller
   *  distinguish a legitimate `null` result from failure or cancellation
   *  without wiring callbacks. The never-rejecting `TResult | null`
   *  resolution and the callback tiers remain the canonical surface. */
  readonly outcome: Promise<ActionOutcome<TResult>>;
}

/** Per-dispatch overrides. */
export interface DispatchOptions<TArgs = unknown, TResult = unknown> {
  /** Suppress the success notification for this call. Errors still notify. */
  readonly silent?: boolean;
  /** Per-call success callback. Fires after the action-level notification. */
  readonly onSuccess?: (result: TResult, args: TArgs) => void;
  /** Per-call error callback. Fires after the action-level error notification. */
  readonly onError?: (err: ActionErrorLike, args: TArgs) => void;
  /** Per-call settled callback. Fires for success, error, AND cancellation. */
  readonly onSettled?: (args: TArgs) => void;
  /** Aborting it cancels this dispatch as `abort()` does: before it starts
   *  (a dispatch queued behind its `scope` settles at once and never runs),
   *  or mid-run, aborting run()'s signal with this signal's reason. An
   *  already-aborted signal cancels the dispatch without running it. */
  readonly signal?: AbortSignal;
}

/** HTTP request descriptor used by apiAction(). GET and HEAD are included
 *  for read actions that want notification/cancellation semantics; neither
 *  carries a body. The redirect mode comes from configureApi; a `redirect`
 *  field here is ignored. A write carries `body` or `rawBody`, never both: a JavaScript caller passing both
 *  fails the dispatch with code `"invalid"` before anything is sent. */
export type RequestSpec =
  | ReadRequest<"GET">
  | ReadRequest<"HEAD">
  | (BodyRequest & {
      /** JSON-encoded request body. */
      readonly body?: unknown;
      readonly rawBody?: undefined;
    })
  | (BodyRequest & {
      /** Absent, or `null`, which counts as absent. */
      readonly body?: null;
      /** Pre-encoded request body, sent as-is with NO JSON encoding and NO
       *  automatic Content-Type — set the type via `headers` (e.g. a YAML
       *  document with `Content-Type: text/yaml`). The request() function is
       *  the encoder seam: compute the encoded payload there per dispatch. It is
       *  copied when the request is built; a `ReadableStream` fails `invalid`. */
      readonly rawBody?: BodyInit;
    });

// One arm per read method, so a method check narrows a spec to its body arms.
interface ReadRequest<M extends "GET" | "HEAD"> extends RequestFields {
  readonly method: M;
}

interface BodyRequest extends RequestFields {
  readonly method: "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
  /** The row's replay window, as `EndpointSpec.replay`: a keyed write that may have run is resent
   *  under its key only within `windowMs` of its first send. */
  readonly replay?: { readonly windowMs: number };
  /** The row's codes answered with no effect, as `EndpointSpec.noEffect` from its generated spec
   *  or the app's `ERROR_CODES` record. A failure's code outside them may have run. After a copy
   *  that may have run, every failure may have run but a 409 `action_unresolved` from an API with
   *  `wireVersion`. A 409 `action_unresolved` that settles the write as not run settles
   *  {@link ActionWaiting}, listed or not. */
  readonly noEffect?: readonly string[];
  /** @deprecated Changes no `/actions` verdict; its removal is decided at reactive's next breaking
   *  release. A list that is not strings still fails the dispatch. */
  readonly preLookup?: readonly string[];
}

interface RequestFields {
  readonly path: string;
  /** One named `Idempotency-Key`, `Wire-Version`, `Wire-Passive` or `Account-Expect`, which the
   *  library sets, fails the dispatch with the code `invalid` before `prepareHeaders` runs. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent as `Account-Expect`, as the fetch `RequestOptions.expect`. */
  readonly expect?: string;
}

/** Subscriber callback for the registry. Fires once per state
 *  transition (pending -> success/error/cancelled). */
export type RegistryListener = (instance: ActionInstance) => void;
