// actions holds its own fetch instance (the fetch module is
// instances-only), fully isolated from any instance a consuming app builds,
// and maps fetch's ApiResult envelope onto ActionError.

import { KEY_ENDED_CODES } from "../fetch/action.js";
import { isStrings } from "../fetch/client.js";
import { createFetch } from "../fetch/instance.js";
import { KEY } from "../fetch/key.js";
import type { FetchInstance } from "../fetch/instance.js";
import { jsonPayload, ownField, sfString } from "../fetch/request.js";
import { API_TIMEOUT_MS } from "../fetch/timeout.js";
import type { ApiErr, FetchConfig, RedirectMode, RequestOptions } from "../fetch/types.js";

import { createAction, IDEMPOTENCY_HEADER } from "./define.js";
import { copyBody } from "./define-helpers.js";
import { ActionError, toActionError } from "./error.js";
import type { Action, ActionDefinition, ActionErrorLike, RequestSpec } from "./types.js";
import { failedAttempt, NO_LISTS, writeOutcome } from "./write-outcome.js";
import type { Lists, Sends, WriteOutcome } from "./write-outcome.js";

const JSON_CT = "application/json";

/** Configuration for the global API fetch layer (mirrors RTK's
 *  fetchBaseQuery). Set via `configureApi()`. */
export interface ApiConfig {
  /** Base URL prepended to every RequestSpec.path (e.g. "https://api.example.com/v1").
   *  `RequestSpec.path` is treated as a RELATIVE path: when this is set, an absolute or
   *  protocol-relative path cannot override the origin (it is kept as a path segment).
   *  When this is UNSET, `RequestSpec.path` is passed to fetch() verbatim, so the caller
   *  owns the full URL and must never pass untrusted input as the whole path. */
  readonly baseUrl?: string;
  /** Inject headers on every request. Receives current headers + the request spec.
   *  Mutate and/or return the headers object. May be async (e.g. to read a token store). */
  readonly prepareHeaders?: (
    headers: Headers,
    context: { spec: RequestSpec },
  ) => Headers | undefined | Promise<Headers | undefined>;
  /** RequestInit.credentials mode applied to every request (e.g. "include" for cookies). */
  readonly credentials?: RequestCredentials;
  /** The redirect mode of every request, as `FetchConfig.redirect`. */
  readonly redirect?: RedirectMode;
  /** Custom fetch implementation. Useful for SSR (isomorphic-fetch) or testing. */
  readonly fetchFn?: typeof fetch;
  /** The API's `WIRE_VERSION`, as `FetchConfig.wireVersion`. */
  readonly wireVersion?: string;
  /** As `FetchConfig.onWireChanged`. */
  readonly onWireChanged?: (wireVersion: string) => void;
  /** As `FetchConfig.onAuthLost`. */
  readonly onAuthLost?: (code: string) => void;
  /** As `FetchConfig.authLostCodes`. */
  readonly authLostCodes?: readonly string[];
}

// A fetch instance's config is frozen at construction, so configureApi's
// replace-not-merge semantics rebuild the instance rather than mutate it.
// prepareHeaders stays here rather than on the instance: it is spec-aware
// (`(headers, { spec })`), a shape fetch's `(headers)`-only hook can't express.
// The two are one object so a dispatch can take them as a pair. `config` is
// the caller's object, kept only as the hook's receiver.
interface ApiLayer {
  readonly fetch: FetchInstance;
  readonly config: ApiConfig;
  readonly prepareHeaders: ApiConfig["prepareHeaders"];
  /** `wireVersion` is set: the API is httpwire's. */
  readonly httpwire: boolean;
}

/** The settings configureApi hands its fetch instance as they are. */
const FETCH_SETTINGS = [
  "baseUrl",
  "credentials",
  "redirect",
  "fetchFn",
  "wireVersion",
  "onWireChanged",
  "onAuthLost",
  "authLostCodes",
] as const satisfies readonly (keyof ApiConfig & keyof FetchConfig)[];

const NO_LAYER: ApiLayer = {
  fetch: createFetch(),
  config: {},
  prepareHeaders: undefined,
  httpwire: false,
};

let apiLayer = NO_LAYER;

/** Configure the global HTTP layer used by all `apiAction` instances. Call
 *  once at app boot; a later call replaces the whole previous config for
 *  dispatches made after it. A dispatch keeps the config in force when
 *  `dispatch()` was called, across its queue, callbacks and retries. Every
 *  setting counts only as one of `config`'s own enumerable properties, read
 *  once at this call; `prepareHeaders` is called as a method of `config`.
 *  Throws `createFetch`'s `TypeError` on a malformed setting. */
export function configureApi(config: ApiConfig): void {
  const own = Object.assign(Object.create(null) as ApiConfig, config);
  const fetchConfig = Object.create(null) as Record<string, unknown>;
  for (const name of FETCH_SETTINGS) {
    if (own[name] !== undefined) {
      fetchConfig[name] = own[name];
    }
  }
  // Fetch instances are immutable; replace-not-merge needs a fresh one.
  apiLayer = {
    fetch: createFetch(fetchConfig),
    config,
    prepareHeaders: own.prepareHeaders,
    httpwire: own.wireVersion !== undefined,
  };
}

/** Reset API config. @internal Test-only. */
export function _resetApiConfigForTest(): void {
  apiLayer = NO_LAYER;
}

/** Context passed to the {@link ApiActionDefinition.decode} hook. */
export interface ApiDecodeContext {
  /** HTTP status of the 2xx response being decoded. */
  readonly status: number;
  /** The request descriptor this response answers. */
  readonly spec: RequestSpec;
}

/** A failed request as seen by {@link ApiActionDefinition.decodeError}: the
 *  real HTTP response's status, the message the fetch layer lifted, the
 *  server-supplied code (when present), the parsed JSON body (when one
 *  parsed), and the response headers. Transport-level failures (network /
 *  timeout / cancellation / invalid / redirect — status 0) never reach the hook. */
export interface ApiErrorInfo {
  readonly status: number;
  readonly message: string;
  /** The server's code, or `"unexpected"` with no `body` for an answer not
   *  from `ApiConfig.wireVersion`'s API. */
  readonly code?: string;
  /** Parsed JSON body of the failed response. Server-controlled input —
   *  validate the shape before reading fields. */
  readonly body?: unknown;
  readonly headers?: Headers;
}

/** Return shape of {@link ApiActionDefinition.decodeError}: resolve the
 *  dispatch as a success carrying `value`, or replace the default error. */
export type ApiErrorDecision<TResult> =
  | { readonly kind: "success"; readonly value: TResult }
  | { readonly kind: "error"; readonly error: ActionErrorLike };

/** Caller-facing shape of an apiAction definition. Replaces `run` with
 *  a `request` function that returns an HTTP {@link RequestSpec}. */
export interface ApiActionDefinition<TArgs, TResult, TOp = unknown> extends Omit<
  ActionDefinition<TArgs, TResult, TOp>,
  "run"
> {
  /** Builds each dispatch's request; called with the definition as `this`. */
  request: (args: TArgs) => RequestSpec;

  /** Decode / validate a 2xx response body. Receives the raw decoded body
   *  (`undefined` for a 204 / empty-body response) and returns the action
   *  result; throw (an {@link ActionError}) to route the dispatch to the
   *  error branch instead — the seam for 200-with-error envelopes. On a write
   *  the throw fails `mayHaveRun`, with no rollback, as the server answered
   *  success. Absent: the body is returned as `TResult` unchanged. */
  decode?: (data: unknown, ctx: ApiDecodeContext) => TResult;

  /** Reinterpret a failed request that produced a real HTTP response. Return
   *  `{ kind: "success", value }` to resolve the dispatch as success (e.g. a
   *  409 whose body is a meaningful payload), `{ kind: "error", error }` to
   *  replace the default error's words, or `undefined` to keep the default
   *  {@link ActionError} mapping. Runs after a write's failure is classified:
   *  the replacement, or a throw, keeps its `mayHaveRun`, `final` and
   *  `manualRetry`. Transport failures (status 0) and a code that ends the
   *  key never reach this hook. */
  decodeError?: (
    info: ApiErrorInfo,
    ctx: { readonly spec: RequestSpec },
  ) => ApiErrorDecision<TResult> | undefined;
}

/**
 * Build an Action that sends `def.request`'s {@link RequestSpec} through the
 * layer {@link configureApi} set (an isolated `@cplieger/reactive/fetch`
 * instance). Every hook is called as a method of `def`. A keyed dispatch
 * builds its request once, and every retry and the notification's Retry
 * resend those same bytes and headers. A write's failure is classified by
 * `writeOutcome` before `decodeError` runs, and no hook can unmark it.
 */
export function apiAction<TArgs, TResult = unknown, TOp = unknown>(
  def: ApiActionDefinition<TArgs, TResult, TOp>,
): Action<TArgs, TResult> {
  return createAction<TArgs, TResult, TOp>(def, () => {
    // Taken when dispatch() is called, before any callback or scope queue, so
    // a configureApi call after it cannot change how this dispatch is sent.
    const layer = apiLayer;
    const sends: Sends = { uncertain: false };
    let keyed: Promise<Call<TResult>> | undefined;
    let write = false;
    let windowMs: number | undefined;
    return async (args, signal, ctx) => {
      const key = ctx?.idempotencyKey;
      const build = async (): Promise<Call<TResult>> => {
        const spec = def.request(args);
        const { method } = spec;
        write = method !== "GET" && method !== "HEAD";
        const call = await prepareCall<TResult>(layer, spec, method, key);
        ({ windowMs } = call);
        return call;
      };
      let failed: Failed;
      try {
        const call = await (key === undefined
          ? build()
          : (keyed ??= build().catch((e: unknown) => {
              // Nothing was sent, so the next attempt builds the request again.
              keyed = undefined;
              throw e;
            })));
        sends.firstAt ??= Date.now();
        const sent = await sendCall(layer, def, call, sends, signal);
        if (sent.ok) {
          return sent.value;
        }
        failed = sent;
      } catch (e) {
        // A throw from request, prepareHeaders or prepareCall's checks: nothing was sent.
        failed = { error: toActionError(e), outcome: sends.uncertain ? "mayHaveRun" : "notRun" };
      }
      throw failedAttempt(sends, failed.error, failed.outcome, {
        keyed: key !== undefined,
        windowMs,
        manualRetry: layer.httpwire && write,
      });
    };
  });
}

/** A request built once: what `requestRaw` sends, less the signal. */
interface Call<T> {
  readonly spec: RequestSpec;
  readonly method: RequestSpec["method"];
  readonly path: string;
  readonly opts: RequestOptions<T>;
  /** The spec's `replay.windowMs`. */
  readonly windowMs: number | undefined;
  readonly lists: Lists;
}

/** A failed attempt: the error's words and what the attempt proves about the write. */
interface Failed {
  readonly error: ActionErrorLike;
  readonly outcome: WriteOutcome;
}

/** `ActionError("…", { code: "invalid", final: true })`: the same request is refused again. */
function invalid(message: string, cause?: unknown): ActionError {
  return new ActionError(message, {
    code: "invalid",
    final: true,
    ...(cause !== undefined && { cause }),
  });
}

/** A present `noEffect` or `preLookup` as a set, an absent one empty. */
function listOf(v: unknown): ReadonlySet<string> {
  if (v === undefined) {
    return new Set();
  }
  if (!isStrings(v)) {
    throw invalid("noEffect and preLookup must be string arrays");
  }
  return new Set(v);
}

async function prepareCall<T>(
  layer: ApiLayer,
  spec: RequestSpec,
  method: RequestSpec["method"],
  idempotencyKey: string | undefined,
): Promise<Call<T>> {
  // The spec is read once, before prepareHeaders can let a caller change it.
  const { path } = spec;
  const sent =
    method !== "GET" && method !== "HEAD"
      ? (spec as Exclude<RequestSpec, { method: "GET" | "HEAD" }>)
      : undefined;
  const body = sent?.body;
  const rawBody = sent?.rawBody;
  const windowMs: unknown = sent?.replay?.windowMs;
  const noEffect: unknown = sent?.noEffect;
  const preLookup: unknown = sent?.preLookup;
  if (windowMs !== undefined && !(Number.isSafeInteger(windowMs) && (windowMs as number) > 0)) {
    throw invalid("replay.windowMs must be a positive integer");
  }
  const lists =
    noEffect === undefined && preLookup === undefined
      ? NO_LISTS
      : { noEffect: listOf(noEffect), preLookup: listOf(preLookup) };
  if (body != null && rawBody !== undefined) {
    throw invalid("body and rawBody are mutually exclusive");
  }
  // fetch sends a stream once, and a browser refuses a streamed upload without `duplex: "half"`.
  if (rawBody instanceof ReadableStream) {
    throw invalid("rawBody cannot be a ReadableStream");
  }
  // Encoded here and sent as a raw body, so the fetch layer adds no
  // Content-Type after prepareHeaders and the hook's headers are final.
  const encoded = body == null ? undefined : encodeJson(body);
  const specHeaders = ownField(spec, "headers");
  const expected = ownField(spec, "expect");
  // Content-Type is set before prepareHeaders so the hook can see/override it.
  const headers = new Headers();
  if (encoded !== undefined) {
    headers.set("Content-Type", JSON_CT);
  }
  if (idempotencyKey !== undefined && !KEY.test(idempotencyKey)) {
    throw invalid("idempotency key is not 22 to 255 base64url characters");
  }
  if (specHeaders !== undefined) {
    for (const [k, v] of Object.entries(specHeaders)) {
      headers.set(k, v);
    }
  }
  // A returned Headers wins (RTK convention), copied so a hook that hands every call one
  // object cannot change this call's headers or key later.
  const prepare = layer.prepareHeaders;
  const prepared =
    prepare === undefined
      ? undefined
      : await Reflect.apply(prepare, layer.config, [headers, { spec }]);
  const effectiveHeaders = new Headers(prepared ?? headers);

  // Stamped after every hook, so neither the spec nor the hook can change or drop the key.
  if (idempotencyKey !== undefined) {
    effectiveHeaders.set(IDEMPOTENCY_HEADER, sfString(idempotencyKey) ?? "");
  }
  const opts = Object.create(null) as RequestOptions<T>;
  opts.timeoutMs = API_TIMEOUT_MS;
  opts.headers = effectiveHeaders;
  // An httpwire write never follows a redirect: a proxy's 307 would carry the body elsewhere,
  // and a 303 to a read would answer as if the write ran.
  if (layer.httpwire && sent !== undefined) {
    opts.redirect = "error";
  }
  if (expected !== undefined) {
    opts.expect = expected;
  }
  if (rawBody !== undefined) {
    // Copied once, so every send of the call carries the bytes of the dispatch.
    opts.rawBody = copyBody(rawBody);
  } else if (encoded !== undefined) {
    opts.rawBody = jsonPayload(encoded, effectiveHeaders);
  }
  return {
    spec,
    method,
    path,
    opts,
    windowMs: windowMs as number | undefined,
    lists,
  };
}

/** Send `call` once; a hook's throw is returned as a failure with the attempt's outcome. */
async function sendCall<T>(
  layer: ApiLayer,
  hooks: Pick<ApiActionDefinition<never, T>, "decode" | "decodeError">,
  call: Call<T>,
  sends: Sends,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly value: T } | ({ readonly ok: false } & Failed)> {
  const { spec, method, path } = call;
  const write = method !== "GET" && method !== "HEAD";
  const result = await layer.fetch.requestRaw<T>(
    method,
    path,
    Object.assign(Object.create(null) as RequestOptions<T>, call.opts, { signal }),
  );
  if (result.ok) {
    if (hooks.decode !== undefined) {
      try {
        return { ok: true, value: hooks.decode(result.data, { status: result.status, spec }) };
      } catch (e) {
        // A write's server answered success, so its effect is unknown.
        return { ok: false, error: toActionError(e), outcome: write ? "mayHaveRun" : "notRun" };
      }
    }
    // fetch collapses a 204 and an empty-body 2xx to data === undefined.
    if (
      result.data === undefined &&
      result.status !== 204 &&
      method !== "DELETE" &&
      method !== "HEAD"
    ) {
      console.warn(
        `[actions] ${method} ${path} returned empty body — callers expecting data will receive undefined`,
      );
    }
    return { ok: true, value: result.data };
  }
  const outcome = write
    ? writeOutcome(result, call.lists, layer.httpwire, !sends.uncertain)
    : "notRun";
  const base = actionErrorFromApiErr(result);
  const { code } = result;
  if (write && result.status > 0 && code !== undefined && KEY_ENDED_CODES.has(code)) {
    return { ok: false, error: { ...toActionError(base), final: true }, outcome };
  }
  // Transport failures (status 0) never reach decodeError, so retryNetwork
  // classification and cancellation semantics can't be rewritten by the hook.
  if (hooks.decodeError === undefined || result.status === 0) {
    return { ok: false, error: base, outcome };
  }
  try {
    const decision = hooks.decodeError(
      {
        status: result.status,
        message: result.error,
        ...(result.code !== undefined && { code: result.code }),
        ...(result.body !== undefined && { body: result.body }),
        ...(result.headers !== undefined && { headers: result.headers }),
      },
      { spec },
    );
    if (decision === undefined) {
      return { ok: false, error: base, outcome };
    }
    // A success settles even a write that may have run: the seam for a 409 whose body is the
    // payload, and nothing is resent.
    if (decision.kind === "success") {
      return { ok: true, value: decision.value };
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
    return { ok: false, error, outcome };
  } catch (e) {
    return { ok: false, error: toActionError(e), outcome };
  }
}

/**
 * Map a fetch {@link ApiErr} envelope onto an {@link ActionError}. A `status`
 * of 0 marks a transport failure (`code: network | timeout | cancelled |
 * invalid | redirect`); any other status is a real HTTP response.
 */
function actionErrorFromApiErr(err: ApiErr): ActionError {
  const { status, error, code } = err;
  if (status === 0) {
    if (code === "cancelled") {
      return new ActionError("Request cancelled", { code: "cancelled" });
    }
    if (code === "timeout") {
      return new ActionError("Request timed out", { status: 0, code: "timeout" });
    }
    if (code === "invalid") {
      // No HTTP status: retryNetwork treats a status-less error as non-retryable.
      return invalid(error);
    }
    if (code === "redirect") {
      return new ActionError(error, { status: 0, code: "redirect" });
    }
    return new ActionError(error, { status: 0, code: "network" });
  }
  const opts: { status: number; code?: string } = { status };
  if (code !== undefined) {
    opts.code = code;
  }
  return new ActionError(error, opts);
}

/** `body` as JSON, or an `invalid` ActionError when it has no JSON form. */
function encodeJson(body: unknown): string {
  try {
    const encoded = JSON.stringify(body) as string | undefined;
    if (encoded !== undefined) {
      return encoded;
    }
  } catch (e) {
    throw invalid("request body is not JSON-encodable", e);
  }
  throw invalid("request body is not JSON-encodable");
}
