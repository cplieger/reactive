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
  readonly mayHaveRun?: boolean;
  readonly final?: boolean;
  readonly manualRetry?: boolean;
  readonly replayUntil?: number;

  constructor(
    message: string,
    opts?: {
      status?: number;
      code?: string;
      cause?: unknown;
      mayHaveRun?: boolean;
      final?: boolean;
      manualRetry?: boolean;
      replayUntil?: number;
    },
  ) {
    super(message);
    this.name = "ActionError";
    if (opts?.status !== undefined) {
      this.status = opts.status;
    }
    if (opts?.code !== undefined) {
      this.code = opts.code;
    }
    if (opts?.cause !== undefined) {
      this.cause = opts.cause;
    }
    if (opts?.mayHaveRun === true) {
      this.mayHaveRun = true;
    }
    if (opts?.final === true) {
      this.final = true;
    }
    if (opts?.manualRetry === true) {
      this.manualRetry = true;
    }
    if (opts?.replayUntil !== undefined) {
      this.replayUntil = opts.replayUntil;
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

/** The safety flags a thrown value sets to `true` itself, which a snapshot of it keeps. */
function flagsOf(e: object): Pick<ActionErrorLike, "mayHaveRun" | "final" | "manualRetry"> {
  const f = e as { mayHaveRun?: unknown; final?: unknown; manualRetry?: unknown };
  return {
    ...(f.mayHaveRun === true && { mayHaveRun: true }),
    ...(f.final === true && { final: true }),
    ...(f.manualRetry === true && { manualRetry: true }),
  };
}

/** Coerce any thrown value into an ActionErrorLike snapshot; a thrown value's own `mayHaveRun`,
 *  `final` and `manualRetry` are kept. */
export function toActionError(e: unknown): ActionErrorLike {
  if (e instanceof ActionError) {
    const r: {
      message: string;
      status?: number;
      code?: string;
      cause?: unknown;
      mayHaveRun?: boolean;
      final?: boolean;
      manualRetry?: boolean;
      replayUntil?: number;
    } = {
      message: e.message,
    };
    if (e.status !== undefined) {
      r.status = e.status;
    }
    if (e.code !== undefined) {
      r.code = e.code;
    }
    if (e.cause !== undefined) {
      r.cause = e.cause;
    }
    if (e.mayHaveRun === true) {
      r.mayHaveRun = true;
    }
    if (e.final === true) {
      r.final = true;
    }
    if (e.manualRetry === true) {
      r.manualRetry = true;
    }
    if (e.replayUntil !== undefined) {
      r.replayUntil = e.replayUntil;
    }
    return r;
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
    return { message: e.message, code, ...(isNetLayer && { status: 0 }), cause: e };
  }
  if (e instanceof AggregateError) {
    const first: unknown = e.errors[0];
    const inner = first instanceof Error ? first.message : e.message;
    return { message: inner || e.message, code: "aggregate", cause: e };
  }
  if (e instanceof Error) {
    const rawStatus = "status" in e ? (e as { status: unknown }).status : undefined;
    const status = typeof rawStatus === "number" ? rawStatus : undefined;
    const rawCode = "code" in e ? (e as { code: unknown }).code : undefined;
    const code = typeof rawCode === "string" ? rawCode : undefined;
    const r: { message: string; status?: number; code?: string; cause: unknown } = {
      message: e.message,
      cause: e,
      ...flagsOf(e),
    };
    if (status !== undefined) {
      r.status = status;
    }
    if (code !== undefined) {
      r.code = code;
    }
    return r;
  }
  if (typeof e === "object" && e !== null && "message" in e) {
    const obj = e as { message: unknown; status?: unknown; code?: unknown };
    const message = typeof obj.message === "string" ? obj.message : String(obj.message);
    const status = typeof obj.status === "number" ? obj.status : undefined;
    const code = typeof obj.code === "string" ? obj.code : undefined;
    const r: { message: string; status?: number; code?: string; cause: unknown } = {
      message,
      cause: e,
      ...flagsOf(e),
    };
    if (status !== undefined) {
      r.status = status;
    }
    if (code !== undefined) {
      r.code = code;
    }
    return r;
  }
  if (e === null) {
    return { message: "Unknown error. The thrown value was null.", code: "unknown" };
  }
  if (e === undefined) {
    return { message: "Unknown error. The thrown value was undefined.", code: "unknown" };
  }
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional coercion of unknown thrown value
  const msg = String(e);
  return {
    message: msg !== "" ? msg : "Unknown error. The thrown value was empty.",
    code: "unknown",
    cause: e,
  };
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
