import { afterEach, describe, expect, it, vi } from "vitest";

import { createFetch } from "./instance.js";
import { accountHintOf } from "./request.js";
import type { FetchConfig, HttpMethod } from "./types.js";

const WIRE = "3.4";
const OTHER = "4.0";

afterEach(() => {
  vi.restoreAllMocks();
});

/** An httpwire error envelope with `code`, as a JSON body. */
const envelope = (code: string) =>
  JSON.stringify({ code, message: "m", remediation: "r", request_id: "q" });

interface Answer {
  readonly status?: number;
  readonly body?: string;
  readonly type?: string;
  readonly wire?: string | undefined;
}

/** A fetchFn answering a fresh Response each call, recording each call's init. */
function server(answer: Answer = {}) {
  const inits: RequestInit[] = [];
  const fetchFn = ((_url: string, init: RequestInit) => {
    inits.push(init);
    const headers = new Headers({ "Content-Type": answer.type ?? "application/json" });
    if (answer.wire !== undefined) {
      headers.set("Wire-Version", answer.wire);
    }
    return Promise.resolve(
      new Response(answer.body ?? "{}", { status: answer.status ?? 200, headers }),
    );
  }) as typeof fetch;
  const sent = (i = 0) => inits[i]?.headers as Headers;
  return { fetchFn, inits, sent };
}

describe("createFetch's transport settings", () => {
  it.each([
    ["a fingerprint", "0123456789abcdef"],
    ["one number", "3"],
    ["a number", 3.4],
  ])("refuses a wireVersion that is %s", (_name, wireVersion) => {
    expect(() => createFetch({ wireVersion } as unknown as FetchConfig)).toThrow(TypeError);
  });

  it.each([
    ["a string", "session_expired"],
    ["a list holding a number", ["session_expired", 1]],
  ])("refuses authLostCodes that are %s", (_name, authLostCodes) => {
    expect(() => createFetch({ authLostCodes } as unknown as FetchConfig)).toThrow(TypeError);
  });

  it("reads authLostCodes once, at construction", async () => {
    const authLostCodes = ["session_expired"];
    const onAuthLost = vi.fn();
    const s = server({ status: 401, body: '{"code":"session_expired"}', wire: WIRE });
    const fx = createFetch({ fetchFn: s.fetchFn, authLostCodes, onAuthLost });
    authLostCodes.length = 0;
    await fx.requestRaw("GET", "/api/me");
    expect(onAuthLost).toHaveBeenCalledWith("session_expired");
  });
});

describe("requestRaw's Wire-Version", () => {
  it.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const)(
    "sends it on a %s",
    async (method) => {
      const s = server({ wire: WIRE });
      await createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE }).requestRaw(method, "/api/x");
      expect(s.sent().get("Wire-Version")).toBe(WIRE);
    },
  );

  it.each(["GET", "HEAD"] as const)("does not send it on a %s", async (method) => {
    const s = server({ wire: WIRE });
    await createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE }).requestRaw(method, "/api/x");
    expect(s.sent().has("Wire-Version")).toBe(false);
  });

  it("is neither sent nor read without wireVersion", async () => {
    const s = server();
    const r = await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x");
    expect(s.sent().has("Wire-Version")).toBe(false);
    expect(r).toMatchObject({ ok: true, status: 200 });
  });
});

describe("requestRaw and the headers the library sets", () => {
  const INVALID = { ok: false, status: 0, code: "invalid" };
  const NAMES = ["Wire-Version", "wire-passive", "ACCOUNT-EXPECT"];

  it.each(NAMES)("refuses %s in a request's headers, calling no hook", async (name) => {
    const s = server({ wire: WIRE });
    const hook = vi.fn((headers: Headers) => headers);
    const fx = createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE, prepareHeaders: hook });
    const asObject = await fx.requestRaw("GET", "/api/x", { headers: { [name]: "x" } });
    const asHeaders = await fx.requestRaw("POST", "/api/x", {
      expect: "page",
      headers: new Headers({ [name]: "x" }),
    });
    expect(asObject).toMatchObject(INVALID);
    expect(asHeaders).toMatchObject(INVALID);
    expect(hook).not.toHaveBeenCalled();
    expect(s.inits).toHaveLength(0);
  });

  it.each(NAMES)("refuses %s from prepareHeaders, set or returned", async (name) => {
    const s = server({ wire: WIRE });
    const setting = createFetch({
      fetchFn: s.fetchFn,
      wireVersion: WIRE,
      prepareHeaders: (headers) => {
        headers.set(name, "x");
        return undefined;
      },
    });
    const returning = createFetch({
      fetchFn: s.fetchFn,
      wireVersion: WIRE,
      prepareHeaders: () => new Headers({ [name]: "x" }),
    });
    expect(await setting.requestRaw("POST", "/api/x")).toMatchObject(INVALID);
    expect(await returning.requestRaw("GET", "/api/x", { passive: true })).toMatchObject(INVALID);
    expect(s.inits).toHaveLength(0);
  });
});

describe("requestRaw and an answer not from this API", () => {
  const unexpected = (status: number) => ({ ok: false, status, code: "unexpected" });

  async function answer(method: HttpMethod, a: Answer, cfg: FetchConfig = {}) {
    const s = server(a);
    return createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE, ...cfg }).requestRaw(
      method,
      "/api/x",
      { ignoreBody: true },
    );
  }

  it("fails a sign-in proxy's HTML 200 under ignoreBody", async () => {
    const r = await answer("POST", { body: "<html>Sign in</html>", type: "text/html" });
    expect(r).toMatchObject(unexpected(200));
    expect(r).not.toHaveProperty("body");
    expect(r.ok ? undefined : r.headers).toBeInstanceOf(Headers);
  });

  it("fails a proxy's HTML 502 rather than reading its body", async () => {
    const r = await answer("GET", { status: 502, body: "<html>Bad gateway</html>" });
    expect(r).toEqual({
      ok: false,
      status: 502,
      code: "unexpected",
      error: "answer not from this API",
      headers: expect.any(Headers),
    });
  });

  it("fails a JSON error body with a code but no Wire-Version, lifting nothing", async () => {
    const r = await answer("GET", { status: 401, body: '{"code":"session_expired"}' });
    expect(r).toMatchObject(unexpected(401));
  });

  it.each([
    ["a fingerprint", "0123456789abcdef"],
    ["doubled", `${WIRE}, ${WIRE}`],
    ["one number", "3"],
  ])("fails an answer whose Wire-Version is %s", async (_name, wire) => {
    expect(await answer("GET", { wire })).toMatchObject(unexpected(200));
  });

  it.each(["GET", "POST"] as const)(
    "takes a %s's answer from a server that has only grown, and reports nothing",
    async (method) => {
      const onWireChanged = vi.fn();
      expect(await answer(method, { wire: "3.10" }, { onWireChanged })).toMatchObject({ ok: true });
      const refused = { status: 409, body: envelope("name_taken"), wire: "3.5" };
      expect(await answer(method, refused, { onWireChanged })).toMatchObject({
        status: 409,
        code: "name_taken",
      });
      expect(onWireChanged).not.toHaveBeenCalled();
    },
  );

  it.each(["3.3", "2.9", "4.4"])(
    "fails a write's answer from a server at %s, takes a read's, and reports each once",
    async (wire) => {
      const onWireChanged = vi.fn();
      expect(await answer("POST", { wire }, { onWireChanged })).toMatchObject(unexpected(200));
      expect(await answer("GET", { wire }, { onWireChanged })).toMatchObject({ ok: true });
      expect(onWireChanged.mock.calls).toEqual([[wire], [wire]]); // an instance each
    },
  );

  it("fails a write's answer under another version and reports the version", async () => {
    const onWireChanged = vi.fn();
    const r = await answer("POST", { wire: OTHER }, { onWireChanged });
    expect(r).toMatchObject(unexpected(200));
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it("fails a write's refusal under another version", async () => {
    const r = await answer("POST", {
      status: 426,
      body: '{"code":"wire_mismatch"}',
      wire: OTHER,
    });
    expect(r).toMatchObject(unexpected(426));
  });

  it("lifts a write's 409 wire_mismatch under another version, reporting the version", async () => {
    const onWireChanged = vi.fn();
    const r = await answer(
      "POST",
      { status: 409, body: envelope("wire_mismatch"), wire: OTHER },
      { onWireChanged },
    );
    expect(r).toMatchObject({ ok: false, status: 409, code: "wire_mismatch" });
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it("fails a write's 409 under another version whose body is a code with no envelope", async () => {
    const r = await answer("POST", { status: 409, body: '{"code":"wire_mismatch"}', wire: OTHER });
    expect(r).toMatchObject(unexpected(409));
  });

  it("calls onWireChanged once the 409 it answers is read", async () => {
    const res = new Response(envelope("wire_mismatch"), {
      status: 409,
      headers: { "Content-Type": "application/json", "Wire-Version": OTHER },
    });
    const read: boolean[] = [];
    await createFetch({
      fetchFn: () => Promise.resolve(res),
      wireVersion: WIRE,
      onWireChanged: () => read.push(res.bodyUsed),
    }).requestRaw("POST", "/api/x");
    expect(read).toEqual([true]);
  });

  it.each([
    ["a code with no envelope", '{"code":"name_taken","error":"no"}', "application/json"],
    ["an envelope under another media type", envelope("name_taken"), "text/plain"],
  ])(
    "fails a refusal whose body is %s as unexpected, lifting nothing",
    async (_name, body, type) => {
      const s = server({ status: 409, body, type, wire: WIRE });
      const r = await createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE }).requestRaw(
        "POST",
        "/api/x",
      );
      expect(r).toMatchObject(unexpected(409));
      expect(r).not.toHaveProperty("body");
    },
  );

  it("lifts a refusal's envelope", async () => {
    const s = server({ status: 409, body: envelope("name_taken"), wire: WIRE });
    const r = await createFetch({ fetchFn: s.fetchFn, wireVersion: WIRE }).requestRaw(
      "POST",
      "/api/x",
    );
    expect(r).toMatchObject({
      ok: false,
      status: 409,
      code: "name_taken",
      body: { code: "name_taken" },
    });
  });

  const at409 = (body: BodyInit) => {
    const res = new Response(body, {
      status: 409,
      headers: { "Content-Type": "application/json", "Wire-Version": OTHER },
    });
    const cancel = vi.spyOn(res.body as ReadableStream, "cancel");
    const pending = createFetch({
      fetchFn: () => Promise.resolve(res),
      wireVersion: WIRE,
    }).requestRaw("POST", "/api/x", { ignoreBody: true });
    return { pending, cancel };
  };

  it("fails a write's 409 under another version with a malformed body as unexpected, reading it once", async () => {
    const { pending, cancel } = at409('{"code":');
    expect(await pending).toMatchObject(unexpected(409));
    expect(cancel).not.toHaveBeenCalled();
  });

  it("fails a write's 409 under another version with a cut body as unexpected, reading it once", async () => {
    const { pending, cancel } = at409(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"code":"wire_'));
          c.error(new TypeError("cut"));
        },
      }),
    );
    expect(await pending).toMatchObject(unexpected(409));
    expect(cancel).not.toHaveBeenCalled();
  });

  it("fails a write's other 409 under another version", async () => {
    const r = await answer("POST", { status: 409, body: '{"code":"conflict"}', wire: OTHER });
    expect(r).toMatchObject(unexpected(409));
  });

  it("keeps a read's answer under another version", async () => {
    const onWireChanged = vi.fn();
    const r = await answer("GET", { wire: OTHER }, { onWireChanged });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it("keeps a write's answer under its own version without calling onWireChanged", async () => {
    const onWireChanged = vi.fn();
    const r = await answer("POST", { wire: WIRE }, { onWireChanged });
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("calls onWireChanged once per new version for the instance", async () => {
    const onWireChanged = vi.fn();
    const versions = [OTHER, OTHER, "5.0", OTHER];
    const fetchFn = (() =>
      Promise.resolve(
        new Response("{}", {
          headers: { "Content-Type": "application/json", "Wire-Version": versions.shift()! },
        }),
      )) as typeof fetch;
    const fx = createFetch({ fetchFn, wireVersion: WIRE, onWireChanged });
    for (let i = 0; i < 4; i++) {
      await fx.requestRaw("GET", "/api/x");
    }
    expect(onWireChanged.mock.calls).toEqual([[OTHER], ["5.0"]]);
  });

  it("reports a throwing onWireChanged and keeps the result", async () => {
    const thrown = new Error("hook");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const r = await answer(
      "GET",
      { wire: OTHER },
      {
        onWireChanged: () => {
          throw thrown;
        },
      },
    );
    expect(r).toMatchObject({ ok: true, status: 200 });
    expect(error).toHaveBeenCalledWith("@cplieger/reactive: onWireChanged threw", thrown);
  });

  it("answers a refused redirect before reading who answered", async () => {
    const fetchFn = (() =>
      Promise.resolve(
        new Response(null, { status: 302, headers: { Location: "/login" } }),
      )) as typeof fetch;
    const r = await createFetch({ fetchFn, wireVersion: WIRE }).requestRaw("POST", "/api/x", {
      redirect: "error",
    });
    expect(r).toMatchObject({ ok: false, status: 0, code: "redirect" });
  });
});

describe("requestRaw and a refusal from this API", () => {
  it("keeps a refusal's envelope message for developers, not as its error", async () => {
    const r = await createFetch({
      fetchFn: server({ status: 409, body: envelope("note_locked"), wire: WIRE }).fetchFn,
      wireVersion: WIRE,
    }).requestRaw("GET", "/api/x");
    expect(r).toMatchObject({ status: 409, code: "note_locked", error: "HTTP 409" });
    expect(r).toHaveProperty("serverMessage", "m");
  });

  it("refuses a refusal over a smaller maxResponseBytes than httpwire's limit", async () => {
    const body = JSON.stringify({
      code: "note_locked",
      message: "m".repeat(2000),
      remediation: "r",
      request_id: "q",
    });
    const read = (maxResponseBytes: number) =>
      createFetch({
        fetchFn: server({ status: 409, body, wire: WIRE }).fetchFn,
        wireVersion: WIRE,
        maxResponseBytes,
      }).requestRaw("GET", "/api/x");
    expect(await read(4096)).toMatchObject({ status: 409, code: "note_locked" });
    const r = await read(1024);
    expect(r).toMatchObject({ status: 409, code: "unexpected" });
    expect(r).not.toHaveProperty("serverMessage");
  });
});

describe("requestRaw's expect", () => {
  it.each([
    ["a hint", "AAAAAAAAAAAAAAAAAAAAAA", '"AAAAAAAAAAAAAAAAAAAAAA"'],
    ["signed out", "", '""'],
    ["a quote and a backslash", 'a"b\\c', '"a\\"b\\\\c"'],
  ])("sends %s as an RFC 9651 String", async (_name, hint, header) => {
    const s = server();
    await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", { expect: hint });
    expect(s.sent().get("Account-Expect")).toBe(header);
  });

  it("sends no Account-Expect when unset", async () => {
    const s = server();
    await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x");
    expect(s.sent().has("Account-Expect")).toBe(false);
  });

  it.each([
    ["outside printable ASCII", "caf\u00e9"],
    ["a line break", "a\nb"],
    ["not a string", 7],
  ])("is invalid, nothing sent, for a value %s", async (_name, hint) => {
    const s = server();
    const r = await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", {
      expect: hint as string,
    });
    expect(r).toMatchObject({ ok: false, status: 0, code: "invalid" });
    expect(s.inits).toHaveLength(0);
  });

  it("is read only as an own property", async () => {
    const s = server();
    const opts = Object.create({ expect: "inherited" }) as object;
    await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", opts);
    expect(s.sent().has("Account-Expect")).toBe(false);
  });
});

describe("accountHintOf", () => {
  it.each([
    ["a hint", '"hintA"', "hintA"],
    ["signed out", '""', ""],
    ["a quote and a backslash", '"a\\"b\\\\c"', 'a"b\\c'],
  ])("reads %s unquoted", (_name, header, hint) => {
    expect(accountHintOf(new Headers({ "Account-Hint": header }))).toBe(hint);
  });

  it.each([
    ["absent", undefined],
    ["a token", "hintA"],
    ["unterminated", '"hintA'],
    ["a bare inner quote", '"a"b"'],
    ["an escape other than a quote or backslash", '"a\\nb"'],
    ["a parameter", '"hintA";p=1'],
    ["a list", '"hintA", "hintB"'],
  ])("is undefined for a header %s", (_name, header) => {
    const headers = new Headers(header === undefined ? {} : { "Account-Hint": header });
    expect(accountHintOf(headers)).toBeUndefined();
  });

  it("round-trips through expect into the same Account-Expect", async () => {
    const header = '"a\\"b\\\\c"';
    const s = server();
    const hint = accountHintOf(new Headers({ "Account-Hint": header }));
    expect(hint).toBe('a"b\\c');
    await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", {
      expect: hint as string,
    });
    expect(s.sent().get("Account-Expect")).toBe(header);
  });
});

describe("requestRaw's onAuthLost", () => {
  const refusal = (code: string, status = 401) => ({ status, body: envelope(code), wire: WIRE });

  it("is called with a listed code, the failure unchanged", async () => {
    const onAuthLost = vi.fn();
    const s = server(refusal("session_expired"));
    const r = await createFetch({
      fetchFn: s.fetchFn,
      wireVersion: WIRE,
      authLostCodes: ["session_expired"],
      onAuthLost,
    }).requestRaw("GET", "/api/me");
    expect(onAuthLost).toHaveBeenCalledExactlyOnceWith("session_expired");
    expect(r).toMatchObject({ ok: false, status: 401, code: "session_expired" });
  });

  it.each([
    ["an unlisted code", refusal("wrong_password")],
    ["a bare 401", { status: 401, body: "", wire: WIRE }],
    ["a proxy's 401 carrying a listed code", { ...refusal("session_expired"), wire: undefined }],
    [
      "a listed code with no envelope",
      { status: 401, body: '{"code":"session_expired"}', wire: WIRE },
    ],
  ])("is not called for %s", async (_name, a) => {
    const onAuthLost = vi.fn();
    const s = server(a);
    await createFetch({
      fetchFn: s.fetchFn,
      wireVersion: WIRE,
      authLostCodes: ["session_expired"],
      onAuthLost,
    }).requestRaw("POST", "/api/login");
    expect(onAuthLost).not.toHaveBeenCalled();
  });

  it("reports a throwing hook and keeps the failure", async () => {
    const thrown = new Error("hook");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = server(refusal("session_expired"));
    const r = await createFetch({
      fetchFn: s.fetchFn,
      authLostCodes: ["session_expired"],
      onAuthLost: () => {
        throw thrown;
      },
    }).requestRaw("GET", "/api/me");
    expect(r).toMatchObject({ ok: false, status: 401, code: "session_expired" });
    expect(error).toHaveBeenCalledWith("@cplieger/reactive: onAuthLost threw", thrown);
  });
});

describe("requestRaw's sent", () => {
  it("is false for a caller signal already aborted, fetch never called", async () => {
    const s = server();
    const r = await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", {
      signal: AbortSignal.abort(),
    });
    expect(r).toEqual({
      ok: false,
      status: 0,
      code: "cancelled",
      error: "request cancelled",
      sent: false,
    });
    expect(s.inits).toHaveLength(0);
  });

  it("is false for a caller aborting inside the prepareHeaders hook", async () => {
    const s = server();
    const ac = new AbortController();
    const fx = createFetch({
      fetchFn: s.fetchFn,
      prepareHeaders: () => {
        ac.abort();
        return undefined;
      },
    });
    const r = await fx.requestRaw("POST", "/api/x", { signal: ac.signal });
    expect(r).toMatchObject({ code: "cancelled", sent: false });
    expect(s.inits).toHaveLength(0);
  });

  it("is false for a zero timeout, fetch never called", async () => {
    const s = server();
    const r = await createFetch({ fetchFn: s.fetchFn }).requestRaw("POST", "/api/x", {
      timeoutMs: 0,
    });
    expect(r).toEqual({
      ok: false,
      status: 0,
      code: "timeout",
      error: "request timed out",
      sent: false,
    });
    expect(s.inits).toHaveLength(0);
  });

  it("is true for a fetch that rejects", async () => {
    const fetchFn = (() => Promise.reject(new TypeError("Failed to fetch"))) as typeof fetch;
    const r = await createFetch({ fetchFn }).requestRaw("POST", "/api/x");
    expect(r).toEqual({
      ok: false,
      status: 0,
      code: "network",
      error: "Failed to fetch",
      sent: true,
    });
  });

  it("is true for a caller aborting while fetch is pending", async () => {
    const ac = new AbortController();
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
        ac.abort();
      })) as typeof fetch;
    const r = await createFetch({ fetchFn }).requestRaw("POST", "/api/x", { signal: ac.signal });
    expect(r).toMatchObject({ code: "cancelled", sent: true });
  });

  it("is true for a timeout while fetch is pending", async () => {
    const fetchFn = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      })) as typeof fetch;
    const r = await createFetch({ fetchFn }).requestRaw("POST", "/api/x", { timeoutMs: 5 });
    expect(r).toMatchObject({ code: "timeout", sent: true });
  });

  it("is true for a body read that fails", async () => {
    const body = new ReadableStream({
      pull(c) {
        c.error(new TypeError("connection reset"));
      },
    });
    const fetchFn = (() => Promise.resolve(new Response(body, { status: 200 }))) as typeof fetch;
    const r = await createFetch({ fetchFn }).requestRaw("GET", "/api/x");
    expect(r).toMatchObject({ ok: false, status: 0, code: "network", sent: true });
  });

  it("is network for a body read failing as an AbortError with no abort", async () => {
    const body = new ReadableStream({
      pull(c) {
        c.error(new DOMException("body dropped", "AbortError"));
      },
    });
    const fetchFn = (() => Promise.resolve(new Response(body, { status: 200 }))) as typeof fetch;
    const r = await createFetch({ fetchFn }).requestRaw("GET", "/api/x");
    expect(r).toMatchObject({ ok: false, status: 0, code: "network", sent: true });
  });

  it.each([
    ["the plain layer", undefined, { status: 429, error: "HTTP 429" }],
    ["an httpwire layer", WIRE, { status: 429, code: "unexpected" }],
  ] as const)(
    "keeps the status of an error body that fails to read, on %s",
    async (_l, wireVersion, want) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"error":'));
          c.error(new TypeError("connection reset"));
        },
      });
      const fetchFn = (() =>
        Promise.resolve(
          new Response(body, {
            status: 429,
            headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
          }),
        )) as typeof fetch;
      const r = await createFetch({
        fetchFn,
        ...(wireVersion !== undefined && { wireVersion }),
      }).requestRaw("POST", "/api/x");
      expect(r).toMatchObject({ ok: false, ...want, headers: expect.any(Headers) });
      expect(r).not.toHaveProperty("sent");
    },
  );

  it("is cancelled for an error body your abort cut off", async () => {
    const caller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"error":'));
        caller.signal.addEventListener("abort", () => {
          c.error(caller.signal.reason);
        });
      },
    });
    const fetchFn = (() => Promise.resolve(new Response(body, { status: 429 }))) as typeof fetch;
    const pending = createFetch({ fetchFn }).requestRaw("POST", "/api/x", {
      signal: caller.signal,
    });
    await new Promise((r) => setTimeout(r, 5));
    caller.abort();
    expect(await pending).toMatchObject({ ok: false, status: 0, code: "cancelled", sent: true });
  });

  it("is absent on every failure with an answer", async () => {
    const s = server({ status: 500, body: '{"code":"internal_error"}' });
    const r = await createFetch({ fetchFn: s.fetchFn }).requestRaw("GET", "/api/x");
    expect(r).not.toHaveProperty("sent");
  });
});
