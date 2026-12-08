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

const WIRE = "0123456789abcdef";
const KEY = "00000000-0000-4000-8000-000000000000";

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

  it("a Keyed write's key and the expected account as sf-strings", () => {
    expect(headersOf(register, { key: KEY, expect: "AAAAAAAAAAAAAAAAAAAAAA" })).toEqual({
      accept: "application/json",
      "content-type": "application/json",
      "wire-version": WIRE,
      "idempotency-key": `"${KEY}"`,
      "account-expect": '"AAAAAAAAAAAAAAAAAAAAAA"',
    });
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
    ["setsAccount with replay", { ...register, setsAccount: true }, { key: KEY }],
    ["setsAccount that is not true", { ...save, setsAccount: 1 as never }],
    ["replay with ifNoneMatch", { ...register, ifNoneMatch: '"v1"' } as never, { key: KEY }],
    ["replay with a bytes body", { ...register, body: upload.body! }, { key: KEY }],
    [
      "replay with a bytes answer",
      { ...register, answers: { 201: { body: "bytes", types: ["text/plain"] } } },
      { key: KEY },
    ],
    ["replay on a GET", { ...read, replay: { windowMs: 90_000 } }, { key: KEY }],
    ["replay on a HEAD", { ...read, method: "HEAD", replay: { windowMs: 90_000 } }, { key: KEY }],
    ["replay without a window", { ...register, replay: {} as never }, { key: KEY }],
    [
      "replay with an endless window",
      { ...register, replay: { windowMs: Infinity } },
      { key: KEY },
    ],
    [
      "an answer status outside 2xx",
      { ...read, answers: { 200: { body: "json" }, 304: { body: "none" } } },
    ],
    ["an answer of an unknown shape", { ...read, answers: { 200: { body: "text" } as never } }],
    ["a bytes answer without types", { ...read, answers: { 200: { body: "bytes" } as never } }],
    ["codes that are not strings", { ...read, codes: [1] as never }],
    ["a missing noEffect", { ...read, noEffect: undefined as never }],
    ["a Keyed spec without a key", register],
    ["a key on a spec without replay", save, { key: KEY }],
    ["a key under 22 characters", register, { key: "a".repeat(21) }],
    ["a key over 255 characters", register, { key: "a".repeat(256) }],
    ["a key outside base64url", register, { key: `${"a".repeat(21)}=` }],
    ["a key that is not a string", register, { key: 1 as never }],
    ["an expected account outside printable ASCII", read, { expect: "caf\u00e9" }],
    ["an expected account that is not a string", read, { expect: null as never }],
    ["a signal that is not an AbortSignal", read, { signal: {} as never }],
    ["a negative timeout", read, { timeoutMs: -1 }],
    ["a row Accept header", { ...read, headers: { Accept: "text/html" } }],
    ["a fractional timeout", read, { timeoutMs: 1.5 }],
    ["a spec that is not an object", null as never],
    ["options that are not an object", read, 1 as never],
  ];

  it.each(cases)("%s", (_, spec, opts) => {
    expect(prepare(spec, opts)).toBeUndefined();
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
    const opts = Object.create({ key: KEY }) as ClientOpts;
    expect(prepare(register, opts)).toBeUndefined();
  });

  it("no inherited property when the options are omitted", () => {
    Object.defineProperty(Object.prototype, "key", { value: KEY, configurable: true });
    try {
      expect(prepare(register, undefined)).toBeUndefined();
    } finally {
      delete (Object.prototype as { key?: unknown }).key;
    }
  });
});

describe("clientRequest", () => {
  it("sends nothing for a spec rule 1 refuses", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ fetchFn });
    const r = await clientRequest(register, () => undefined);
    expect(r).toEqual({ ok: false, failure: "invalid", status: 0 });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
