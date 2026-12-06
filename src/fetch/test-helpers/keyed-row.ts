import { SLOT_GRACE_MS } from "../key.js";

/**
 * A test model of one httpwire Keyed row (httpwire docs/binder.md "Keyed rows"): the first request
 * under a key runs and keeps its answer until `windowMs` after it, a resend in that time replays
 * it, a resend after it answers `idempotency_record_expired` and runs nothing, and once the
 * tombstone ends `SlotGrace` later the key is forgotten and runs as new. With
 * `unconfirmed`, the kept record is one the store marks Unconfirmed, answered
 * `idempotency_record_stale`.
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
  unconfirmed?: boolean;
}): KeyedRow {
  const kept = new Map<string, number>();
  const keys: (string | null)[] = [];
  let runs = 0;
  const head: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.wireVersion !== undefined) {
    head["Wire-Version"] = opts.wireVersion;
  }
  const refuse = (code: string) =>
    new Response(JSON.stringify({ code, message: "m", remediation: "r", request_id: "q" }), {
      status: 422,
      headers: head,
    });
  const fetchFn = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const key = new Headers(init?.headers).get("Idempotency-Key");
    keys.push(key);
    const expires = key === null ? undefined : kept.get(key);
    if (expires !== undefined && Date.now() < expires + SLOT_GRACE_MS) {
      if (opts.unconfirmed === true) {
        return Promise.resolve(refuse("idempotency_record_stale"));
      }
      if (Date.now() >= expires) {
        return Promise.resolve(refuse("idempotency_record_expired"));
      }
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
