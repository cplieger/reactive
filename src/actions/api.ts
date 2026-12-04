// actions holds its own fetch instance (the fetch module is
// instances-only), fully isolated from any instance a consuming app builds,
// and maps fetch's ApiResult envelope onto ActionError.

import { callerField } from "../field.js";
import { createFetch } from "../fetch/instance.js";
import type { FetchInstance } from "../fetch/instance.js";
import { API_TIMEOUT_MS } from "../fetch/timeout.js";
import type { ApiErr, FetchConfig, RedirectMode, RequestOptions } from "../fetch/types.js";

import { createAction, IDEMPOTENCY_HEADER } from "./define.js";
import { ActionError } from "./error.js";
import type {
  Action,
  ActionContext,
  ActionDefinition,
  ActionErrorLike,
  RequestSpec,
} from "./types.js";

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
}

// A fetch instance's config is frozen at construction, so configureApi's
// replace-not-merge semantics rebuild the instance rather than mutate it.
// prepareHeaders stays here rather than on the instance: it is spec-aware
// (`(headers, { spec })`), a shape fetch's `(headers)`-only hook can't express.
// The two are one object so a dispatch can take them as a pair.
interface ApiLayer {
  readonly fetch: FetchInstance;
  readonly prepareHeaders: ApiConfig["prepareHeaders"];
}

let apiLayer: ApiLayer = { fetch: createFetch(), prepareHeaders: undefined };

// The layer apiLayer held when each dispatch() was called, keyed by the
// dispatch's context, which createAction passes unchanged to every attempt.
let dispatchLayers = new WeakMap<ActionContext, ApiLayer>();

// Every dispatch is bound before run; a miss is a context that
// _resetApiConfigForTest dropped, and the undefined arm narrows run's ctx.
function layerFor(ctx: ActionContext | undefined): ApiLayer {
  return (ctx === undefined ? undefined : dispatchLayers.get(ctx)) ?? apiLayer;
}

/** Configure the global HTTP layer used by all `apiAction` instances. Call
 *  once at app boot; a later call replaces the whole previous config for
 *  dispatches made after it. A dispatch keeps the config in force when
 *  `dispatch()` was called, across its queue, callbacks and retries. Throws
 *  a `TypeError` on a `redirect` other than `"follow"` or `"error"`, keeping
 *  the previous config. */
export function configureApi(config: ApiConfig): void {
  // Each setting is read once: a getter can answer differently on a second read.
  const baseUrl = callerField(config, "baseUrl");
  const credentials = callerField(config, "credentials");
  const redirect = callerField(config, "redirect");
  const fetchFn = callerField(config, "fetchFn");
  const prepareHeaders = callerField(config, "prepareHeaders");
  const fetchConfig = Object.create(null) as FetchConfig;
  if (baseUrl !== undefined) {
    fetchConfig.baseUrl = baseUrl;
  }
  if (credentials !== undefined) {
    fetchConfig.credentials = credentials;
  }
  if (redirect !== undefined) {
    fetchConfig.redirect = redirect;
  }
  if (fetchFn !== undefined) {
    fetchConfig.fetchFn = fetchFn;
  }
  // Fetch instances are immutable; replace-not-merge needs a fresh one.
  apiLayer = { fetch: createFetch(fetchConfig), prepareHeaders };
}

/** Reset API config. @internal Test-only. */
export function _resetApiConfigForTest(): void {
  apiLayer = { fetch: createFetch(), prepareHeaders: undefined };
  dispatchLayers = new WeakMap();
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
  request: (args: TArgs) => RequestSpec;

  /** Decode / validate a 2xx response body. Receives the raw decoded body
   *  (`undefined` for a 204 / empty-body response) and returns the action
   *  result; throw (an {@link ActionError}) to route the dispatch to the
   *  error branch instead (rollback + error notification + registry error) —
   *  the seam for 200-with-error envelopes. Absent: the body is returned as
   *  `TResult` unchanged. */
  decode?: (data: unknown, ctx: ApiDecodeContext) => TResult;

  /** Reinterpret a failed request that produced a real HTTP response. Return
   *  `{ kind: "success", value }` to resolve the dispatch as success (e.g. a
   *  409 whose body is a meaningful payload), `{ kind: "error", error }` to
   *  replace the default error, or `undefined` to keep the default
   *  {@link ActionError} mapping. Transport failures (status 0: network /
   *  timeout / cancelled / invalid / redirect) never reach this hook, so retry
   *  classification and cancellation semantics are preserved. */
  decodeError?: (
    info: ApiErrorInfo,
    ctx: { readonly spec: RequestSpec },
  ) => ApiErrorDecision<TResult> | undefined;
}

/**
 * Build an Action from an HTTP request descriptor.
 * Wraps `defineAction` with a generated `run()` that dispatches the
 * {@link RequestSpec} through the {@link ApiConfig} layer configured with
 * {@link configureApi} (backed by an isolated `@cplieger/reactive/fetch` instance).
 */
export function apiAction<TArgs, TResult = unknown, TOp = unknown>(
  def: ApiActionDefinition<TArgs, TResult, TOp>,
): Action<TArgs, TResult> {
  const { request, decode: _decode, decodeError: _decodeError, ...rest } = def;
  const decode = callerField(def, "decode");
  const decodeError = callerField(def, "decodeError");
  return createAction<TArgs, TResult, TOp>(
    {
      ...rest,
      run: async (args, signal, ctx) => {
        const spec = request(args);
        return executeRequest<TResult>(layerFor(ctx), spec, signal, ctx, decode, decodeError);
      },
    },
    // Taken when dispatch() is called, before any callback or scope queue, so
    // a configureApi call after it cannot change how this dispatch is sent.
    () => {
      const layer = apiLayer;
      return (ctx) => {
        dispatchLayers.set(ctx, layer);
      };
    },
  );
}

async function executeRequest<T>(
  layer: ApiLayer,
  spec: RequestSpec,
  signal: AbortSignal,
  ctx?: ActionContext,
  decode?: (data: unknown, dctx: ApiDecodeContext) => T,
  decodeError?: (
    info: ApiErrorInfo,
    dctx: { readonly spec: RequestSpec },
  ) => ApiErrorDecision<T> | undefined,
): Promise<T> {
  const body = spec.method === "GET" ? undefined : callerField(spec, "body");
  const rawBody = spec.method === "GET" ? undefined : callerField(spec, "rawBody");
  const specHeaders = callerField(spec, "headers");
  // Content-Type is set before prepareHeaders so the hook can see/override it.
  const headers = new Headers();
  if (body !== undefined) {
    headers.set("Content-Type", JSON_CT);
  }
  if (ctx?.idempotencyKey !== undefined) {
    headers.set(IDEMPOTENCY_HEADER, ctx.idempotencyKey);
  }
  if (specHeaders !== undefined) {
    for (const [k, v] of Object.entries(specHeaders)) {
      headers.set(k, v);
    }
  }
  // A returned Headers wins (RTK convention); a throw here propagates before
  // fetch is ever called.
  let effectiveHeaders = headers;
  // Called as a plain function: the hook's `this` is undefined, never the layer.
  const { prepareHeaders } = layer;
  if (prepareHeaders !== undefined) {
    const prepared = await prepareHeaders(headers, { spec });
    if (prepared !== undefined) {
      effectiveHeaders = prepared;
    }
  }

  // No prototype, so Object.prototype cannot supply a redirect mode that
  // overrides the layer's, or any other option this object omits.
  const opts = Object.create(null) as RequestOptions<T>;
  opts.signal = signal;
  opts.timeoutMs = API_TIMEOUT_MS;
  opts.headers = effectiveHeaders;
  if (rawBody !== undefined) {
    // Sent as-is: no JSON encoding, no automatic Content-Type.
    opts.rawBody = rawBody;
  } else if (body !== undefined) {
    opts.body = body;
  }

  const result = await layer.fetch.requestRaw<T>(spec.method, spec.path, opts);
  if (result.ok) {
    if (decode !== undefined) {
      // A decode throw routes the dispatch to the error branch — the seam
      // for 200-with-error envelopes.
      return decode(result.data, { status: result.status, spec });
    }
    // fetch collapses a 204 and an empty-body 2xx to data === undefined.
    if (result.data === undefined && result.status !== 204 && spec.method !== "DELETE") {
      console.warn(
        `[actions] ${spec.method} ${spec.path} returned empty body — callers expecting data will receive undefined`,
      );
    }
    return result.data;
  }
  // Transport failures (status 0) never reach decodeError, so retryNetwork
  // classification and cancellation semantics can't be rewritten by the hook.
  if (decodeError !== undefined && result.status > 0) {
    const decision = decodeError(
      {
        status: result.status,
        message: result.error,
        ...(result.code !== undefined && { code: result.code }),
        ...(result.body !== undefined && { body: result.body }),
        ...(result.headers !== undefined && { headers: result.headers }),
      },
      { spec },
    );
    if (decision !== undefined) {
      if (decision.kind === "success") {
        return decision.value;
      }
      const e = decision.error;
      throw e instanceof ActionError
        ? e
        : new ActionError(e.message, {
            ...(e.status !== undefined && { status: e.status }),
            ...(e.code !== undefined && { code: e.code }),
            ...(e.cause !== undefined && { cause: e.cause }),
          });
    }
  }
  throw actionErrorFromApiErr(result);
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
      return new ActionError(error, { code: "invalid" });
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
