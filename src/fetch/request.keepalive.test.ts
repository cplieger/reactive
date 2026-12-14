import { describe, it, expect, vi } from "vitest";
import { createFetch } from "./instance.js";
import type { RequestOptions } from "./types.js";

const LIMIT = 65_536;

function answered() {
  return vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })));
}

/** The init of the one request `fetchFn` was called with. */
function initOf(fetchFn: ReturnType<typeof answered>): RequestInit {
  expect(fetchFn).toHaveBeenCalledOnce();
  return fetchFn.mock.calls[0]?.[1] ?? {};
}

async function sentBytes(init: RequestInit): Promise<number> {
  return (await new Response(init.body).arrayBuffer()).byteLength;
}

/** A JSON string body whose encoding is `bytes` bytes of UTF-8, holding one two-byte character. */
function jsonOf(bytes: number): string {
  return "\u00e9" + "x".repeat(bytes - 2 - 2);
}

const INVALID = { ok: false, status: 0, code: "invalid" };

describe("createFetch keepalive", () => {
  it("sets keepalive on the request it sends", async () => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn });
    await fx.apiPostRaw("/x", {}, { keepalive: true });
    expect(initOf(fetchFn).keepalive).toBe(true);
    const without = answered();
    await createFetch({ fetchFn: without }).apiPostRaw("/x", {});
    expect(initOf(without)).not.toHaveProperty("keepalive");
  });

  it("sends a JSON body of exactly 65,536 UTF-8 bytes and refuses one byte more", async () => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn });
    const at = await fx.apiPostRaw("/x", jsonOf(LIMIT), { keepalive: true });
    expect(at.ok).toBe(true);
    const init = initOf(fetchFn);
    expect(await sentBytes(init)).toBe(LIMIT);
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
    expect(await new Response(init.body).text()).toBe(JSON.stringify(jsonOf(LIMIT)));
    const over = answered();
    const r = await createFetch({ fetchFn: over }).apiPostRaw("/x", jsonOf(LIMIT + 1), {
      keepalive: true,
    });
    expect(r).toMatchObject({ ...INVALID, error: "keepalive body over 65536 bytes" });
    expect(over).not.toHaveBeenCalled();
  });

  // A FormData's size includes a boundary the browser picks at random, and Firefox's varies in
  // length, so its rows sit 64 bytes either side of the limit.
  const formOf = (bytes: number): FormData => {
    const type = new Response(new FormData()).headers.get("Content-Type") ?? "";
    const boundary = type.slice(type.indexOf("boundary=") + "boundary=".length);
    const fd = new FormData();
    // --B CRLF, the disposition line, CRLF CRLF, the value, CRLF, --B-- CRLF.
    fd.append("f", "x".repeat(bytes - 2 * boundary.length - 56));
    return fd;
  };
  it.each<[string, (n: number) => BodyInit, number]>([
    ["a string", (n) => "x".repeat(n), 0],
    ["a Blob", (n) => new Blob([new Uint8Array(n)]), 0],
    ["an ArrayBuffer", (n) => new ArrayBuffer(n), 0],
    ["a Uint8Array", (n) => new Uint8Array(n), 0],
    ["URLSearchParams", (n) => new URLSearchParams({ a: "x".repeat(n - 2) }), 0],
    ["FormData", formOf, 64],
  ])("measures %s rawBody in bytes, at the limit and past it", async (_kind, make, margin) => {
    const fetchFn = answered();
    const at = await createFetch({ fetchFn }).requestRaw("POST", "/x", {
      rawBody: make(LIMIT - margin),
      keepalive: true,
    });
    expect(at.ok).toBe(true);
    const init = initOf(fetchFn);
    expect(init.keepalive).toBe(true);
    const sent = await sentBytes(init);
    expect(sent).toBeLessThanOrEqual(LIMIT);
    expect(sent).toBeGreaterThanOrEqual(LIMIT - 2 * margin);
    const over = answered();
    const r = await createFetch({ fetchFn: over }).requestRaw("POST", "/x", {
      rawBody: make(LIMIT + 1 + margin),
      keepalive: true,
    });
    expect(r).toMatchObject({ ...INVALID, error: "keepalive body over 65536 bytes" });
    expect(over).not.toHaveBeenCalled();
  });

  it("refuses a ReadableStream", async () => {
    const fetchFn = answered();
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(1));
        c.close();
      },
    });
    const r = await createFetch({ fetchFn }).requestRaw("POST", "/x", {
      rawBody: stream,
      keepalive: true,
    });
    expect(r).toMatchObject({ ...INVALID, error: "keepalive cannot send a ReadableStream" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it.each([false, "yes", 1])("refuses a keepalive of %j from JavaScript", async (value) => {
    const fetchFn = answered();
    const opts = { keepalive: value } as unknown as RequestOptions;
    const r = await createFetch({ fetchFn }).apiPostRaw("/x", {}, opts);
    expect(r).toMatchObject({ ...INVALID, error: "keepalive must be true" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each<[string, () => BodyInit, RegExp]>([
    ["FormData", () => new FormData(), /^multipart\/form-data; boundary=\S+$/],
    ["string", () => "s", /^text\/plain;charset=UTF-8$/],
    [
      "URLSearchParams",
      () => new URLSearchParams({ a: "1" }),
      /^application\/x-www-form-urlencoded;charset=UTF-8$/,
    ],
    ["typed Blob", () => new Blob(["b"], { type: "image/png" }), /^image\/png$/],
  ])(
    "gives a %s keepalive body the Content-Type fetch infers before prepareHeaders",
    async (_kind, make, type) => {
      const fetchFn = answered();
      const seen: (string | null)[] = [];
      const fx = createFetch({
        fetchFn,
        prepareHeaders: (h) => {
          seen.push(h.get("Content-Type"));
          return undefined;
        },
      });
      await fx.requestRaw("POST", "/x", { rawBody: make(), keepalive: true });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatch(type);
      const init = initOf(fetchFn);
      expect(new Headers(init.headers).get("Content-Type")).toBe(seen[0]);
    },
  );

  it("sends a FormData body under the boundary its Content-Type names", async () => {
    const fetchFn = answered();
    const fd = new FormData();
    fd.append("f", "v");
    await createFetch({ fetchFn }).requestRaw("POST", "/x", { rawBody: fd, keepalive: true });
    const init = initOf(fetchFn);
    const type = new Headers(init.headers).get("Content-Type") ?? "";
    const parsed = await new Response(init.body, { headers: { "Content-Type": type } }).formData();
    expect(parsed.get("f")).toBe("v");
  });

  it("keeps a caller's own Content-Type on a keepalive body", async () => {
    const fetchFn = answered();
    const seen: (string | null)[] = [];
    await createFetch({
      fetchFn,
      prepareHeaders: (h) => {
        seen.push(h.get("Content-Type"));
        return undefined;
      },
    }).requestRaw("POST", "/x", {
      rawBody: new FormData(),
      headers: { "Content-Type": "application/x-mine" },
      keepalive: true,
    });
    expect(seen).toEqual(["application/x-mine"]);
    expect(new Headers(initOf(fetchFn).headers).get("Content-Type")).toBe("application/x-mine");
  });

  it("reads a caller's headers at the call, before the body is measured", async () => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn });
    const shared: Record<string, string> = {};
    const sends = ["1", "2", "3"].map((n) => {
      shared["X-N"] = n;
      return fx.requestRaw("POST", "/x", { rawBody: n, headers: shared, keepalive: true });
    });
    await Promise.all(sends);
    // Firefox settles concurrent body reads in no fixed order, so the calls are matched by body:
    // https://github.com/mozilla-firefox/firefox/blob/22f942bd6d6de1372788f8f68d6583f7146ec62b/dom/base/BodyConsumer.cpp#L549-L550
    const seen = await Promise.all(
      fetchFn.mock.calls.map(
        async ([, init]) =>
          `${await new Response(init?.body).text()}:${String(new Headers(init?.headers).get("X-N"))}`,
      ),
    );
    expect(seen.toSorted()).toEqual(["1:1", "2:2", "3:3"]);
  });

  it.each<[string, RequestOptions]>([
    ["a body over the limit", { rawBody: new Uint8Array(LIMIT + 1), keepalive: true }],
    ["a ReadableStream", { rawBody: new ReadableStream(), keepalive: true }],
    ["a keepalive that is not true", { keepalive: false } as unknown as RequestOptions],
  ])("calls no prepareHeaders for %s it refuses", async (_name, opts) => {
    const fetchFn = answered();
    const prepareHeaders = vi.fn(() => undefined);
    const r = await createFetch({ fetchFn, prepareHeaders }).requestRaw("POST", "/x", opts);
    expect(r).toMatchObject(INVALID);
    expect(prepareHeaders).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("sends a GET with keepalive with no size check", async () => {
    const fetchFn = answered();
    const r = await createFetch({ fetchFn }).requestRaw("GET", "/x", {
      rawBody: new Uint8Array(LIMIT + 1),
      keepalive: true,
    });
    expect(r.ok).toBe(true);
    const init = initOf(fetchFn);
    expect(init.keepalive).toBe(true);
    expect(init.body).toBeUndefined();
  });

  it("is typed to accept only true", () => {
    const on: RequestOptions = { keepalive: true };
    // @ts-expect-error keepalive is true or absent
    const off: RequestOptions = { keepalive: false };
    expect([on.keepalive, off.keepalive]).toEqual([true, false]);
  });
});
