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
const SAVED = "0b5f2c1e-8d4a-4f3b-9c2d-1a2b3c4d5e6f";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

const headers = new Headers();
const http = (code: string, noEffect: boolean, preLookup: boolean, status = 409) =>
  ({
    ok: false,
    failure: "http",
    status,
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

const ACTION_FIXTURE: readonly (readonly [string, ClientResult<unknown, string>, KeyedOutcome])[] =
  [
    ["ok", OK, "done"],
    ["a kept refusal with an effect", http("job_busy", false, false), "done"],
    ["a kept no-effect refusal", http("stale_version", true, false), "notRun"],
    ["a first copy's pre-lookup refusal", http("cross_origin_refused", true, true), "notRun"],
    ["a first copy's account_mismatch", http("account_mismatch", true, true), "notRun"],
    ["a first copy's store_unavailable", http("store_unavailable", true, false, 503), "notRun"],
    ["a first copy's pre-lookup code without noEffect", http("job_busy", false, true), "done"],
    [
      "a first copy's pre-lookup library code without noEffect",
      http("not_found", false, true),
      "mayHaveRun",
    ],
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
    ["not_found, a library code without noEffect", http("not_found", false, false), "mayHaveRun"],
    [
      "host_not_allowed, a library code without noEffect",
      http("host_not_allowed", false, false),
      "mayHaveRun",
    ],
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
      "mayHaveRun",
    ],
    ["unexpected", { ok: false, failure: "unexpected", status: 502, headers }, "mayHaveRun"],
    ["decode", { ok: false, failure: "decode", status: 201, headers, reason: "r" }, "mayHaveRun"],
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
    const ended = ["account_mismatch", "idempotency_credential_changed"].some((c) =>
      name.includes(c),
    );
    expect(action.canSend()).toBe(want === "mayHaveRun" && !ended);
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

  it.each([
    ["a pre-lookup refusal", http("cross_origin_refused", true, true), true],
    ["account_mismatch, ending the key", http("account_mismatch", true, true), false],
    [
      "idempotency_credential_changed, ending the key",
      http("idempotency_credential_changed", true, false),
      false,
    ],
    ["a library code without noEffect", http("not_found", false, false), true],
    ["a pre-lookup library code without noEffect", http("not_found", false, true), true],
    ["an app's pre-lookup code without noEffect", http("job_busy", false, true), true],
    ["a no-effect refusal", http("stale_version", true, false), true],
    ["store_unavailable", http("store_unavailable", true, false, 503), true],
    ["a 503 pre-lookup refusal", http("accounts_unavailable", true, true, 503), true],
    ["an app's 5xx refusal", http("app_unavailable", false, false, 503), true],
    ["an app's final refusal", http("job_busy", false, false), true],
    ["an app's code below 400", http("job_busy", false, false, 302), true],
  ])("%s on a copy after a lost reply as mayHaveRun", async (_name, result, sendable) => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    await action.send(() => Promise.resolve(result));
    expect(action.outcome).toBe("mayHaveRun");
    expect(action.canSend()).toBe(sendable);
  });

  it.each([
    ["a pre-lookup refusal", http("cross_origin_refused", true, true, 403)],
    ["a 503 pre-lookup refusal", http("accounts_unavailable", true, true, 503)],
    ["store_unavailable", http("store_unavailable", true, false, 503)],
    ["a no-effect refusal", http("stale_version", true, false)],
    ["an app's 5xx refusal", http("app_unavailable", false, false, 503)],
    ["an app's final refusal", http("job_busy", false, false)],
  ])("%s on a restored intent's first send here as mayHaveRun", async (_name, result) => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const restored = keyedAction(WINDOW, { key: SAVED, firstSentAt: 1_000_000 });
    const request = vi.fn((_key: string) => Promise.resolve(result));
    await expect(restored.send(request)).resolves.toBe(result);
    expect(request).toHaveBeenCalledWith(SAVED);
    expect(restored.outcome).toBe("mayHaveRun");
    expect(restored.canSend()).toBe(true);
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

describe("keyedAction answered action_unresolved", () => {
  const unresolved = (failure: "http" | "refused", noEffect: boolean) =>
    ({
      ok: false,
      failure,
      status: 409,
      code: "action_unresolved",
      noEffect,
      preLookup: false,
      envelope: { code: "action_unresolved", message: "m", remediation: "r", request_id: "q" },
      headers,
    }) as unknown as ClientResult<unknown, string>;

  const rows = [
    ["a row that lists it", unresolved("http", true)],
    ["a row that does not flag it", unresolved("http", false)],
    ["a row that does not list it", unresolved("refused", false)],
  ] as const;

  it.each(rows)("on %s, ran nothing and sends no more", async (_row, result) => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(result));
    expect(action.outcome).toBe("notRun");
    expect(action.canSend()).toBe(false);
  });

  it.each(rows)("after a lost reply on %s, ran nothing and sends no more", async (_row, result) => {
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    await action.send(() => Promise.resolve(result));
    expect(action.outcome).toBe("notRun");
    expect(action.canSend()).toBe(false);
  });
});

describe("keyedAction sends", () => {
  it("every copy with the one key it minted", async () => {
    const action = keyedAction(WINDOW);
    const seen: string[] = [];
    await action.send((key) => (seen.push(key), Promise.resolve(LOST)));
    await action.send((key) => (seen.push(key), Promise.resolve(LOST)));
    expect(seen).toEqual([action.key, action.key]);
    expect(action.key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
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
    const mono = vi.spyOn(performance, "now").mockReturnValue(500);
    const action = keyedAction(WINDOW);
    await action.send(() =>
      Promise.resolve({ ok: false, failure: "network", status: 0, sent: false }),
    );
    now.mockReturnValue(1_000_000 + WINDOW);
    mono.mockReturnValue(500 + WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 + 2 * WINDOW - 1);
    mono.mockReturnValue(500 + 2 * WINDOW - 1);
    expect(action.canSend()).toBe(true);
  });

  it("a resend only within the window on the monotonic clock too, when the wall clock goes back", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const mono = vi.spyOn(performance, "now").mockReturnValue(500);
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 - 3_600_000);
    mono.mockReturnValue(500 + WINDOW - 1);
    expect(action.canSend()).toBe(true);
    mono.mockReturnValue(500 + WINDOW);
    expect(action.canSend()).toBe(false);
  });

  it("nothing more once the window is seen ended, though the wall clock goes back", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.spyOn(performance, "now").mockReturnValue(500);
    const action = keyedAction(WINDOW);
    await action.send(() => Promise.resolve(LOST));
    now.mockReturnValue(1_000_000 + WINDOW);
    expect(action.canSend()).toBe(false);
    now.mockReturnValue(1_000_000 + 1);
    expect(action.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(LOST));
    await expect(action.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    "refuses a window of %s",
    (windowMs) => {
      expect(() => keyedAction(windowMs)).toThrow(TypeError);
    },
  );
});

describe("keyedAction restored", () => {
  it("from what a mayHaveRun intent exposes, sending its saved key", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    vi.spyOn(performance, "now").mockReturnValue(500);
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
    let release = (_: Error): void => undefined;
    const pending = first.send(() => {
      expect(first.outcome).toBe("mayHaveRun");
      expect(first.canSend()).toBe(false);
      saved = JSON.parse(JSON.stringify({ key: first.key, firstSentAt: first.firstSentAt }));
      return new Promise<never>((_resolve, reject) => {
        release = reject;
      });
    });
    expect(saved).toEqual({ key: first.key, firstSentAt: 1_000_000 });
    const restored = keyedAction(WINDOW, saved as { key: string; firstSentAt: number });
    expect(restored.canSend()).toBe(true);
    const seen: string[] = [];
    await restored.send((key) => (seen.push(key), Promise.resolve(OK)));
    expect(seen).toEqual([first.key]);
    expect(restored.outcome).toBe("done");
    release(new Error("released"));
    await expect(pending).rejects.toThrow("released");
  });

  it("with a saved time ahead of the wall clock as not sendable, once the clock catches up too", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000 - 1);
    const restored = keyedAction(WINDOW, { key: SAVED, firstSentAt: 1_000_000 });
    now.mockReturnValue(1_000_000 + 1);
    expect(restored.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(OK));
    await expect(restored.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it("past its window on the monotonic clock since the restore, though the wall clock goes back", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const mono = vi.spyOn(performance, "now").mockReturnValue(500);
    const restored = keyedAction(WINDOW, { key: SAVED, firstSentAt: 1_000_000 - 1000 });
    now.mockReturnValue(1_000_000 - 3_600_000);
    mono.mockReturnValue(500 + WINDOW - 1001);
    expect(restored.canSend()).toBe(true);
    mono.mockReturnValue(500 + WINDOW - 1000);
    expect(restored.canSend()).toBe(false);
  });

  it("past the saved window as not sendable", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000_000 + WINDOW);
    const restored = keyedAction(WINDOW, { key: SAVED, firstSentAt: 1_000_000 });
    expect(restored.canSend()).toBe(false);
    const request = vi.fn(() => Promise.resolve(OK));
    await expect(restored.send(request)).resolves.toMatchObject({ failure: "invalid" });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["a short key", { key: "abc", firstSentAt: 1 }],
    ["a key with a quote", { key: `${SAVED}"`, firstSentAt: 1 }],
    ["a key that is not a string", { key: 7, firstSentAt: 1 }],
    ["a time that is not a number", { key: SAVED, firstSentAt: "1" }],
    ["a time that is NaN", { key: SAVED, firstSentAt: Number.NaN }],
    ["a time that is infinite", { key: SAVED, firstSentAt: Number.POSITIVE_INFINITY }],
  ])("refuses a saved state with %s", (_name, saved) => {
    expect(() => keyedAction(WINDOW, saved as never)).toThrow(TypeError);
  });
});

describe("keyedAction over clientRequest", () => {
  const save: EndpointSpec = {
    method: "POST",
    wire: WIRE,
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
    configureClient({ fetchFn });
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

  it("a code the row lists in preLookup alone as done, with the flags it decoded", async () => {
    const refusal = { code: "job_busy", message: "m", remediation: "r", request_id: "q" };
    configureClient({
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify(refusal), {
            status: 409,
            headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
          }),
        ),
    });
    const spec = { ...save, codes: ["job_busy"], preLookup: ["job_busy"] };
    const action = keyedAction(WINDOW);
    const r = await action.send((key) => clientRequest(spec, (v) => v, { key }));
    expect(r).toMatchObject({
      failure: "http",
      code: "job_busy",
      noEffect: false,
      preLookup: true,
    });
    expect(action.outcome).toBe("done");
    expect(action.canSend()).toBe(false);
  });

  it("a lost reply's person resend carries the same key and settles done", async () => {
    const sent: (string | null)[] = [];
    let calls = 0;
    configureClient({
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

  it.each<readonly [string, readonly string[], boolean]>([
    ["flags pre-lookup", ["throttled"], true],
    ["lists without a flag", [], false],
  ])(
    "a guard's refusal the row %s, after a lost reply, keeps the intent, whose resend gets the kept answer",
    async (_name, preLookup, flagged) => {
      const throttled = { code: "throttled", message: "m", remediation: "r", request_id: "q" };
      let guarding = false;
      const row = keyedRow({
        windowMs: WINDOW,
        wireVersion: WIRE,
        loseFirstReply: true,
        guard: () =>
          guarding
            ? new Response(JSON.stringify(throttled), {
                status: 429,
                headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
              })
            : undefined,
      });
      configureClient({ fetchFn: row.fetchFn });
      const spec = { ...save, codes: ["throttled"], preLookup };
      const action = keyedAction(WINDOW);
      const send = () => action.send((key) => clientRequest(spec, (v) => v, { key }));
      await expect(send()).resolves.toMatchObject({ failure: "network", sent: true });
      guarding = true;
      await expect(send()).resolves.toMatchObject({
        failure: "http",
        code: "throttled",
        noEffect: false,
        preLookup: flagged,
      });
      expect(action.outcome).toBe("mayHaveRun");
      expect(action.canSend()).toBe(true);
      guarding = false;
      await expect(send()).resolves.toMatchObject({ ok: true, status: 200 });
      expect(action.outcome).toBe("done");
      expect(row.runs()).toBe(1);
      expect(row.keys).toEqual(Array.from({ length: 3 }, () => `"${action.key}"`));
    },
  );

  it("a guard's refusal before any copy reached the row keeps the intent, whose next copy runs once", async () => {
    const throttled = { code: "throttled", message: "m", remediation: "r", request_id: "q" };
    let guarding = false;
    const row = keyedRow({
      windowMs: WINDOW,
      wireVersion: WIRE,
      guard: () =>
        guarding
          ? new Response(JSON.stringify(throttled), {
              status: 429,
              headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
            })
          : undefined,
    });
    let lost = true;
    configureClient({
      fetchFn: (input, init) => {
        if (lost) {
          lost = false;
          return Promise.reject(new TypeError("connection reset"));
        }
        return row.fetchFn(input, init);
      },
    });
    const spec = { ...save, codes: ["throttled"], preLookup: ["throttled"] };
    const action = keyedAction(WINDOW);
    const send = () => action.send((key) => clientRequest(spec, (v) => v, { key }));
    await expect(send()).resolves.toMatchObject({ failure: "network", sent: true });
    guarding = true;
    await expect(send()).resolves.toMatchObject({ failure: "http", code: "throttled" });
    expect(action.outcome).toBe("mayHaveRun");
    guarding = false;
    await expect(send()).resolves.toMatchObject({ ok: true, status: 200 });
    expect(action.outcome).toBe("done");
    expect(row.runs()).toBe(1);
    expect(row.keys).toEqual([`"${action.key}"`, `"${action.key}"`]);
  });

  it.each([
    ["just inside the window replays, running once", WINDOW - 1, 2, 1],
    ["at the window's end sends nothing", WINDOW, 1, 1],
  ])("a person's resend %s", async (_name, later, sends, runs) => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const row = keyedRow({ windowMs: WINDOW, wireVersion: WIRE, loseFirstReply: true });
    configureClient({ fetchFn: row.fetchFn });
    const action = keyedAction(WINDOW);
    const send = () => action.send((key) => clientRequest(save, (v) => v, { key }));
    await expect(send()).resolves.toMatchObject({ failure: "network", sent: true });
    now.mockReturnValue(1_000_000 + later);
    await send();
    expect(row.keys).toHaveLength(sends);
    expect(row.runs()).toBe(runs);
  });
});
