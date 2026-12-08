// actions holds its own fetch instance (the fetch module is
// instances-only), fully isolated from any instance a consuming app builds,
// and maps fetch's ApiResult envelope onto ActionError.

import { KEY_ENDED_CODES } from "../fetch/action.js";
import { createFetch } from "../fetch/instance.js";
import { KEY } from "../fetch/key.js";
import type { FetchInstance } from "../fetch/instance.js";
import { jsonPayload, ownField, sfString } from "../fetch/request.js";
import { API_TIMEOUT_MS } from "../fetch/timeout.js";
import type { ApiErr, FetchConfig, RedirectMode, RequestOptions } from "../fetch/types.js";

import { createAction, IDEMPOTENCY_HEADER } from "./define.js";
import { ActionError, toActionError } from "./error.js";
import type { Action, ActionDefinition, ActionErrorLike, RequestSpec } from "./types.js";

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
 * Build an Action that sends `def.request`'s {@link RequestSpec} through the
 * layer {@link configureApi} set (an isolated `@cplieger/reactive/fetch`
 * instance). Every hook is called as a method of `def`. A keyed dispatch
 * builds its request once, and every retry and the notification's Retry
 * resend those same bytes and headers.
 */
export function apiAction<TArgs, TResult = unknown, TOp = unknown>(
  def: ApiActionDefinition<TArgs, TResult, TOp>,
): Action<TArgs, TResult> {
  return createAction<TArgs, TResult, TOp>(def, () => {
    // Taken when dispatch() is called, before any callback or scope queue, so
    // a configureApi call after it cannot change how this dispatch is sent.
    const layer = apiLayer;
    let keyed: Promise<Call<TResult>> | undefined;
    return async (args, signal, ctx) => {
      const key = ctx?.idempotencyKey;
      const call = await (key === undefined
        ? prepareCall<TResult>(layer, def.request(args), undefined)
        : (keyed ??= prepareCall<TResult>(layer, def.request(args), key).catch((e: unknown) => {
            // Nothing was sent, so the next attempt builds the request again.
            keyed = undefined;
            throw e;
          })));
      const { sends, windowMs } = call;
      // Past the row's window no replay is certain: a server that has dropped the key would run
      // the write again.
      if (
        sends.uncertain &&
        windowMs !== undefined &&
        Date.now() - (sends.firstAt ?? 0) >= windowMs
      ) {
        throw new ActionError(MAY_HAVE_RUN, { mayHaveRun: true, final: true });
      }
      sends.firstAt ??= Date.now();
      try {
        return await sendCall(layer, def, call, signal);
      } catch (e) {
        const err = toActionError(e);
        sends.uncertain ||= err.mayHaveRun === true;
        // With no window, a copy that may have run is never resent under its key, so the error is final.
        const final =
          err.final === true || (call.keyed && sends.uncertain && windowMs === undefined);
        // An httpwire write is resent only by the person, from the notification's Retry.
        const manualRetry = layer.httpwire && call.method !== "GET" && call.method !== "HEAD";
        if (!manualRetry && final === (err.final === true)) {
          throw e;
        }
        throw new ActionError(err.message, {
          ...(err.status !== undefined && { status: err.status }),
          ...(err.code !== undefined && { code: err.code }),
          ...(err.cause !== undefined && { cause: err.cause }),
          ...(err.mayHaveRun === true && { mayHaveRun: true }),
          ...(final && { final: true }),
          ...(manualRetry && { manualRetry: true }),
        });
      }
    };
  });
}

/** A request built once: what `requestRaw` sends, less the signal. */
interface Call<T> {
  readonly spec: RequestSpec;
  readonly method: RequestSpec["method"];
  readonly path: string;
  readonly opts: RequestOptions<T>;
  readonly keyed: boolean;
  /** The spec's `replay.windowMs`. */
  readonly windowMs: number | undefined;
  /** When the first copy was sent, and whether a copy may have run. */
  readonly sends: { firstAt?: number; uncertain: boolean };
}

async function prepareCall<T>(
  layer: ApiLayer,
  spec: RequestSpec,
  idempotencyKey: string | undefined,
): Promise<Call<T>> {
  // The spec is read once, before prepareHeaders can let a caller change it.
  const { method, path } = spec;
  const sent = method !== "GET" && method !== "HEAD" ? spec : undefined;
  const body = sent?.body;
  const rawBody = sent?.rawBody;
  const windowMs: unknown = sent?.replay?.windowMs;
  if (windowMs !== undefined && !(Number.isSafeInteger(windowMs) && (windowMs as number) > 0)) {
    throw new ActionError("replay.windowMs must be a positive integer", { code: "invalid" });
  }
  if (body != null && rawBody !== undefined) {
    throw new ActionError("body and rawBody are mutually exclusive", { code: "invalid" });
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
    throw new ActionError("idempotency key is not 22 to 255 base64url characters", {
      code: "invalid",
    });
  }
  if (specHeaders !== undefined) {
    for (const [k, v] of Object.entries(specHeaders)) {
      headers.set(k, v);
    }
  }
  // A returned Headers wins (RTK convention); a throw here propagates before
  // fetch is ever called.
  let effectiveHeaders = headers;
  const prepare = layer.prepareHeaders;
  if (prepare !== undefined) {
    const prepared = await Reflect.apply(prepare, layer.config, [headers, { spec }]);
    if (prepared !== undefined) {
      effectiveHeaders = prepared;
    }
  }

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
    opts.rawBody = rawBody;
  } else if (encoded !== undefined) {
    opts.rawBody = jsonPayload(encoded, effectiveHeaders);
  }
  return {
    spec,
    method,
    path,
    opts,
    keyed: idempotencyKey !== undefined,
    windowMs: windowMs as number | undefined,
    sends: { uncertain: false },
  };
}

async function sendCall<T>(
  layer: ApiLayer,
  hooks: Pick<ApiActionDefinition<never, T>, "decode" | "decodeError">,
  call: Call<T>,
  signal: AbortSignal,
): Promise<T> {
  const { spec, method, path } = call;
  const result = await layer.fetch.requestRaw<T>(
    method,
    path,
    Object.assign(Object.create(null) as RequestOptions<T>, call.opts, { signal }),
  );
  if (result.ok) {
    if (hooks.decode !== undefined) {
      // A decode throw routes the dispatch to the error branch — the seam
      // for 200-with-error envelopes.
      return hooks.decode(result.data, { status: result.status, spec });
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
    return result.data;
  }
  const write = method !== "GET" && method !== "HEAD";
  // Decided before decodeError, so the hook can turn neither into a retry nor into a success.
  const { code } = result;
  if (write && result.status > 0 && code !== undefined && KEY_ENDED_CODES.has(code)) {
    // account_mismatch is answered before the key lookup: it says nothing ran, unless a copy may have.
    const mayHaveRun = code !== "account_mismatch" || call.sends.uncertain;
    throw new ActionError(mayHaveRun ? MAY_HAVE_RUN : result.error, {
      status: result.status,
      code,
      final: true,
      ...(mayHaveRun && { mayHaveRun }),
    });
  }
  // Transport failures (status 0) never reach decodeError, so retryNetwork
  // classification and cancellation semantics can't be rewritten by the hook.
  if (hooks.decodeError !== undefined && result.status > 0) {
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
  throw actionErrorFromApiErr(result, write);
}

/** Appended to a failure that leaves a write's effect unknown. */
const MAY_HAVE_RUN = "it may already be saved; check before sending it again";

/** httpwire's codes for a handler that may have committed, keyed or not. */
const MAY_HAVE_RUN_CODES = new Set(["outcome_unknown", "internal_error", "timeout"]);

/** Whether `err` leaves a write's effect unknown: sent with no answer read, a refused redirect, an
 *  answer that is not this API's or does not parse, or one of {@link MAY_HAVE_RUN_CODES}. */
function leavesUnknown(err: ApiErr): boolean {
  const { status, code } = err;
  return (
    err.sent === true ||
    (status === 0 && code === "redirect") ||
    (code === "unexpected" && err.body === undefined) ||
    (code === "decode" && status >= 200 && status < 300) ||
    (code !== undefined && status > 0 && MAY_HAVE_RUN_CODES.has(code))
  );
}

/**
 * Map a fetch {@link ApiErr} envelope onto an {@link ActionError}. A `status`
 * of 0 marks a transport failure (`code: network | timeout | cancelled |
 * invalid | redirect`); any other status is a real HTTP response. On a write,
 * a failure {@link leavesUnknown} is `mayHaveRun`.
 */
function actionErrorFromApiErr(err: ApiErr, write: boolean): ActionError {
  const { status, error, code } = err;
  if (write && leavesUnknown(err)) {
    const opts = { status, mayHaveRun: true, ...(code !== undefined && { code }) };
    return new ActionError(`${error}: ${MAY_HAVE_RUN}`, opts);
  }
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

/** `body` as JSON, or an `invalid` ActionError when it has no JSON form. */
function encodeJson(body: unknown): string {
  try {
    const encoded = JSON.stringify(body) as string | undefined;
    if (encoded !== undefined) {
      return encoded;
    }
  } catch (e) {
    throw new ActionError("request body is not JSON-encodable", { code: "invalid", cause: e });
  }
  throw new ActionError("request body is not JSON-encodable", { code: "invalid" });
}
