import { callerField } from "../field.js";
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

/**
 * Create an isolated fetch instance. `config`'s own enumerable settings are
 * copied onto a frozen prototype-free object, so a changed backend is a new
 * instance; read a token inside `prepareHeaders`. `maxResponseBytes` and
 * `redirect` are read once, inherited or not, unless `Object.prototype`
 * supplies them; a `NaN` or negative cap, or a `redirect` other than
 * `"follow"` or `"error"`, throws a `TypeError`.
 */
export function createFetch(config: FetchConfig = {}): FetchInstance {
  // Each validated setting is read once and stored as read: a getter can
  // answer differently on a second read.
  const max = callerField(config, "maxResponseBytes");
  const redirect = callerField(config, "redirect");
  if (max !== undefined && !(max >= 0)) {
    throw new TypeError(
      `createFetch: maxResponseBytes must be a byte count of 0 or more (or Infinity for no cap), not ${String(max)}`,
    );
  }
  const mode: unknown = redirect;
  if (mode !== undefined && !isRedirectMode(mode)) {
    throw new TypeError(`createFetch: ${redirectModeError(mode)}`);
  }
  const cfg = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== "maxResponseBytes" && key !== "redirect") {
      cfg[key] = (config as Record<string, unknown>)[key];
    }
  }
  if (max !== undefined) {
    cfg["maxResponseBytes"] = max;
  }
  if (redirect !== undefined) {
    cfg["redirect"] = redirect;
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
