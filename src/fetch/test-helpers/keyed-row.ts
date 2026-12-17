/**
 * A test model of one httpwire Keyed row (httpwire docs/binder.md "Keyed rows"): the first request
 * under a key runs and keeps its answer until `windowMs` after it, a resend in that time replays
 * it, and after it a request under the key runs as new, as on a server that has dropped the key.
 * A request `guard` answers is answered before the key lookup: it neither runs nor claims the key.
 */
export interface KeyedRow {
  readonly fetchFn: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  /** How many times the row's handler ran. */
  readonly runs: () => number;
  /** The `Idempotency-Key` of every request, in order. */
  readonly keys: (string | null)[];
}

export function keyedRow(opts: {
  windowMs: number;
  wireVersion?: string;
  /** The first run commits, then its reply is lost as a network error. */
  loseFirstReply?: boolean;
  /** Answers a request before the key lookup when it returns a response, as a guard does. */
  guard?: () => Response | undefined;
}): KeyedRow {
  const kept = new Map<string, number>();
  const keys: (string | null)[] = [];
  let runs = 0;
  const head: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.wireVersion !== undefined) {
    head["Wire-Version"] = opts.wireVersion;
  }
  const fetchFn = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const key = new Headers(init?.headers).get("Idempotency-Key");
    keys.push(key);
    const refusal = opts.guard?.();
    if (refusal !== undefined) {
      return Promise.resolve(refusal);
    }
    const expires = key === null ? undefined : kept.get(key);
    if (expires !== undefined && Date.now() < expires) {
      return Promise.resolve(new Response("{}", { status: 200, headers: head }));
    }
    runs += 1;
    if (key !== null) {
      kept.set(key, Date.now() + opts.windowMs);
    }
    if (runs === 1 && opts.loseFirstReply === true) {
      return Promise.reject(new TypeError("connection reset"));
    }
    return Promise.resolve(new Response("{}", { status: 200, headers: head }));
  };
  return { fetchFn, runs: () => runs, keys };
}
