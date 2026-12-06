import { afterEach, describe, expect, it, vi } from "vitest";

import { keyedAction, type KeyedOutcome } from "./action.js";
import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ClientResult,
  type EndpointSpec,
} from "./client.js";
import { newIdempotencyKey } from "./key.js";
import { keyedRow } from "./test-helpers/keyed-row.js";

const WIRE = "0123456789abcdef";
const WINDOW = 60_000;
/** httpwire's SlotGrace: how long past its window the server remembers a key. */
const SLOT_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

const headers = new Headers();
const http = (code: string, noEffect: boolean, preLookup: boolean) =>
  ({
    ok: false,
    failure: "http",
    status: 409,
    code,
    noEffect,
    preLookup,
    envelope: { code, message: "m", remediation: "r", request_id: "q" },
    headers,
  }) as const;

const OK: ClientResult<unknown, string> = { ok: true, status: 201, data: {}, headers };
const LOST: ClientResult<unknown, string> = {
  ok: false,
  failure: "network",
  status: 0,
  sent: true,
};

/** The action fixture: what one answered send settles about a Keyed write's effect. */
const ACTION_FIXTURE: readonly (readonly [string, ClientResult<unknown, string>, KeyedOutcome])[] =
  [
    ["ok", OK, "done"],
    ["a kept refusal with an effect", http("job_busy", false, false), "done"],
    ["a kept no-effect refusal", http("stale_version", true, false), "notRun"],
    ["a pre-lookup refusal", http("account_mismatch", true, true), "mayHaveRun"],
    ["store_unavailable", http("store_unavailable", true, false), "mayHaveRun"],
    ["internal_error", http("internal_error", false, false), "mayHaveRun"],
    ["the handler's timeout code", http("timeout", false, false), "mayHaveRun"],
    ["outcome_unknown", http("outcome_unknown", false, false), "mayHaveRun"],
    ["idempotency_in_flight", http("idempotency_in_flight", true, false), "mayHaveRun"],
    ["idempotency_key_reused", http("idempotency_key_reused", true, false), "mayHaveRun"],
    [
      "idempotency_credential_changed",
      http("idempotency_credential_changed", true, false),
      "mayHaveRun",
    ],
    ["idempotency_record_expired", http("idempotency_record_expired", true, false), "mayHaveRun"],
    ["idempotency_record_stale", http("idempotency_record_stale", true, false), "mayHaveRun"],
    [
      "refused",
      {
        ok: false,
        failure: "refused",
        status: 409,
        code: "newer",
        envelope: { code: "newer", message: "m", remediation: "r", request_id: "q" },
        headers,
      },
      "mayHaveRun",
    ],
    ["not_found, a routing refusal", http("not_found", false, false), "notRun"],
    ["method_not_allowed, a routing refusal", http("method_not_allowed", false, false), "notRun"],
    [
      "not_found refused, outside the row's codes",
      {
        ok: false,
        failure: "refused",
        status: 404,
        code: "not_found",
        envelope: { code: "not_found", message: "m", remediation: "r", request_id: "q" },
        headers,
      },
      "notRun",
    ],
    ["unexpected", { ok: false, failure: "unexpected", status: 502, headers }, "mayHaveRun"],
    ["decode", { ok: false, failure: "decode", status: 201, headers }, "mayHaveRun"],
    ["truncated", { ok: false, failure: "truncated", status: 201, headers }, "mayHaveRun"],
    ["network, sent", LOST, "mayHaveRun"],
    ["timeout, sent", { ok: false, failure: "timeout", status: 0, sent: true }, "mayHaveRun"],
    ["cancelled, sent", { ok: false, failure: "cancelled", status: 0, sent: true }, "mayHaveRun"],
  ];

const NOTHING_SENT: readonly (readonly [string, ClientResult<unknown, string>])[] = [
  ["invalid", { ok: false, failure: "invalid", status: 0 }],
  ["network, not sent", { ok: false, failure: "network", status: 0, sent: false }],
  ["timeout, not sent", { ok: false, failure: "timeout", status: 0, sent: false }],
  ["cancelled, not sent", { ok: false, failure: "cancelled", status: 0, sent: false }],
];

describe("newIdempotencyKey", () => {
  it("mints a canonical lowercase UUIDv4, a new one per call", () => {
    const keys = new Set(Array.from({ length: 64 }, () => newIdempotencyKey()));
    expect(keys.size).toBe(64);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });
});

describe("keyedAction settles", () => {
  it.each(ACTION_FIXTURE)("%s as its outcome", async (name, result, want) => {
    const action = keyedAction(WINDOW);
    expect(action.outcome).toBeUndefined();
    await expect(action.send(() => Promise.resolve(result))).resolves.toBe(result);
    expect(action.outcome).toBe(want);
    expect(action.canSend()).toBe(want === "mayHaveRun" && !name.startsWith("idempotency_record"));
  });

  it.each(NOTHING_SENT)("nothing on %s", async (_name, result) => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(result));
    expect(action.outcome).toBeUndefined();
    expect(action.firstSentAt).toBeUndefined();
    expect(action.canSend()).toBe(true);
  });

  it.each(NOTHING_SENT)("nothing on %s after a copy may have run", async (_name, result) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_100);
    await action.send(() => Promise.resolve(result));
    expect(action.outcome).toBe("mayHaveRun");
    expect(action.firstSentAt).toBe(1_000_000);
  });

  it("a routing refusal on a resend after a lost reply as notRun", async () => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    await action.send(() => Promise.resolve(http("not_found", false, false)));
    expect(action.outcome).toBe("notRun");
    expect(action.canSend()).toBe(false);
  });

  it("a throwing request as mayHaveRun, rethrowing it", async () => {
    const action = keyedAction(WINDOW);
    const boom = new Error("boom");
    await expect(action.send(() => Promise.reject(boom))).rejects.toBe(boom);
    expect(action.outcome).toBe("mayHaveRun");
    expect(action.canSend()).toBe(true);
  });

  it("each send by its own answer: a resend that is done is done", async () => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    expect(action.outcome).toBe("mayHaveRun");
    await action.send(() => Promise.resolve(OK));
    expect(action.outcome).toBe("done");
  });
});

describe("keyedAction sends", () => {
  it("every copy with the one key it minted", async () => {
    const action = keyedAction(WINDOW);
    const seen: string[] = [];
    await action.send((key) => (seen.push(key), Promise.resolve(LOST)));
    await action.send((key) => (seen.push(key), Promise.resolve(LOST)));
    expect(seen).toEqual([action.key, action.key]);
    expect(action.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(keyedAction(WINDOW).key).not.toBe(action.key);
  });

  it("nothing while a copy is in flight", async () => {
    const action = keyedAction(WINDOW);
    let release!: (r: ClientResult<unknown, string>) => void;
    const request = vi.fn(
      () =>
        new Promise<ClientResult<unknown, string>>((r) => {
          release = r;
        }),
    );
    const first = action.send(request);
    expect(action.canSend()).toBe(false);
    await expect(action.send(request)).resolves.toEqual({
      ok: false,
      failure: "invalid",
      status: 0,
    });
    expect(request).toHaveBeenCalledTimes(1);
    release(LOST);
    await first;
    expect(action.canSend()).toBe(true);
  });

  it.each(["done", "notRun"] as const)("nothing once the outcome is %s", async (outcome) => {
    const action = keyedAction(WINDOW);
    const settledAs = ACTION_FIXTURE.find(([, , o]) => o === outcome)![1];
    await action.send(() => Promise.resolve(settledAs));
    const request = vi.fn(() => Promise.resolve(settledAs));
    await expect(action.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it("a resend only within the window of the first copy's send", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 + WINDOW - 1);
    expect(action.canSend()).toBe(true);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 + WINDOW);
    expect(action.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(LOST));
    await expect(action.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it("the window from the first copy that may have been sent, not a send that sent nothing", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const action = keyedAction(WINDOW);
    await action.send(() =>
      Promise.resolve({ ok: false, failure: "network", status: 0, sent: false }),
    );
    now.mockReturnValue(1_000_000 + WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 + 2 * WINDOW - 1);
    expect(action.canSend()).toBe(true);
  });

  it.each([0, -1, 1.5, Number.NaN, SLOT_GRACE_MS + 1, Number.MAX_SAFE_INTEGER + 1])(
    "refuses a window of %s",
    (windowMs) => {
      expect(() => keyedAction(windowMs)).toThrow(TypeError);
    },
  );
});

describe("keyedAction restored", () => {
  const SAVED_KEY = "0b5f2c1e-8d4a-4f3b-9c2d-1a2b3c4d5e6f";

  it("from what a mayHaveRun intent exposes, sending its saved key", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const first = keyedAction(WINDOW);
    expect(first.firstSentAt).toBeUndefined();
    await first.send(() => Promise.resolve(LOST));
    expect(first.firstSentAt).toBe(1_000_000);
    const saved = JSON.parse(
      JSON.stringify({ key: first.key, firstSentAt: first.firstSentAt }),
    ) as { key: string; firstSentAt: number };
    now.mockReturnValue(1_000_000 + WINDOW - 1);
    const restored = keyedAction(WINDOW, saved);
    expect(restored.outcome).toBe("mayHaveRun");
    expect(restored.firstSentAt).toBe(1_000_000);
    expect(restored.canSend()).toBe(true);
    const seen: string[] = [];
    await restored.send((key) => (seen.push(key), Promise.resolve(OK)));
    expect(seen).toEqual([first.key]);
    expect(restored.outcome).toBe("done");
  });

  it("from what the intent exposes while its first copy is in flight", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const first = keyedAction(WINDOW);
    let saved: unknown;
    const pending = first.send(() => {
      expect(first.outcome).toBe("mayHaveRun");
      expect(first.canSend()).toBe(false);
      saved = JSON.parse(JSON.stringify({ key: first.key, firstSentAt: first.firstSentAt }));
      return new Promise<never>(() => {});
    });
    expect(saved).toEqual({ key: first.key, firstSentAt: 1_000_000 });
    const restored = keyedAction(WINDOW, saved as { key: string; firstSentAt: number });
    expect(restored.canSend()).toBe(true);
    const seen: string[] = [];
    await restored.send((key) => (seen.push(key), Promise.resolve(OK)));
    expect(seen).toEqual([first.key]);
    expect(restored.outcome).toBe("done");
    void pending;
  });

  it("past the saved window as not sendable", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + WINDOW);
    const restored = keyedAction(WINDOW, { key: SAVED_KEY, firstSentAt: 1_000_000 });
    expect(restored.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(OK));
    await expect(restored.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it("a key older than httpwire's SlotGrace as never sendable, whatever the window", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + SLOT_GRACE_MS);
    const restored = keyedAction(SLOT_GRACE_MS, { key: SAVED_KEY, firstSentAt: 1_000_000 });
    expect(restored.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(OK));
    await expect(restored.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["a short key", { key: "abc", firstSentAt: 1 }],
    ["a key with a quote", { key: `${SAVED_KEY}"`, firstSentAt: 1 }],
    ["a key that is not a string", { key: 7, firstSentAt: 1 }],
    ["a time that is not a number", { key: SAVED_KEY, firstSentAt: "1" }],
    ["a time that is NaN", { key: SAVED_KEY, firstSentAt: Number.NaN }],
    ["a time that is infinite", { key: SAVED_KEY, firstSentAt: Number.POSITIVE_INFINITY }],
  ])("refuses a saved state with %s", (_name, saved) => {
    expect(() => keyedAction(WINDOW, saved as never)).toThrow(TypeError);
  });
});

describe("keyedAction over clientRequest", () => {
  const save: EndpointSpec = {
    method: "POST",
    path: "/api/jobs",
    operation: "jobs.start",
    route: "POST /api/jobs",
    body: { kind: "json", value: { name: "x" } },
    answers: { 200: { body: "json" }, 201: { body: "json" } },
    codes: [],
    noEffect: [],
    preLookup: [],
    replay: { windowMs: WINDOW },
  };

  it("a spec whose getter throws as nothing sent, through clientRequest", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ wireVersion: WIRE, fetchFn });
    const spec = Object.defineProperty({ ...save }, "path", {
      enumerable: true,
      get() {
        throw new Error("getter");
      },
    });
    const action = keyedAction(WINDOW);
    const r = await action.send((key) => clientRequest(spec, (v) => v, { key }));
    expect(r).toEqual({ ok: false, failure: "invalid", status: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(action.outcome).toBeUndefined();
    expect(action.canSend()).toBe(true);
  });

  it("a lost reply's person resend carries the same key and settles done", async () => {
    const sent: (string | null)[] = [];
    let calls = 0;
    configureClient({
      wireVersion: WIRE,
      fetchFn: (_url, init) => {
        sent.push(new Headers(init?.headers).get("Idempotency-Key"));
        calls += 1;
        return calls === 1
          ? Promise.reject(new TypeError("connection reset"))
          : Promise.resolve(
              new Response("{}", {
                status: 200,
                headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
              }),
            );
      },
    });
    const action = keyedAction(WINDOW);
    const send = () => action.send((key) => clientRequest(save, (v) => v, { key }));
    await expect(send()).resolves.toMatchObject({ failure: "network", sent: true });
    expect(action.outcome).toBe("mayHaveRun");
    await expect(send()).resolves.toMatchObject({ ok: true, status: 200 });
    expect(action.outcome).toBe("done");
    expect(sent).toEqual([`"${action.key}"`, `"${action.key}"`]);
  });

  it.each([
    ["past the window, as idempotency_record_expired", false, WINDOW],
    ["on an unconfirmed record, as idempotency_record_stale", true, 1],
  ])("a resend answered %s runs nothing and ends the intent", async (_name, unconfirmed, later) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const row = keyedRow({
      windowMs: WINDOW,
      wireVersion: WIRE,
      loseFirstReply: true,
      unconfirmed,
    });
    configureClient({ wireVersion: WIRE, fetchFn: row.fetchFn });
    // The client's window is shorter than the server's, as when the clock moved between sends.
    const action = keyedAction(WINDOW + 1);
    const send = () => action.send((key) => clientRequest(save, (v) => v, { key }));
    await expect(send()).resolves.toMatchObject({ failure: "network", sent: true });
    now.mockReturnValue(1_000_000 + later);
    expect(action.canSend()).toBe(true);
    await send();
    expect(row.runs()).toBe(1);
    expect(action.outcome).toBe("mayHaveRun");
    expect(action.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(OK));
    await expect(action.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });
});
