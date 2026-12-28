import { PASSIVE_HEADER } from "@cplieger/httpwire";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  prepare,
  type ClientOpts,
  type ConditionalSpec,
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
  codes: ["not_found"],
  noEffect: [],
  preLookup: [],
};
const save: EndpointSpec = {
  method: "PUT",
  wire: WIRE,
  path: "/api/notes/n1",
  operation: "notes.save",
  route: "PUT /api/notes/{id}",
  headers: { "If-Match": '"0123456789abcdef.7"' },
  body: { kind: "json", value: { text: "second" } },
  answers: { 200: { body: "json" } },
  codes: ["stale_version"],
  noEffect: ["stale_version"],
  preLookup: [],
};
const tagged: EndpointSpec = { ...save, replay: { tag: true } };
const register: EndpointSpec = {
  method: "POST",
  wire: WIRE,
  path: "/api/users",
  operation: "users.register",
  route: "POST /api/users",
  body: { kind: "json", value: { name: "ada" } },
  answers: { 201: { body: "json" }, 200: { body: "json" } },
  codes: ["idempotency_in_flight"],
  noEffect: ["idempotency_in_flight"],
  preLookup: [],
  replay: { windowMs: 90_000 },
};
const cover: ConditionalSpec = {
  method: "GET",
  wire: WIRE,
  path: "/api/files/f1?size=small",
  operation: "files.read",
  route: "GET /api/files/{id}",
  answers: { 200: { body: "bytes", types: ["image/png"] } },
  ifNoneMatch: '"v1"',
  codes: [],
  noEffect: [],
  preLookup: [],
};
const upload: EndpointSpec = {
  method: "PUT",
  wire: WIRE,
  path: "/api/files/f1",
  operation: "files.put",
  route: "PUT /api/files/{id}",
  body: { kind: "bytes", value: new Blob(["x"]), type: "text/plain" },
  answers: { 204: { body: "none" } },
  codes: [],
  noEffect: [],
  preLookup: [],
};

const ok = (spec: EndpointSpec | ConditionalSpec, opts?: ClientOpts) => {
  const p = prepare(spec, opts);
  if (p === undefined) {
    throw new Error("prepare refused a valid spec");
  }
  return p;
};
const headersOf = (spec: EndpointSpec | ConditionalSpec, opts?: ClientOpts) =>
  Object.fromEntries(new Headers(ok(spec, opts).init.headers).entries());

describe("prepare builds", () => {
  it("every request same-origin, uncached, with redirects stopped", () => {
    const { url, init, write } = ok(read);
    expect(url).toBe(new URL("/api/notes/n1", location.href).href);
    expect(write).toBe(false);
    expect({ ...init, headers: undefined }).toEqual({
      method: "GET",
      headers: undefined,
      body: null,
      mode: "same-origin",
      cache: "no-store",
      redirect: "manual",
      credentials: "same-origin",
    });
    expect(Object.getPrototypeOf(init)).toBeNull();
    expect(headersOf(read)).toEqual({ accept: "application/json" });
  });

  it("a write with its row headers, JSON body and wire version", () => {
    const { init, write } = ok(save);
    expect(write).toBe(true);
    expect(init.body).toBe('{"text":"second"}');
    expect(headersOf(save)).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "if-match": '"0123456789abcdef.7"',
      "wire-version": WIRE,
    });
  });

  it("a write under a key with a new key each time, and the expected account as an sf-string", () => {
    const sent = headersOf(register, { expect: "AAAAAAAAAAAAAAAAAAAAAA" });
    expect(sent).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "wire-version": WIRE,
      "idempotency-key": expect.stringMatching(/^"[A-Za-z0-9_-]{22,255}"$/),
      "account-expect": '"AAAAAAAAAAAAAAAAAAAAAA"',
    });
    expect(headersOf(register)["idempotency-key"]).not.toBe(sent["idempotency-key"]);
    expect(headersOf(read, { expect: "" })["account-expect"]).toBe('""');
    expect(headersOf(read, { expect: 'a"b\\c' })["account-expect"]).toBe('"a\\"b\\\\c"');
  });

  it("a conditional GET's validator, the query kept", () => {
    const { url } = ok(cover);
    expect(new URL(url).search).toBe("?size=small");
    expect(headersOf(cover)).toEqual({
      accept: "image/png, application/json",
      "if-none-match": '"v1"',
    });
  });

  it("a bytes body with its declared type", () => {
    const { init } = ok(upload);
    expect(init.body).toBeInstanceOf(Blob);
    expect(headersOf(upload)["content-type"]).toBe("text/plain");
  });

  it("an Accept naming each declared media type and the error envelope's", () => {
    const answers = {
      200: { body: "bytes", types: ["text/csv", "application/json"] },
      206: { body: "bytes", types: ["text/csv"] },
      204: { body: "none" },
    } as const;
    expect(headersOf({ ...read, answers })["accept"]).toBe("text/csv, application/json");
    expect(headersOf(upload)["accept"]).toBe("application/json");
  });

  it("a timeout of zero, which answers before any send", () => {
    expect(ok(read, { timeoutMs: 0 }).timeoutMs).toBe(0);
  });

  it("a HEAD against its GET row's route", () => {
    expect(ok({ ...read, method: "HEAD", answers: { 200: { body: "none" } } }).write).toBe(false);
  });

  it("routes in ServeMux syntax", () => {
    const at = (route: string, path: string) =>
      prepare({ ...read, route, path }, undefined) !== undefined;
    expect(at("GET /api/files/{path...}", "/api/files/a/b")).toBe(true);
    expect(at("GET /api/files/{path...}", "/api/files/")).toBe(true);
    expect(at("GET /api/files/{path...}", "/api/files")).toBe(false);
    expect(at("GET /api/{$}", "/api/")).toBe(true);
    expect(at("GET /api/{$}", "/api/x")).toBe(false);
    expect(at("GET /api/caf\u00e9", "/api/caf%C3%A9")).toBe(true);
    expect(at("GET /api/caf%C3%A9", "/api/caf%C3%A9")).toBe(true);
    expect(at("GET /api/caf%C3%A9", "/api/caf%c3%a9")).toBe(true);
    expect(at("GET /api/a%2Fb", "/api/a%2Fb")).toBe(true);
    expect(at("GET /api/a%2Fb", "/api/a/b")).toBe(false);
    expect(at("GET /api/caf%zz", "/api/caf%zz")).toBe(false);
    expect(at("GET /api/notes/{id}", "/api/notes/")).toBe(false);
    expect(at("GET /api/notes/{id}", "/api/notes/n1/x")).toBe(false);
    expect(at("GET /api/notes/{id}", "/api/%zz/n1")).toBe(false);
    expect(at("GET /api/notes/{id}", "/api/notes/%2e%2e/n1")).toBe(false);
  });
});

describe("prepare refuses, so nothing is sent,", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  const cases: [string, EndpointSpec | ConditionalSpec, ClientOpts?][] = [
    ["a path on another origin", { ...read, path: "//other.invalid/api/notes/n1" }],
    ["a URL on another origin", { ...read, path: "https://other.invalid/api/notes/n1" }],
    ["a path with userinfo", { ...read, path: `//user:pass@${location.host}/api/notes/n1` }],
    ["a same-origin URL", { ...read, path: `${location.origin}/api/notes/n1` }],
    ["a same-origin scheme-relative path", { ...read, path: `//${location.host}/api/notes/n1` }],
    ["a backslash authority", { ...read, path: `/\\${location.host}/api/notes/n1` }],
    ["a relative path", { ...read, path: "api/notes/n1" }],
    ["a tab before an authority", { ...read, path: `/\t/${location.host}/api/notes/n1` }],
    ["a newline before an authority", { ...read, path: `/\n/${location.host}/api/notes/n1` }],
    ["a carriage return in the path", { ...read, path: "/api/notes/n\r1" }],
    ["swapped routes", { ...read, route: "GET /api/events/wait" }],
    ["a dot-segment path resolving to another row", { ...read, path: "/api/notes/../events/n1" }],
    ["a route on another method", { ...read, route: "POST /api/notes/{id}" }],
    ["a GET against a HEAD route", { ...read, route: "HEAD /api/notes/{id}" }],
    ["a route without a method", { ...read, route: "/api/notes/{id}" }],
    ["a route without a path", { ...read, route: "GET api/notes/{id}" }],
    ["an unknown method", { ...read, method: "OPTIONS" as "GET" }],
    ["a body that cannot serialize", { ...save, body: { kind: "json", value: cyclic } }],
    ["a body serializing to nothing", { ...save, body: { kind: "json", value: undefined } }],
    ["a bigint body", { ...save, body: { kind: "json", value: 1n } }],
    [
      "a bytes body that is not a Blob",
      { ...upload, body: { kind: "bytes", value: "x" as never, type: "text/plain" } },
    ],
    [
      "a bytes body without a type",
      { ...upload, body: { kind: "bytes", value: new Blob(["x"]), type: "" } },
    ],
    ["a body of an unknown kind", { ...save, body: { kind: "form", value: {} } as never }],
    ["a body on a GET", { ...read, body: { kind: "json", value: {} } }],
    ["a header value Headers refuses", { ...save, headers: { "If-Match": '"a"\n"b"' } }],
    ["a header name Headers refuses", { ...save, headers: { "If Match": '"a"' } }],
    ["a header value that is not a string", { ...save, headers: { "If-Match": 7 as never } }],
    [
      "a row header named twice in any case",
      { ...save, headers: { "If-Match": '"a"', "if-match": '"a"' } },
    ],
    ...[
      "Content-Type",
      "If-None-Match",
      "Idempotency-Key",
      "Wire-Version",
      "Wire-Passive",
      "wire-PASSIVE",
      "Account-Expect",
      "Authorization",
      "Proxy-Authorization",
      "cookie",
    ].map((name): [string, EndpointSpec] => [
      `a row header named ${name}`,
      { ...save, headers: { [name]: "x" } },
    ]),
    ["ifNoneMatch on a PUT", { ...save, ifNoneMatch: '"v1"' } as never],
    ["an ifNoneMatch that is not a string", { ...cover, ifNoneMatch: 1 as never }],
    ["setsAccount with replay", { ...register, setsAccount: true }],
    ["setsAccount that is not true", { ...save, setsAccount: 1 as never }],
    ["replay with ifNoneMatch", { ...register, ifNoneMatch: '"v1"' } as never],
    ["replay with a bytes body", { ...register, body: upload.body! }],
    [
      "replay with a bytes answer",
      { ...register, answers: { 201: { body: "bytes", types: ["text/plain"] } } },
    ],
    ["replay on a GET", { ...read, replay: { windowMs: 90_000 } }],
    ["replay on a HEAD", { ...read, method: "HEAD", replay: { windowMs: 90_000 } }],
    ["replay without a window", { ...register, replay: {} as never }],
    ["replay by a tag on a POST", { ...tagged, method: "POST", route: "POST /api/notes/{id}" }],
    [
      "replay by a tag with a body of bytes",
      { ...tagged, body: { kind: "bytes", value: new Blob(["a"]), type: "image/png" } },
    ],
    [
      "replay by a tag on a DELETE that does not say what gone is",
      { ...tagged, method: "DELETE", route: "DELETE /api/notes/{id}" },
    ],
    ["replay by a tag without If-Match", { ...tagged, headers: {} }],
    ["replay by any tag", { ...tagged, headers: { "If-Match": "*" } }],
    ["replay by a weak tag", { ...tagged, headers: { "If-Match": 'W/"a"' } }],
    ["replay by one of two tags", { ...tagged, headers: { "If-Match": '"a", "b"' } }],
    ["replay by two headers", { ...tagged, headers: { "If-Match": '"a"', "if-match": '"b"' } }],
    ["replay by a tag and a window", { ...tagged, replay: { tag: true, windowMs: 1 } as never }],
    ["replay by a tag that is not true", { ...tagged, replay: { tag: "yes" } as never }],
    ["replay by a tag with setsAccount", { ...tagged, setsAccount: true }],
    ["a code for gone on a PUT", { ...tagged, replay: { tag: true, gone: "stale_version" } }],
    [
      "a code for gone that the call does not have",
      {
        ...tagged,
        method: "DELETE",
        route: "DELETE /api/notes/{id}",
        answers: { 204: { body: "none" } },
        replay: { tag: true, gone: "no" },
      },
    ],
    [
      "a code for gone on a call that always answers a body",
      {
        ...tagged,
        method: "DELETE",
        route: "DELETE /api/notes/{id}",
        replay: { tag: true, gone: "stale_version" },
      },
    ],
    [
      "a code for gone beside a window",
      { ...register, replay: { windowMs: 1, gone: "x" } as never },
    ],
    ["replay with an endless window", { ...register, replay: { windowMs: Infinity } }],
    [
      "an answer status outside 2xx",
      { ...read, answers: { 200: { body: "json" }, 304: { body: "none" } } },
    ],
    ["an answer of an unknown shape", { ...read, answers: { 200: { body: "text" } as never } }],
    ["a bytes answer without types", { ...read, answers: { 200: { body: "bytes" } as never } }],
    ["codes that are not strings", { ...read, codes: [1] as never }],
    ["a missing noEffect", { ...read, noEffect: undefined as never }],
    ["an expected account outside printable ASCII", read, { expect: "caf\u00e9" }],
    ["an expected account that is not a string", read, { expect: null as never }],
    ["a signal that is not an AbortSignal", read, { signal: {} as never }],
    ["a negative timeout", read, { timeoutMs: -1 }],
    ["a row Accept header", { ...read, headers: { Accept: "text/html" } }],
    ["a fractional timeout", read, { timeoutMs: 1.5 }],
    ["an onAgain that is no function", tagged, { onAgain: 1 as never }],
    ["a spec that is not an object", null as never],
    ["options that are not an object", read, 1 as never],
  ];

  it.each(cases)("%s", (_, spec, opts) => {
    expect(prepare(spec, opts)).toBeUndefined();
  });
});

describe("prepare takes", () => {
  it("a write that is known again by its tag, whatever the case of the header", () => {
    expect(prepare(tagged, undefined)).toBeDefined();
    expect(prepare({ ...tagged, headers: { "if-match": '"a"' } }, undefined)).toBeDefined();
    const { body: _, ...rest } = tagged;
    const remove: EndpointSpec = {
      ...rest,
      method: "DELETE",
      route: "DELETE /api/notes/{id}",
      answers: { 204: { body: "none" } },
      codes: ["note_missing", "stale_version"],
      replay: { tag: true, gone: "note_missing" },
    };
    expect(prepare(remove, undefined)).toBeDefined();
  });
});

describe("prepare reads", () => {
  it("only the spec's own properties, each once", () => {
    const proto = Object.create(save) as EndpointSpec;
    expect(prepare(proto, undefined)).toBeUndefined();
    let reads = 0;
    const spec = {
      ...read,
      get path() {
        reads++;
        return "/api/notes/n1";
      },
    };
    expect(prepare(spec, undefined)).toBeDefined();
    expect(reads).toBe(1);
  });

  it("only the options' own properties", () => {
    const opts = Object.create({ expect: "ada" }) as ClientOpts;
    expect(headersOf(read, opts)).not.toHaveProperty("account-expect");
  });

  it("no inherited property when the options are omitted", () => {
    Object.defineProperty(Object.prototype, "expect", { value: "ada", configurable: true });
    try {
      expect(headersOf(read)).not.toHaveProperty("account-expect");
    } finally {
      delete (Object.prototype as { expect?: unknown }).expect;
    }
  });
});

describe("clientRequest", () => {
  it("sends nothing for a spec rule 1 refuses", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ fetchFn });
    const r = await clientRequest({ ...register, path: "//elsewhere" }, () => undefined);
    expect(r).toEqual({ ok: false, failure: "invalid", status: 0, mayHaveRun: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("passive", () => {
  it("sends the header httpwire names, as ?1, on a read that asks for it", () => {
    expect(PASSIVE_HEADER).toBe("Wire-Passive");
    expect(headersOf(read, { passive: true })["wire-passive"]).toBe("?1");
    expect(headersOf({ ...read, method: "HEAD" }, { passive: true })["wire-passive"]).toBe("?1");
  });

  it("sends no mark on a read that leaves it out", () => {
    expect(headersOf(read)).not.toHaveProperty("wire-passive");
  });

  it("refuses it on a write, since a write is the person's own act", () => {
    expect(prepare(save, { passive: true })).toBeUndefined();
  });

  it("refuses any value but true", () => {
    expect(prepare(read, { passive: false } as never)).toBeUndefined();
    expect(prepare(read, { passive: "?1" } as never)).toBeUndefined();
  });

  it("sends a marked read marked, a plain write unmarked, and no marked write", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204, headers: { "Wire-Version": WIRE } }));
    configureClient({ fetchFn });
    await clientRequest(read, () => undefined, { passive: true });
    await clientRequest(save, () => undefined, {});
    await expect(clientRequest(save, () => undefined, { passive: true })).resolves.toEqual({
      ok: false,
      failure: "invalid",
      status: 0,
      mayHaveRun: false,
    });
    const sent = fetchFn.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get(PASSIVE_HEADER),
    );
    expect(sent).toEqual(["?1", null]);
  });
});

describe("keepalive", () => {
  /** A JSON body whose serialized form is `bytes` bytes of UTF-8: a string of `ch`, quoted. */
  const jsonOf = (bytes: number, ch = "x"): EndpointSpec => ({
    ...save,
    body: { kind: "json", value: ch.repeat((bytes - 2) / new TextEncoder().encode(ch).length) },
  });
  const blobOf = (bytes: number): EndpointSpec => ({
    ...upload,
    body: { kind: "bytes", value: new Blob([new Uint8Array(bytes)]), type: "image/png" },
  });
  const answered = () =>
    vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 204, headers: { "Wire-Version": WIRE } }));

  it("is passed to fetch when the options ask for it", async () => {
    const fetchFn = answered();
    configureClient({ fetchFn });
    await clientRequest(save, () => undefined, { keepalive: true });
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0]?.[1]?.keepalive).toBe(true);
  });

  it("is not passed to fetch when the options leave it out", async () => {
    const fetchFn = answered();
    configureClient({ fetchFn });
    await clientRequest(save, () => undefined, {});
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0]?.[1]).not.toHaveProperty("keepalive");
  });

  it("allows a body of exactly 64 KiB", () => {
    expect(ok(jsonOf(65_536), { keepalive: true }).init.keepalive).toBe(true);
    expect(ok(jsonOf(65_536, "\u00e9"), { keepalive: true }).init.keepalive).toBe(true);
    expect(ok(blobOf(65_536), { keepalive: true }).init.keepalive).toBe(true);
  });

  it("refuses a body over 64 KiB, counted in bytes", () => {
    expect(prepare(jsonOf(65_537), { keepalive: true })).toBeUndefined();
    // 65,538 bytes in 32,770 characters.
    expect(prepare(jsonOf(65_538, "\u00e9"), { keepalive: true })).toBeUndefined();
    expect(prepare(blobOf(65_537), { keepalive: true })).toBeUndefined();
  });

  it("leaves a large body alone without it", () => {
    expect(ok(jsonOf(65_538)).init.body).toHaveLength(65_538);
    expect(ok(blobOf(65_537)).init.body).toBeInstanceOf(Blob);
  });

  it("refuses a value other than true", () => {
    expect(prepare(save, { keepalive: false } as unknown as ClientOpts)).toBeUndefined();
    expect(prepare(save, { keepalive: 1 } as unknown as ClientOpts)).toBeUndefined();
  });

  it("sends nothing for a body over 64 KiB", async () => {
    const fetchFn = answered();
    configureClient({ fetchFn });
    const r = await clientRequest(blobOf(65_537), () => undefined, { keepalive: true });
    expect(r).toEqual({ ok: false, failure: "invalid", status: 0, mayHaveRun: false });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is typed to accept only true", () => {
    const on: ClientOpts = { keepalive: true };
    // @ts-expect-error keepalive is true or absent
    const off: ClientOpts = { keepalive: false };
    expect([on.keepalive, off.keepalive]).toEqual([true, false]);
  });
});
