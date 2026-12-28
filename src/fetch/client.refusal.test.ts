import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ClientConfig,
  type EndpointSpec,
} from "./client.js";

const WIRE = "3.4";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

const read: EndpointSpec = {
  method: "GET",
  wire: WIRE,
  path: "/api/notes/n1",
  operation: "notes.read",
  route: "GET /api/notes/{id}",
  answers: { 200: { body: "json" } },
  codes: ["account_mismatch", "not_found", "rate_limited", "session_expired"],
  noEffect: ["account_mismatch", "rate_limited"],
  preLookup: ["account_mismatch"],
};

const envelope = (code: string, extra: Record<string, unknown> = {}) => ({
  code,
  message: "Refused.",
  remediation: "Try again.",
  request_id: "req-1",
  ...extra,
});

interface Answer {
  readonly status?: number;
  readonly type?: string | null;
  readonly headers?: Record<string, string>;
  readonly api?: boolean;
}

/** Configure a fetchFn answering `body` (a value is sent as JSON) with this API's Wire-Version. */
function answer(
  body: unknown,
  { status = 409, type = "application/json", headers = {}, api = true }: Answer = {},
  config: Partial<ClientConfig> = {},
) {
  const h = new Headers(headers);
  if (api) {
    h.set("Wire-Version", WIRE);
  }
  if (type !== null) {
    h.set("Content-Type", type);
  }
  const text = typeof body === "string" ? body : JSON.stringify(body);
  configureClient({
    ...config,
    fetchFn: () =>
      Promise.resolve(new Response(new TextEncoder().encode(text), { status, headers: h })),
  });
}

const identity = (v: unknown) => v;

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n: number) => String(n).padStart(2, "0");
const clock = (d: Date) =>
  `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
/** RFC 9110 section 5.6.7's obsolete RFC 850 form. */
const rfc850 = (d: Date) =>
  `${DAYS[d.getUTCDay()] ?? ""}, ${two(d.getUTCDate())}-${MONTHS[d.getUTCMonth()] ?? ""}-${two(d.getUTCFullYear() % 100)} ${clock(d)} GMT`;
/** RFC 9110 section 5.6.7's asctime form. */
const asctime = (d: Date) =>
  `${(DAYS[d.getUTCDay()] ?? "").slice(0, 3)} ${MONTHS[d.getUTCMonth()] ?? ""} ${String(d.getUTCDate()).padStart(2, " ")} ${clock(d)} ${String(d.getUTCFullYear())}`;

describe("clientRequest, an unkeyed write answered outcome_unknown", () => {
  it("is http with no effect claimed, and sent once", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify(envelope("outcome_unknown")), {
          status: 502,
          headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
        }),
      ),
    );
    configureClient({ fetchFn });
    const post: EndpointSpec = {
      method: "POST",
      wire: WIRE,
      path: "/api/notes",
      operation: "notes.create",
      route: "POST /api/notes",
      body: { kind: "json", value: {} },
      answers: { 201: { body: "json" } },
      codes: ["outcome_unknown"],
      noEffect: [],
      preLookup: [],
    };
    const r = await clientRequest(post, identity);
    expect(r).toMatchObject({
      ok: false,
      failure: "http",
      code: "outcome_unknown",
      noEffect: false,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("clientRequest reads an error envelope", () => {
  it.each([
    ["account_mismatch", true, true],
    ["rate_limited", true, false],
    ["not_found", false, false],
  ])("answering the listed %s as http with its flags", async (code, noEffect, preLookup) => {
    answer(envelope(code), { status: 409 });
    const r = await clientRequest(read, identity);
    expect(r).toEqual({
      ok: false,
      failure: "http",
      status: 409,
      code,
      noEffect,
      preLookup,
      envelope: envelope(code),
      headers: expect.any(Headers),
      mayHaveRun: false,
    });
  });

  it("answering an unlisted code as refused", async () => {
    answer(envelope("quota_exceeded", { reason: "daily" }), { status: 403 });
    expect(await clientRequest(read, identity)).toEqual({
      ok: false,
      failure: "refused",
      status: 403,
      code: "quota_exceeded",
      envelope: envelope("quota_exceeded", { reason: "daily" }),
      headers: expect.any(Headers),
      mayHaveRun: false,
    });
  });

  it("labelled with parameters and another case", async () => {
    answer(envelope("not_found"), { status: 404, type: "Application/JSON; charset=utf-8" });
    expect(await clientRequest(read, identity)).toMatchObject({ failure: "http", status: 404 });
  });

  it.each([
    ["labelled text/plain", "oops", "text/plain; charset=utf-8"],
    ["with no media type", JSON.stringify(envelope("not_found")), null],
    ["labelled JSON but an HTML page", "<html>Bad gateway</html>", "application/json"],
    ["labelled JSON but empty", "", "application/json"],
    ["JSON but no envelope", '{"error":"not_found"}', "application/json"],
    [
      "an envelope naming its code twice",
      '{"code":"not_found","message":"m","remediation":"r","request_id":"q","code":"x"}',
      "application/json",
    ],
  ])("as unexpected when %s, keeping the status", async (_name, body, type) => {
    answer(body, { status: 502, type });
    expect(await clientRequest(read, identity)).toEqual({
      ok: false,
      failure: "unexpected",
      status: 502,
      headers: expect.any(Headers),
      mayHaveRun: false,
    });
  });

  it("as unexpected when its bytes are not UTF-8", async () => {
    const headers = { "Content-Type": "application/json", "Wire-Version": WIRE };
    configureClient({
      fetchFn: () =>
        Promise.resolve(new Response(new Uint8Array([0x7b, 0xff, 0x7d]), { status: 500, headers })),
    });
    expect(await clientRequest(read, identity)).toMatchObject({ failure: "unexpected" });
  });
});

describe("clientRequest reads retryAfterMs", () => {
  const retryOf = async () => {
    const r = await clientRequest(read, identity);
    return r.ok ? "ok" : "retryAfterMs" in r ? r.retryAfterMs : "absent";
  };

  it("from the envelope before the header", async () => {
    answer(envelope("rate_limited", { retry_after_ms: 1500 }), {
      status: 429,
      headers: { "Retry-After": "3" },
    });
    expect(await retryOf()).toBe(1500);
  });

  it.each([
    ["seconds", "3", 3000],
    ["zero seconds", "0", 0],
    ["a past HTTP-date", "Sun, 06 Nov 1994 08:49:37 GMT", 0],
    ["a past RFC 850 date", "Sunday, 06-Nov-94 08:49:37 GMT", 0],
    ["a past asctime date", "Sun Nov  6 08:49:37 1994", 0],
  ])("from the header in %s", async (_name, value, ms) => {
    answer(envelope("rate_limited"), { status: 429, headers: { "Retry-After": value } });
    expect(await retryOf()).toBe(ms);
  });

  it("from a future HTTP-date as the time left", async () => {
    const at = new Date(Date.now() + 60_000).toUTCString();
    answer(envelope("rate_limited"), { status: 429, headers: { "Retry-After": at } });
    const ms = await retryOf();
    expect(ms).toBeGreaterThan(55_000);
    expect(ms).toBeLessThanOrEqual(60_000);
  });

  it.each([
    ["an RFC 850 date", (d: Date) => rfc850(d)],
    ["an asctime date", (d: Date) => asctime(d)],
  ])("from a future %s as the time left", async (_name, form) => {
    // Truncated to the second, as the header's forms are.
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 + 60_000);
    answer(envelope("rate_limited"), { status: 429, headers: { "Retry-After": form(at) } });
    const ms = await retryOf();
    expect(ms).toBeGreaterThan(55_000);
    expect(ms).toBeLessThanOrEqual(60_000);
  });

  it.each([
    "soon",
    "-1",
    "1.5",
    "3, 5",
    "1994-11-06T08:49:37Z",
    "Mon, 06 Nov 1994 08:49:37 GMT",
    "Sunday, 31-Feb-94 08:49:37 GMT",
    "Sun, 06-Nov-94 08:49:37 GMT",
    "Sun Nov 06 08:49:37 1994 GMT",
    "Sun Nov  6 25:49:37 1994",
  ])("as absent for the header %s", async (value) => {
    answer(envelope("rate_limited"), { status: 429, headers: { "Retry-After": value } });
    expect(await retryOf()).toBe("absent");
  });

  it("as absent with no header", async () => {
    answer(envelope("rate_limited"), { status: 429 });
    expect(await retryOf()).toBe("absent");
  });

  it("on a refused code", async () => {
    answer(envelope("busy", { retry_after_ms: 1000 }), { status: 503 });
    expect(await clientRequest(read, identity)).toMatchObject({
      failure: "refused",
      retryAfterMs: 1000,
    });
  });

  it("on a proxy's page, from the header", async () => {
    answer("<html>Busy</html>", {
      status: 503,
      type: "text/html",
      headers: { "Retry-After": "3" },
      api: false,
    });
    expect(await clientRequest(read, identity)).toMatchObject({
      failure: "unexpected",
      status: 503,
      retryAfterMs: 3000,
    });
  });

  it("on a truncated refusal, from the header", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"code"'));
        controller.error(new TypeError("connection reset"));
      },
    });
    const headers = {
      "Content-Type": "application/json",
      "Wire-Version": WIRE,
      "Retry-After": "2",
    };
    configureClient({
      fetchFn: () => Promise.resolve(new Response(body, { status: 503, headers })),
    });
    expect(await clientRequest(read, identity)).toEqual({
      ok: false,
      failure: "truncated",
      status: 503,
      headers: expect.any(Headers),
      retryAfterMs: 2000,
      mayHaveRun: false,
    });
  });
});

describe("clientRequest and a refusal's body read", () => {
  it("is cancelled, sent, when the caller aborts during it", async () => {
    configureClient({
      fetchFn: (_input, init) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"code"'));
            const signal = init?.signal;
            signal?.addEventListener("abort", () => {
              controller.error(signal.reason);
            });
          },
        });
        const headers = { "Content-Type": "application/json", "Wire-Version": WIRE };
        return Promise.resolve(new Response(body, { status: 409, headers }));
      },
    });
    const caller = new AbortController();
    const pending = clientRequest(read, identity, { signal: caller.signal });
    await new Promise((resolve) => setTimeout(resolve, 20));
    caller.abort();
    expect(await pending).toEqual({
      ok: false,
      failure: "cancelled",
      status: 0,
      sent: true,
      mayHaveRun: false,
    });
  });
});

describe("clientRequest calls onAuthLost", () => {
  it.each([
    ["a listed code", "session_expired"],
    ["a refused code", "session_revoked"],
  ])("with %s in authLostCodes", async (_name, code) => {
    const onAuthLost = vi.fn();
    answer(
      envelope(code),
      { status: 401 },
      {
        onAuthLost,
        authLostCodes: ["session_expired", "session_revoked"],
      },
    );
    await clientRequest(read, identity);
    expect(onAuthLost).toHaveBeenCalledExactlyOnceWith(code);
  });

  it.each([
    ["a 401 whose code it does not list", envelope("bad_password"), {}],
    ["a bare 401", "", { type: null }],
    ["a 401 from a proxy", envelope("session_expired"), { api: false }],
  ] as const)("never on %s", async (_name, body, rest) => {
    const onAuthLost = vi.fn();
    answer(body, { status: 401, ...rest }, { onAuthLost, authLostCodes: ["session_expired"] });
    await clientRequest(read, identity);
    expect(onAuthLost).not.toHaveBeenCalled();
  });

  it("reporting a throw and keeping the result", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const thrown = new Error("hook failed");
    answer(
      envelope("session_expired"),
      { status: 401 },
      {
        onAuthLost: () => {
          throw thrown;
        },
        authLostCodes: ["session_expired"],
      },
    );
    expect(await clientRequest(read, identity)).toMatchObject({
      failure: "http",
      status: 401,
      code: "session_expired",
    });
    expect(error).toHaveBeenCalledWith("@cplieger/reactive: onAuthLost threw", thrown);
  });
});
