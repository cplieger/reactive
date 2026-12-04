import { boundTo, callerFields } from "../field.js";
import { isRedirectMode, makeRequest, makeRequestRaw, redirectModeError } from "./request.js";
import type { RequestCore, RequestRawCore } from "./request.js";
import { makeVerbs } from "./verbs.js";
import type { FetchVerbs } from "./verbs.js";
import type { FetchConfig, RequestFn, RequestRawFn } from "./types.js";

/** An isolated fetch instance: its own immutable config, request core, and 12
 *  verb helpers. Returned by {@link createFetch}. */
export interface FetchInstance extends FetchVerbs {
  /** The non-throwing request core bound to this instance. */
  requestRaw: RequestRawFn;
  /** The null-collapsing request bound to this instance. */
  request: RequestFn;
}

const CONFIG_LIST = [
  "baseUrl",
  "credentials",
  "redirect",
  "fetchFn",
  "prepareHeaders",
  "maxResponseBytes",
  "onError",
] as const satisfies readonly (keyof FetchConfig)[];

// Every FetchConfig key; its type is never, failing tsc, if one is missing.
const CONFIG_KEYS: [Exclude<keyof FetchConfig, (typeof CONFIG_LIST)[number]>] extends [never]
  ? typeof CONFIG_LIST
  : never = CONFIG_LIST;

/** Create an isolated fetch instance. Each `FetchConfig` setting, own or
 *  class-supplied, is read once here onto a frozen prototype-free object, so a
 *  changed backend is a new instance; read a token inside `prepareHeaders`.
 *  `Object.prototype` supplies none; `prepareHeaders` and `onError` run with
 *  `config` as `this`. A non-object `config`, a `NaN` or negative
 *  `maxResponseBytes`, or a `redirect` other than `"follow"` or `"error"`
 *  throws a `TypeError`. */
export function createFetch(config: FetchConfig = {}): FetchInstance {
  const given: unknown = config;
  if (typeof given !== "object" || given === null) {
    throw new TypeError(`createFetch: config must be an object, not ${String(given)}`);
  }
  const cfg = callerFields(config, CONFIG_KEYS);
  const max = cfg.maxResponseBytes;
  if (max !== undefined && !(max >= 0)) {
    throw new TypeError(
      `createFetch: maxResponseBytes must be a byte count of 0 or more (or Infinity for no cap), not ${String(max)}`,
    );
  }
  const mode: unknown = cfg.redirect;
  if (mode !== undefined && !isRedirectMode(mode)) {
    throw new TypeError(`createFetch: ${redirectModeError(mode)}`);
  }
  const prepareHeaders = boundTo(cfg.prepareHeaders, config);
  if (prepareHeaders !== undefined) {
    cfg.prepareHeaders = prepareHeaders;
  }
  const onError = boundTo(cfg.onError, config);
  if (onError !== undefined) {
    cfg.onError = onError;
  }
  Object.freeze(cfg);
  const rawCore = makeRequestRaw(cfg);
  const core = makeRequest(rawCore);
  // The public pair takes no helper fields, so a fourth argument is ignored.
  const requestRaw: RequestRawCore = (method, path, opts) => rawCore(method, path, opts);
  const request: RequestCore = (method, path, opts) => core(method, path, opts);
  return {
    ...makeVerbs(core, rawCore),
    requestRaw,
    request,
  };
}
