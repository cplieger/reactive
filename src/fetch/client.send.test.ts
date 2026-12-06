import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";
import { API_TIMEOUT_MS } from "./timeout.js";

const WIRE = "0123456789abcdef";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const read: EndpointSpec = {
  method: "GET",
  path: "/api/notes/n1",
  operation: "notes.read",
  route: "GET /api/notes/{id}",
  answers: { 200: { body: "json" } },
  codes: [],
  noEffect: [],
  preLookup: [],
};
const save: EndpointSpec = {
  ...read,
  method: "PUT",
  operation: "notes.save",
  route: "PUT /api/notes/{id}",
  body: { kind: "json", value: { text: "x" } },
};

/** A fetch that never answers: it rejects with the signal's reason once the signal aborts. */
function hanging(): typeof fetch {
  return (_input, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
    });
}

const noAnswer = (failure: string, sent: boolean) => ({ ok: false, failure, status: 0, sent });

describe("clientRequest sends", () => {
  it("the prepared request with its signal", async () => {
    const fetchFn = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("offline")));
    configureClient({ wireVersion: WIRE, fetchFn });
    await clientRequest(save, () => undefined);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(new URL("/api/notes/n1", location.href).href);
    expect(init?.method).toBe("PUT");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(new Headers(init?.headers).get("Wire-Version")).toBe(WIRE);
  });

  it("through the global fetch when no fetchFn is configured", async () => {
    const global = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("offline")));
    vi.stubGlobal("fetch", global);
    configureClient({ wireVersion: WIRE });
    expect(await clientRequest(read, () => undefined)).toEqual(noAnswer("network", true));
    expect(global).toHaveBeenCalledTimes(1);
  });

  it("with the default timeout when the call names none", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    configureClient({ wireVersion: WIRE, fetchFn: () => Promise.reject(new TypeError("x")) });
    await clientRequest(read, () => undefined);
    expect(timeout).toHaveBeenCalledWith(API_TIMEOUT_MS);
    await clientRequest(read, () => undefined, { timeoutMs: 1234 });
    expect(timeout).toHaveBeenLastCalledWith(1234);
  });
});

describe("clientRequest without an answer", () => {
  it("is network, sent, when fetch rejects", async () => {
    configureClient({ wireVersion: WIRE, fetchFn: () => Promise.reject(new TypeError("reset")) });
    expect(await clientRequest(save, () => undefined)).toEqual(noAnswer("network", true));
  });

  it("is network, sent, when fetchFn throws", async () => {
    configureClient({
      wireVersion: WIRE,
      fetchFn: () => {
        throw new Error("boom");
      },
    });
    expect(await clientRequest(read, () => undefined)).toEqual(noAnswer("network", true));
  });

  it("is cancelled, not sent, for a signal already aborted", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ wireVersion: WIRE, fetchFn });
    const signal = AbortSignal.abort();
    expect(await clientRequest(save, () => undefined, { signal })).toEqual(
      noAnswer("cancelled", false),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is timeout, not sent, for a timeout of zero", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ wireVersion: WIRE, fetchFn });
    expect(await clientRequest(read, () => undefined, { timeoutMs: 0 })).toEqual(
      noAnswer("timeout", false),
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is cancelled, not sent, for an aborted signal and a timeout of zero", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ wireVersion: WIRE, fetchFn });
    const r = await clientRequest(read, () => undefined, {
      signal: AbortSignal.abort(),
      timeoutMs: 0,
    });
    expect(r).toEqual(noAnswer("cancelled", false));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is timeout, sent, when its timeout fires first", async () => {
    configureClient({ wireVersion: WIRE, fetchFn: hanging() });
    expect(await clientRequest(save, () => undefined, { timeoutMs: 20 })).toEqual(
      noAnswer("timeout", true),
    );
  });

  it("is cancelled, sent, when the caller aborts first", async () => {
    configureClient({ wireVersion: WIRE, fetchFn: hanging() });
    const ctl = new AbortController();
    const pending = clientRequest(save, () => undefined, { signal: ctl.signal, timeoutMs: 60_000 });
    ctl.abort();
    expect(await pending).toEqual(noAnswer("cancelled", true));
  });

  it("stays timeout when the caller aborts after the timeout fired", async () => {
    const ctl = new AbortController();
    configureClient({
      wireVersion: WIRE,
      fetchFn: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            ctl.abort();
            reject(new TypeError("late"));
          });
        }),
    });
    expect(
      await clientRequest(read, () => undefined, { signal: ctl.signal, timeoutMs: 20 }),
    ).toEqual(noAnswer("timeout", true));
  });
});

describe("clientRequest with an answer", () => {
  it("is unexpected with its status for an answer without Wire-Version, its body released", async () => {
    let released = false;
    const body = new ReadableStream({
      cancel() {
        released = true;
      },
    });
    const res = new Response(body, { status: 200, headers: { "Content-Type": "text/html" } });
    configureClient({ wireVersion: WIRE, fetchFn: () => Promise.resolve(res) });
    const r = await clientRequest(read, () => undefined);
    expect(r).toMatchObject({ ok: false, failure: "unexpected", status: 200 });
    expect(released).toBe(true);
  });

  it("is unexpected, status 0, when fetchFn resolves to something not a Response", async () => {
    configureClient({
      wireVersion: WIRE,
      fetchFn: () => Promise.resolve({ status: 200 } as Response),
    });
    expect(await clientRequest(read, () => undefined)).toMatchObject({
      ok: false,
      failure: "unexpected",
      status: 0,
    });
  });
});
