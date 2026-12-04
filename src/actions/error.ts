import { callerField } from "../field.js";
import type { ActionErrorLike } from "./types.js";

/**
 * Structured error thrown from an action's `run()` to signal a typed failure.
 *
 * @example
 * ```ts
 * throw new ActionError("Server rejected", { status: 409, code: "conflict" });
 * ```
 */
export class ActionError extends Error implements ActionErrorLike {
  readonly status?: number;
  readonly code?: string;
  override readonly cause?: unknown;

  constructor(message: string, opts?: { status?: number; code?: string; cause?: unknown }) {
    super(message);
    this.name = "ActionError";
    const status = callerField(opts, "status");
    if (status !== undefined) {
      this.status = status;
    }
    const code = callerField(opts, "code");
    if (code !== undefined) {
      this.code = code;
    }
    const cause = callerField(opts, "cause");
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/** True when `v` is a non-null object with a string `error` property. */
export function hasErrorString(v: unknown): v is { error: string } {
  if (typeof v !== "object" || v === null || !("error" in v)) {
    return false;
  }
  return typeof v.error === "string";
}

/** An ActionErrorLike with own data fields on no prototype, so a polluted
 *  `Object.prototype` can neither drop a field's write nor supply an absent
 *  one. */
function errorRecord(
  message: string,
  status: number | undefined,
  code: string | undefined,
  cause: unknown,
): ActionErrorLike {
  const r = Object.create(null) as {
    message: string;
    status?: number;
    code?: string;
    cause?: unknown;
  };
  r.message = message;
  if (status !== undefined) {
    r.status = status;
  }
  if (code !== undefined) {
    r.code = code;
  }
  if (cause !== undefined) {
    r.cause = cause;
  }
  return r;
}

/** Coerce any thrown value into an ActionErrorLike snapshot, a record on no
 *  prototype. */
export function toActionError(e: unknown): ActionErrorLike {
  if (e instanceof ActionError) {
    return errorRecord(e.message, e.status, e.code, e.cause);
  }
  if (e instanceof DOMException) {
    const code =
      e.name === "TimeoutError"
        ? "timeout"
        : e.name === "AbortError"
          ? "cancelled"
          : e.name === "NetworkError"
            ? "network"
            : e.name.toLowerCase();
    const isNetLayer = code === "network" || code === "timeout";
    return errorRecord(e.message, isNetLayer ? 0 : undefined, code, e);
  }
  if (e instanceof AggregateError) {
    const first: unknown = e.errors[0];
    const inner = first instanceof Error ? first.message : e.message;
    return errorRecord(inner || e.message, undefined, "aggregate", e);
  }
  if (e instanceof Error) {
    const rawStatus = "status" in e ? (e as { status: unknown }).status : undefined;
    const rawCode = "code" in e ? (e as { code: unknown }).code : undefined;
    return errorRecord(
      e.message,
      typeof rawStatus === "number" ? rawStatus : undefined,
      typeof rawCode === "string" ? rawCode : undefined,
      e,
    );
  }
  if (typeof e === "object" && e !== null && "message" in e) {
    const obj = e as { message: unknown; status?: unknown; code?: unknown };
    const message = typeof obj.message === "string" ? obj.message : String(obj.message);
    return errorRecord(
      message,
      typeof obj.status === "number" ? obj.status : undefined,
      typeof obj.code === "string" ? obj.code : undefined,
      e,
    );
  }
  if (e === null) {
    return errorRecord(
      "Unknown error. The thrown value was null.",
      undefined,
      "unknown",
      undefined,
    );
  }
  if (e === undefined) {
    return errorRecord(
      "Unknown error. The thrown value was undefined.",
      undefined,
      "unknown",
      undefined,
    );
  }
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional coercion of unknown thrown value
  const msg = String(e);
  return errorRecord(
    msg !== "" ? msg : "Unknown error. The thrown value was empty.",
    undefined,
    "unknown",
    e,
  );
}

/** `err` with `code` set, as a record on no prototype like
 *  {@link toActionError}'s. */
export function withCode(err: ActionErrorLike, code: string): ActionErrorLike {
  return errorRecord(err.message, err.status, code, err.cause);
}

/**
 * Classify a caught fetch error into an ActionError with a canonical code:
 * aborted signal -> "cancelled", DOMException Timeout/AbortError -> "timeout",
 * else -> "network".
 */
export function classifyFetchError(e: unknown, signal: AbortSignal): ActionError {
  if (signal.aborted) {
    return new ActionError("Request cancelled", { code: "cancelled", cause: e });
  }
  if (e instanceof DOMException) {
    if (e.name === "TimeoutError" || e.name === "AbortError") {
      return new ActionError("Request timed out", { status: 0, code: "timeout", cause: e });
    }
  }
  if (e instanceof TypeError) {
    return new ActionError(e.message, { status: 0, code: "network", cause: e });
  }
  const msg = e instanceof Error ? e.message : "network error";
  return new ActionError(msg, { status: 0, code: "network", cause: e });
}

/** HTTP statuses that represent transient server-side conditions. */
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);

/**
 * Retry classifier preset: network/timeout failures and transient HTTP statuses.
 * A failure with no HTTP answer (status 0 or absent) retries only on code
 * `network`, `timeout` or, at status 0, no code; a refused redirect does not.
 * A real HTTP status decides alone, since a server body can carry any code.
 */
export function retryNetwork(err: ActionErrorLike): boolean {
  if (err.code === "cancelled") {
    return false;
  }
  if (err.status === undefined || err.status === 0) {
    return (
      err.code === "network" ||
      err.code === "timeout" ||
      (err.status === 0 && err.code === undefined)
    );
  }
  return TRANSIENT_STATUSES.has(err.status);
}
