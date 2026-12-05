import type { ErrorEnvelope } from "@cplieger/httpwire";

/** What a declared success status's body is. A `types` entry carries no parameters. */
export type AnswerShape =
  | { readonly body: "none" }
  | { readonly body: "json" }
  | { readonly body: "bytes"; readonly types: readonly string[] };

/** One request of a generated client: what its row declares and what this call sends. */
export interface EndpointSpec {
  readonly method: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Prefix and row path, each argument percent-encoded, query folded in: a path on the page's origin, never a URL. */
  readonly path: string;
  /** The row's operationId. */
  readonly operation: string;
  /** The operation's method and path pattern, as `POST /api/jobs/{id}`. */
  readonly route: string;
  /** Row headers and If-Match, already formatted; never a header the transport sets. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?:
    | { readonly kind: "json"; readonly value: unknown }
    | { readonly kind: "bytes"; readonly value: Blob; readonly type: string };
  /** Each declared success status, all 2xx, and its body. */
  readonly answers: Readonly<Record<number, AnswerShape>>;
  /** On a request whose answer can set or clear the session. Never with `replay`. */
  readonly setsAccount?: true;
  readonly ifNoneMatch?: undefined;
  /** The row's error union. */
  readonly codes: readonly string[];
  /** The codes of `codes` the server marks as having had no effect. */
  readonly noEffect: readonly string[];
  /** The codes of `noEffect` answered before any key state was read. */
  readonly preLookup: readonly string[];
  /** A Keyed row's replay window; such a call needs `opts.key`. */
  readonly replay?: { readonly windowMs: number };
}

/** A conditional GET: `ifNoneMatch` is sent as If-None-Match, and a 304 answers {@link NotModified}. */
export type ConditionalSpec = Omit<EndpointSpec, "method" | "ifNoneMatch"> & {
  readonly method: "GET";
  readonly ifNoneMatch?: string;
};

/** A 304 to a {@link ConditionalSpec} sent with its validator. */
export interface NotModified {
  readonly ok: true;
  readonly status: 304;
  readonly notModified: true;
  readonly headers: Headers;
}

/**
 * Every outcome of {@link clientRequest}. `S` is the spec's declared 2xx statuses. On a write,
 * `sent: true` without an answer, `unexpected`, `truncated` and `refused` leave the outcome unknown.
 */
export type ClientResult<T, E extends string, S extends number = number> =
  | { readonly ok: true; readonly status: S; readonly data: T; readonly headers: Headers }
  | {
      readonly ok: false;
      readonly failure: "http";
      readonly status: number;
      readonly code: E;
      readonly noEffect: boolean;
      readonly preLookup: boolean;
      readonly envelope: ErrorEnvelope;
      readonly headers: Headers;
      readonly retryAfterMs?: number;
    }
  | {
      readonly ok: false;
      /** An envelope whose code the row does not list: a newer server's refusal. */
      readonly failure: "refused";
      readonly status: number;
      readonly code: string;
      readonly envelope: ErrorEnvelope;
      readonly headers: Headers;
      readonly retryAfterMs?: number;
    }
  | {
      readonly ok: false;
      /** An answer not from this API, or a write's answer under another wire version. */
      readonly failure: "unexpected";
      readonly status: number;
      readonly headers: Headers;
      readonly retryAfterMs?: number;
    }
  | {
      readonly ok: false;
      readonly failure: "decode";
      readonly status: number;
      readonly headers?: Headers;
    }
  | {
      readonly ok: false;
      /** The body read failed after the headers arrived. */
      readonly failure: "truncated";
      readonly status: number;
      readonly headers: Headers;
      readonly retryAfterMs?: number;
    }
  | {
      readonly ok: false;
      readonly failure: "network" | "timeout" | "cancelled";
      readonly status: 0;
      /** Whether `fetch` was called. */
      readonly sent: boolean;
    }
  | { readonly ok: false; readonly failure: "invalid"; readonly status: 0 };

/** One call's options. */
export interface ClientOpts {
  readonly signal?: AbortSignal;
  /** The transport's own timeout for this call. */
  readonly timeoutMs?: number;
  /** A Keyed call's idempotency key, required exactly when the spec has `replay`. */
  readonly key?: string;
  /** The account hint this page last received, `""` signed out, sent as `Account-Expect`. */
  readonly expect?: string;
}

/** The realm's one transport configuration. */
export interface ClientConfig {
  /** The client's `WIRE_VERSION`: 16 lowercase hex digits. */
  readonly wireVersion: string;
  /** Called once per new well-formed `Wire-Version` an answer carries. */
  readonly onWireChanged?: (wireVersion: string) => void;
  /** Called with a refusal's code when `authLostCodes` lists it. */
  readonly onAuthLost?: (code: string) => void;
  /** The codes that mean the session is gone (access's `AUTH_LOST_CODES`). */
  readonly authLostCodes?: readonly string[];
  /** Returns the `Response` it got, or its `clone()`: a built object loses an opaque redirect's type. */
  readonly fetchFn?: typeof fetch;
}

interface Realm {
  readonly wireVersion: string;
  readonly onWireChanged: ((wireVersion: string) => void) | undefined;
  readonly onAuthLost: ((code: string) => void) | undefined;
  readonly authLostCodes: ReadonlySet<string>;
  readonly fetchFn: typeof fetch | undefined;
}

const WIRE_VERSION = /^[0-9a-f]{16}$/;

let realm: Realm | undefined;

/**
 * Configure the transport, once per realm; a second call throws. Each setting is read once, as an
 * own property of `config`. Throws a `TypeError` on a malformed setting.
 */
export function configureClient(config: ClientConfig): void {
  if (realm !== undefined) {
    throw new Error("configureClient: the client is already configured");
  }
  const own = Object.assign(Object.create(null) as Partial<ClientConfig>, config);
  const { wireVersion, authLostCodes = [] } = own;
  if (typeof wireVersion !== "string" || !WIRE_VERSION.test(wireVersion)) {
    throw new TypeError("configureClient: wireVersion must be 16 lowercase hex digits");
  }
  if (!Array.isArray(authLostCodes) || !authLostCodes.every((c) => typeof c === "string")) {
    throw new TypeError("configureClient: authLostCodes must be an array of strings");
  }
  for (const name of ["onWireChanged", "onAuthLost", "fetchFn"] as const) {
    if (own[name] !== undefined && typeof own[name] !== "function") {
      throw new TypeError(`configureClient: ${name} must be a function`);
    }
  }
  realm = {
    wireVersion,
    onWireChanged: own.onWireChanged,
    onAuthLost: own.onAuthLost,
    authLostCodes: new Set(authLostCodes),
    fetchFn: own.fetchFn,
  };
}

/** @internal Test-only. */
export function _resetClientForTest(): void {
  realm = undefined;
}

const INVALID = Object.freeze({ ok: false, failure: "invalid", status: 0 } as const);

/**
 * Send one request a generated client built, and answer how it went; never throws. A call before
 * {@link configureClient} is `invalid` and sends nothing.
 */
export function clientRequest<T, E extends string, S extends number = number>(
  spec: EndpointSpec,
  decode: (value: unknown, status: number) => T,
  opts?: ClientOpts,
): Promise<ClientResult<T, E, S>>;
export function clientRequest<T, E extends string, S extends number = number>(
  spec: ConditionalSpec,
  decode: (value: unknown, status: number) => T,
  opts?: ClientOpts,
): Promise<ClientResult<T, E, S> | NotModified>;
export function clientRequest<T, E extends string>(
  _spec: EndpointSpec | ConditionalSpec,
  _decode: (value: unknown, status: number) => T,
  _opts?: ClientOpts,
): Promise<ClientResult<T, E> | NotModified> {
  return Promise.resolve(INVALID);
}
