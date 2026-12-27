import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";

const WIRE = "3.4";
const OTHER = "4.0";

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

/** A fetchFn answering a fresh JSON 200 carrying `wire` as its Wire-Version (none when undefined). */
function answering(wire?: string): typeof fetch {
  return (_input: RequestInfo | URL, _init?: RequestInit) => {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (wire !== undefined) {
      headers.set("Wire-Version", wire);
    }
    return Promise.resolve(new Response('{"text":"x"}', { status: 200, headers }));
  };
}

const unexpected = (status: number) => ({ ok: false, failure: "unexpected", status });

describe("clientRequest and a redirect", () => {
  // vitest.config.ts's redirect fixture answers /__redirect/from/<id> with a 307 to to/<id>.
  async function redirected(method: "GET" | "POST") {
    const id = crypto.randomUUID();
    const hits = async () => (await fetch(`/__redirect/hits/${id}`)).json() as Promise<object>;
    configureClient({});
    const r = await clientRequest(
      {
        ...read,
        method,
        path: `/__redirect/from/${id}`,
        route: `${method} /__redirect/from/{id}`,
        ...(method === "POST" && { body: { kind: "json", value: { text: "x" } } }),
      },
      () => undefined,
    );
    return { r, hits: await hits() };
  }

  it("is unexpected, status 0, on a read, and nothing reaches its target", async () => {
    const { r, hits } = await redirected("GET");
    expect(r).toMatchObject(unexpected(0));
    expect(hits).toMatchObject({ from: 1, to: 0 });
  });

  it("is unexpected, status 0, on a write, and nothing reaches its target", async () => {
    const { r, hits } = await redirected("POST");
    expect(r).toMatchObject(unexpected(0));
    expect(hits).toMatchObject({ from: 1, to: 0 });
  });

  it("is unexpected, status 0, for a 3xx a runtime hands back unfiltered", async () => {
    const res = new Response(null, {
      status: 302,
      headers: { Location: "/login", "Wire-Version": WIRE },
    });
    configureClient({ fetchFn: () => Promise.resolve(res) });
    expect(await clientRequest(read, () => undefined)).toMatchObject(unexpected(0));
  });
});

describe("clientRequest and Wire-Version", () => {
  it.each([
    ["absent", undefined],
    ["malformed", "0123456789ABCDEF"],
    ["too short", "0123456789abcde"],
    ["doubled", `${WIRE}, ${WIRE}`],
  ])("answers unexpected with its status when the header is %s", async (_name, wire) => {
    const onWireChanged = vi.fn();
    configureClient({ fetchFn: answering(wire), onWireChanged });
    expect(await clientRequest(read, () => undefined)).toMatchObject(unexpected(200));
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("reads an answer under the bundle's version, without calling onWireChanged", async () => {
    const onWireChanged = vi.fn();
    configureClient({ fetchFn: answering(WIRE), onWireChanged });
    expect(await clientRequest(save, () => undefined)).not.toMatchObject({
      failure: "unexpected",
    });
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it.each(["3.5", "3.10"])(
    "takes the answers of a server that has only grown, to %s, and stays silent",
    async (wire) => {
      const onWireChanged = vi.fn();
      configureClient({ fetchFn: answering(wire), onWireChanged });
      for (const spec of [read, save]) {
        expect(await clientRequest(spec, () => undefined)).not.toMatchObject({
          failure: "unexpected",
        });
      }
      expect(onWireChanged).not.toHaveBeenCalled();
    },
  );

  it("reads a read's answer under another version", async () => {
    configureClient({ fetchFn: answering(OTHER), onWireChanged: () => {} });
    expect(await clientRequest(read, () => undefined)).not.toMatchObject({
      failure: "unexpected",
    });
  });

  it("answers unexpected to a write's answer under another version", async () => {
    configureClient({ fetchFn: answering(OTHER) });
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
  });

  it("sends and checks each spec's own wire version, two clients in one realm", async () => {
    const HOST = "6.1";
    const sent: (string | null)[] = [];
    const onWireChanged = vi.fn();
    configureClient({
      onWireChanged,
      fetchFn: (_u, init) => {
        const wire = new Headers(init?.headers).get("Wire-Version");
        sent.push(wire);
        return answering(wire ?? undefined)("");
      },
    });
    const host: EndpointSpec = { ...save, wire: HOST, operation: "host.save" };
    expect(await clientRequest(save, () => undefined)).toMatchObject({ ok: true });
    expect(await clientRequest(host, () => undefined)).toMatchObject({ ok: true });
    expect(sent).toEqual([WIRE, HOST]);
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("answers invalid, sending nothing, for a spec without a well-formed wire", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ fetchFn });
    for (const wire of ["0123456789ABCDEF", "0123456789abcde", "", undefined]) {
      const r = await clientRequest({ ...save, wire } as EndpointSpec, () => undefined);
      expect(r).toEqual({ ok: false, failure: "invalid", status: 0 });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("calls onWireChanged once per new version, on reads and writes", async () => {
    const third = "2.9";
    let wire = OTHER;
    const onWireChanged = vi.fn();
    configureClient({ fetchFn: (...a) => answering(wire)(...a), onWireChanged });
    await clientRequest(read, () => undefined);
    await clientRequest(save, () => undefined);
    wire = third;
    await clientRequest(save, () => undefined);
    wire = OTHER;
    await clientRequest(read, () => undefined);
    expect(onWireChanged.mock.calls).toEqual([
      [WIRE, OTHER],
      [WIRE, third],
    ]);
  });

  it("reports a throwing onWireChanged with console.error and keeps the result", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("boom");
    configureClient({
      fetchFn: answering(OTHER),
      onWireChanged: () => {
        throw boom;
      },
    });
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
    expect(error).toHaveBeenCalledWith(expect.any(String), boom);
  });
});

describe("clientRequest and a write's refusal under another version", () => {
  const envelope = (code: string) =>
    JSON.stringify({ code, message: "m", remediation: "r", request_id: "q" });
  const refusing =
    (status: number, body: string, wire: string): typeof fetch =>
    () =>
      Promise.resolve(
        new Response(body, {
          status,
          headers: { "Content-Type": "application/json", "Wire-Version": wire },
        }),
      );

  it("is http for a 409 wire_mismatch, refused before anything ran, and reports the version", async () => {
    const onWireChanged = vi.fn();
    configureClient({
      onWireChanged,
      fetchFn: refusing(409, envelope("wire_mismatch"), OTHER),
    });
    const r = await clientRequest({ ...save, codes: ["wire_mismatch"] }, () => undefined);
    expect(r).toMatchObject({
      ok: false,
      failure: "http",
      status: 409,
      code: "wire_mismatch",
      noEffect: true,
      preLookup: true,
    });
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith(WIRE, OTHER);
  });

  it.each([
    ["another code", 409, envelope("conflict"), OTHER],
    ["another status", 426, envelope("wire_mismatch"), OTHER],
    ["a malformed version", 409, envelope("wire_mismatch"), "FEDCBA9876543210"],
    ["a body that is not an envelope", 409, "<html></html>", OTHER],
  ])("is unexpected for %s", async (_name, status, body, wire) => {
    configureClient({ fetchFn: refusing(status, body, wire) });
    const r = await clientRequest({ ...save, codes: ["wire_mismatch"] }, () => undefined);
    expect(r).toMatchObject(unexpected(status));
  });
});

describe("clientRequest reads a write's 409 under another version once", () => {
  const head = { "Content-Type": "application/json", "Wire-Version": OTHER };
  const cut = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"code":"wire_'));
        c.error(new TypeError("cut"));
      },
    });

  it.each([
    [
      "another code",
      () =>
        new Response('{"code":"conflict","message":"m","remediation":"r","request_id":"q"}', {
          status: 409,
          headers: head,
        }),
    ],
    ["a malformed body", () => new Response('{"code":', { status: 409, headers: head })],
  ])("answers %s as unexpected, without throwing", async (_name, make) => {
    const res = make();
    const cancel = vi.spyOn(res.body as ReadableStream, "cancel");
    configureClient({ fetchFn: () => Promise.resolve(res) });
    const r = await clientRequest({ ...save, codes: ["wire_mismatch"] }, () => undefined);
    expect(r).toMatchObject(unexpected(409));
    expect(cancel).not.toHaveBeenCalled();
  });

  it("answers a cut body as truncated, without throwing", async () => {
    const res = new Response(cut(), { status: 409, headers: head });
    const cancel = vi.spyOn(res.body as ReadableStream, "cancel");
    configureClient({ fetchFn: () => Promise.resolve(res) });
    const r = await clientRequest({ ...save, codes: ["wire_mismatch"] }, () => undefined);
    expect(r).toMatchObject({ ok: false, failure: "truncated", status: 409 });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("answers a body aborted mid-read as cancelled, sent", async () => {
    const ac = new AbortController();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        stream = c;
        c.enqueue(new TextEncoder().encode('{"code":'));
      },
    });
    configureClient({
      // As a browser's fetch does, the abort errors the body being read.
      fetchFn: (_u, init) => {
        init?.signal?.addEventListener("abort", () => {
          stream.error(new DOMException("aborted", "AbortError"));
        });
        return Promise.resolve(new Response(body, { status: 409, headers: head }));
      },
    });
    const pending = clientRequest({ ...save, codes: ["wire_mismatch"] }, () => undefined, {
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 20);
    await expect(pending).resolves.toMatchObject({ ok: false, failure: "cancelled", sent: true });
  });
});

describe("clientRequest bounds an error body as it reads it", () => {
  const head = { "Content-Type": "application/json", "Wire-Version": WIRE };
  // httpwire's MAX_ENVELOPE_BYTES, 65,536, plus one.
  const OVER = 65_537;

  it("answers an error body over the budget as truncated, stopping the read", async () => {
    let pulled = 0;
    const chunk = new Uint8Array(1 << 16).fill(0x20);
    // Finite, so a read that ignores the budget ends rather than growing without bound.
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled > OVER + 16 * chunk.byteLength) {
          c.close();
          return;
        }
        pulled += chunk.byteLength;
        c.enqueue(chunk);
      },
    });
    configureClient({
      fetchFn: () => Promise.resolve(new Response(body, { status: 500, headers: head })),
    });
    const r = await clientRequest(save, () => undefined);
    expect(r).toMatchObject({ ok: false, failure: "truncated", status: 500 });
    expect(pulled).toBeLessThan(OVER + 4 * chunk.byteLength);
  });

  it("refuses a declared length over the budget before reading", async () => {
    const envelope = '{"code":"conflict","message":"m","remediation":"r","request_id":"q"}';
    const res = new Response(envelope, {
      status: 409,
      headers: { ...head, "Content-Length": String(OVER) },
    });
    configureClient({ fetchFn: () => Promise.resolve(res) });
    const r = await clientRequest({ ...save, codes: ["conflict"] }, () => undefined);
    expect(r).toMatchObject({ ok: false, failure: "truncated", status: 409 });
  });

  it("still reads an envelope within the budget", async () => {
    const body = JSON.stringify({
      code: "conflict",
      message: "m".repeat(4096),
      fields: Array.from({ length: 12 }, (_, i) => ({
        path: `/f${String(i)}`,
        code: "bad",
        message: "x".repeat(4096),
      })),
      remediation: "r",
      request_id: "q",
    });
    configureClient({
      fetchFn: () => Promise.resolve(new Response(body, { status: 409, headers: head })),
    });
    const r = await clientRequest({ ...save, codes: ["conflict"] }, () => undefined);
    expect(r).toMatchObject({ ok: false, failure: "http", code: "conflict" });
  });
});
