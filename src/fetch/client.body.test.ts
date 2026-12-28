import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ConditionalSpec,
  type EndpointSpec,
} from "./client.js";

const WIRE = "3.4";

afterEach(() => {
  _resetClientForTest();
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
  answers: { 200: { body: "json" }, 204: { body: "none" } },
  body: { kind: "json", value: { text: "x" } },
};
const file: EndpointSpec = {
  ...read,
  path: "/api/files/f1",
  operation: "files.read",
  route: "GET /api/files/{id}",
  answers: { 200: { body: "bytes", types: ["text/plain", "image/png"] } },
};
const conditional: ConditionalSpec = { ...read, method: "GET", ifNoneMatch: '"v1"' };

/** Configure a fetchFn answering `body` with `status`, `type` as Content-Type (none when null). */
function answer(body: BodyInit | null, status = 200, type: string | null = "application/json") {
  const headers = new Headers({ "Wire-Version": WIRE });
  if (type !== null) {
    headers.set("Content-Type", type);
  }
  // A string body would bring its own text/plain Content-Type.
  const payload = typeof body === "string" ? new TextEncoder().encode(body) : body;
  configureClient({
    fetchFn: () => Promise.resolve(new Response(payload, { status, headers })),
  });
}

const identity = (v: unknown) => v;
const failed = (failure: string, status: number) => ({ ok: false, failure, status });

describe("clientRequest reads a JSON answer", () => {
  it("through decode, with the parsed value and the status", async () => {
    answer('{"text":"x"}');
    const decode = vi.fn((v: unknown, status: number) => ({ v, status }));
    const r = await clientRequest(read, decode);
    expect(r).toMatchObject({ ok: true, status: 200, data: { v: { text: "x" }, status: 200 } });
    expect(r.ok && r.headers.get("Wire-Version")).toBe(WIRE);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it.each(["application/json; charset=utf-8", "Application/JSON", "application/json ;x=y"])(
    "labelled %s",
    async (type) => {
      answer("[1]", 200, type);
      expect(await clientRequest(read, identity)).toMatchObject({ ok: true, data: [1] });
    },
  );

  it.each([
    ["labelled text/html", "<html>Sign in</html>", "text/html"],
    ["with no media type", "{}", null],
    ["labelled application/jsonx", "{}", "application/jsonx"],
    ["empty", "", "application/json"],
    ["not JSON", "{", "application/json"],
  ])("as decode when %s", async (_name, body, type) => {
    answer(body, 200, type);
    expect(await clientRequest(read, identity)).toMatchObject(failed("decode", 200));
  });

  it("as decode when its bytes are not UTF-8", async () => {
    answer(new Uint8Array([0x22, 0xff, 0x22]));
    expect(await clientRequest(read, identity)).toMatchObject(failed("decode", 200));
  });

  it("as decode when decode throws", async () => {
    answer("{}");
    const r = await clientRequest(read, () => {
      throw new TypeError("bad shape");
    });
    expect(r).toMatchObject(failed("decode", 200));
  });

  it.each(["9007199254740993", "1.00000000000000001", "1e400", "-9007199254740992", "1e16"])(
    "as decode for the number %s",
    async (n) => {
      answer(`{"n":${n}}`);
      expect(await clientRequest(read, identity)).toMatchObject(failed("decode", 200));
    },
  );

  it.each([
    ["9007199254740991", 9007199254740991],
    ["-9007199254740991", -9007199254740991],
    ["1.0", 1],
    ["1e2", 100],
    ["150E-1", 15],
    ["0.5", 0.5],
    ["-0", -0],
    ["0e30", 0],
  ])("keeping the number %s", async (n, want) => {
    answer(`[${n}]`);
    expect(await clientRequest(read, identity)).toMatchObject({ ok: true, data: [want] });
  });

  it.each([
    ["at the top", '{"a":1,"a":1}'],
    ["in a nested object", '{"x":[{"b":1,"c":2,"b":3}]}'],
    ["under an escaped spelling", '{"a":1,"\\u0061":2}'],
    ["with whitespace between its tokens", '{ "a" : 1 ,\n "a" : 2 }'],
  ])("as decode when an object names a member twice %s", async (_name, body) => {
    answer(body);
    expect(await clientRequest(read, identity)).toMatchObject(failed("decode", 200));
  });

  it("keeping one name in sibling objects and as a string value", async () => {
    const body = '{"a":"a","x":{"a":1},"y":[{"a":2},{"a":"\\"a\\":"}]}';
    answer(body);
    expect(await clientRequest(read, identity)).toMatchObject({ ok: true, data: JSON.parse(body) });
  });
});

describe("clientRequest reads a none answer", () => {
  it("as undefined when empty, without calling decode", async () => {
    answer(null, 204, null);
    const decode = vi.fn();
    const r = await clientRequest(save, decode);
    expect(r).toEqual({ ok: true, status: 204, data: undefined, headers: expect.any(Headers) });
    expect(decode).not.toHaveBeenCalled();
  });

  it("as decode when it has a body", async () => {
    answer("{}", 200, "application/json");
    const spec = { ...save, answers: { 200: { body: "none" } } } as const;
    expect(await clientRequest(spec, identity)).toMatchObject(failed("decode", 200));
  });
});

describe("clientRequest reads a bytes answer", () => {
  it("as a Blob of its bytes through decode", async () => {
    answer(new Uint8Array([1, 2, 3]), 200, "image/png");
    const decode = vi.fn((v: unknown) => v);
    const r = await clientRequest(file, decode);
    expect(r.ok).toBe(true);
    const blob = r.ok ? (r.data as Blob) : undefined;
    expect(blob).toBeInstanceOf(Blob);
    expect([...new Uint8Array(await (blob as Blob).arrayBuffer())]).toEqual([1, 2, 3]);
    expect(decode).toHaveBeenCalledWith(blob, 200);
  });

  it("labelled with parameters and another case", async () => {
    answer("hi", 200, "Text/Plain; charset=utf-8");
    expect(await clientRequest(file, identity)).toMatchObject({ ok: true, status: 200 });
  });

  it("of zero bytes", async () => {
    answer("", 200, "text/plain");
    const r = await clientRequest(file, identity);
    expect(r.ok && (r.data as Blob).size).toBe(0);
  });

  it.each([
    ["in another media type", "text/html"],
    ["with no media type", null],
  ])("as decode %s", async (_name, type) => {
    answer("<html></html>", 200, type);
    expect(await clientRequest(file, identity)).toMatchObject(failed("decode", 200));
  });
});

describe("clientRequest says what of an answer did not fit", () => {
  const thrower = (thrown: unknown) => () => {
    throw thrown;
  };
  const none = { ...save, answers: { 200: { body: "none" } } } as const;
  const NOT_JSON = "not JSON, a member named twice, or a number JavaScript cannot hold";

  it.each<[string, EndpointSpec, BodyInit | null, number, string | null, () => unknown, string]>([
    [
      "decode's own words",
      read,
      "{}",
      200,
      "application/json",
      thrower(new TypeError("items[2].name: not a string")),
      "items[2].name: not a string",
    ],
    ["a string decode threw", read, "{}", 200, "application/json", thrower("no id"), "no id"],
    [
      "nothing from an object decode threw",
      read,
      "{}",
      200,
      "application/json",
      thrower({ id: 1 }),
      "unknown error",
    ],
    [
      "no word of a body that is not JSON",
      read,
      "s3cret",
      200,
      "application/json",
      vi.fn(),
      NOT_JSON,
    ],
    [
      "an error whose message throws",
      read,
      "{}",
      200,
      "application/json",
      thrower(Object.defineProperty(new Error(), "message", { get: thrower(1) })),
      "unknown error",
    ],
    [
      "an error without a message",
      read,
      "{}",
      200,
      "application/json",
      thrower(new Error()),
      "unknown error",
    ],
    ["a member named twice", read, '{"a":1,"a":2}', 200, "application/json", vi.fn(), NOT_JSON],
    [
      "another media type",
      read,
      "<html>",
      200,
      "text/html",
      vi.fn(),
      "answered text/html, not application/json",
    ],
    [
      "no media type",
      file,
      "x",
      200,
      null,
      vi.fn(),
      "answered no media type, not text/plain or image/png",
    ],
    [
      "an undeclared status",
      save,
      "{}",
      202,
      "application/json",
      vi.fn(),
      "status 202 is not declared",
    ],
    ["a 304 nobody asked for", read, null, 304, null, vi.fn(), "status 304 is not declared"],
    [
      "a body where none is declared",
      none,
      "{}",
      200,
      "application/json",
      vi.fn(),
      "a body, where none is declared",
    ],
  ])("%s", async (_name, spec, body, status, type, decode, reason) => {
    answer(body, status, type);
    expect(await clientRequest(spec, decode)).toEqual({
      ok: false,
      failure: "decode",
      status,
      headers: expect.any(Headers),
      reason,
      mayHaveRun: spec.method !== "GET",
    });
  });
});

describe("clientRequest and an undeclared status", () => {
  it("answers a 304 to a conditional GET as notModified", async () => {
    answer(null, 304, null);
    const r = await clientRequest(conditional, identity);
    expect(r).toMatchObject({ ok: true, status: 304, notModified: true });
    expect(r.ok && r.headers.get("Wire-Version")).toBe(WIRE);
  });

  it.each([
    ["a read sent without If-None-Match", read],
    ["a write", save],
  ])("answers a 304 to %s as decode", async (_name, spec) => {
    answer(null, 304, null);
    expect(await clientRequest(spec, identity)).toMatchObject(failed("decode", 304));
  });

  it.each([202, 300])("answers a %i as decode", async (status) => {
    answer("{}", status);
    expect(await clientRequest(save, identity)).toMatchObject(failed("decode", status));
  });

  it("answers a 4xx or 5xx that is no envelope as unexpected", async () => {
    answer("<html>Bad gateway</html>", 502, "text/html");
    expect(await clientRequest(read, identity)).toMatchObject(failed("unexpected", 502));
  });
});

describe("clientRequest and a failing body read", () => {
  /** A fetchFn answering a 200 whose body sends `{"a"` and then waits; `cut` errors it at once. */
  function stalled(cut: boolean): typeof fetch {
    return (_input, init) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"a"'));
          if (cut) {
            controller.error(new TypeError("connection reset"));
          }
          const signal = init?.signal;
          signal?.addEventListener("abort", () => {
            controller.error(signal.reason);
          });
        },
      });
      const headers = { "Content-Type": "application/json", "Wire-Version": WIRE };
      return Promise.resolve(new Response(body, { status: 200, headers }));
    };
  }

  it("is truncated with its status and headers when the read fails", async () => {
    configureClient({ fetchFn: stalled(true) });
    const r = await clientRequest(read, identity);
    expect(r).toMatchObject(failed("truncated", 200));
    expect(r.ok === false && "headers" in r && r.headers?.get("Wire-Version")).toBe(WIRE);
  });

  it("is cancelled, sent, when the caller aborts during the read", async () => {
    configureClient({ fetchFn: stalled(false) });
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

  it("is timeout, sent, when the call's timeout fires during the read", async () => {
    configureClient({ fetchFn: stalled(false) });
    const r = await clientRequest(read, identity, { timeoutMs: 30 });
    expect(r).toEqual({ ok: false, failure: "timeout", status: 0, sent: true, mayHaveRun: false });
  });
});
