import { PASSIVE_HEADER } from "@cplieger/httpwire";
import { describe, it, expect, vi } from "vitest";
import { createFetch } from "./instance.js";

function answered() {
  return vi.fn<typeof fetch>(() => Promise.resolve(new Response(null, { status: 204 })));
}

/** The headers of the one request `fetchFn` was called with. */
function headersOf(fetchFn: ReturnType<typeof answered>): Headers {
  expect(fetchFn).toHaveBeenCalledOnce();
  return new Headers(fetchFn.mock.calls[0]?.[1]?.headers);
}

const INVALID = { ok: false, status: 0, code: "invalid" };

describe("createFetch passive", () => {
  it("sends the header httpwire names, as ?1, on a GET that asks for it", async () => {
    expect(PASSIVE_HEADER).toBe("Wire-Passive");
    const fetchFn = answered();
    await createFetch({ fetchFn }).apiGetRaw("/x", { passive: true });
    expect(headersOf(fetchFn).get(PASSIVE_HEADER)).toBe("?1");
  });

  it("marks a HEAD through requestRaw", async () => {
    const fetchFn = answered();
    await createFetch({ fetchFn }).requestRaw("HEAD", "/x", { passive: true });
    expect(headersOf(fetchFn).get(PASSIVE_HEADER)).toBe("?1");
  });

  it("reads it only as the options' own property", async () => {
    const fetchFn = answered();
    const inherited = Object.create({ passive: true }) as { passive?: true };
    await createFetch({ fetchFn }).apiGetRaw("/x", inherited);
    expect(headersOf(fetchFn).has(PASSIVE_HEADER)).toBe(false);
  });

  it("sets it after prepareHeaders, which cannot drop it", async () => {
    const fetchFn = answered();
    const fx = createFetch({
      fetchFn,
      prepareHeaders: () => new Headers({ "X-From-Hook": "1" }),
    });
    await fx.apiGetRaw("/x", { passive: true });
    const sent = headersOf(fetchFn);
    expect(sent.get("X-From-Hook")).toBe("1");
    expect(sent.get(PASSIVE_HEADER)).toBe("?1");
  });

  it("sends no mark on a read or a write that leaves it out", async () => {
    const get = answered();
    await createFetch({ fetchFn: get }).apiGetRaw("/x");
    expect(headersOf(get).has(PASSIVE_HEADER)).toBe(false);
    const post = answered();
    await createFetch({ fetchFn: post }).apiPostRaw("/x", {});
    expect(headersOf(post).has(PASSIVE_HEADER)).toBe(false);
  });

  it("leaves a Headers the hook returns every time unmarked, so later requests stay unmarked", async () => {
    const fetchFn = answered();
    const kept = new Headers({ "X-From-Hook": "1" });
    const fx = createFetch({ fetchFn, prepareHeaders: () => kept });
    await fx.apiGetRaw("/x", { passive: true });
    await fx.apiGetRaw("/x");
    await fx.apiPostRaw("/x", {});
    expect(kept.has(PASSIVE_HEADER)).toBe(false);
    const sent = fetchFn.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get(PASSIVE_HEADER),
    );
    expect(sent).toEqual(["?1", null, null]);
  });

  it("leaves the argument a hook keeps unmarked, so a later call that returns it stays unmarked", async () => {
    const fetchFn = answered();
    let kept: Headers | undefined;
    const fx = createFetch({
      fetchFn,
      prepareHeaders: (headers) => {
        const earlier = kept;
        kept ??= headers;
        return earlier;
      },
    });
    await fx.apiGetRaw("/x", { passive: true, expect: "ada" });
    await fx.apiGetRaw("/x");
    expect(kept?.has(PASSIVE_HEADER)).toBe(false);
    expect(kept?.has("Account-Expect")).toBe(false);
    const sent = fetchFn.mock.calls.map(([, init]) => new Headers(init?.headers));
    expect(sent.map((h) => h.get(PASSIVE_HEADER))).toEqual(["?1", null]);
    expect(sent.map((h) => h.get("Account-Expect"))).toEqual(['"ada"', null]);
  });

  it("sends the Headers a hook returns as they were when it returned them", async () => {
    const fetchFn = answered();
    const kept = new Headers({ "X-From-Hook": "1" });
    const fx = createFetch({
      fetchFn,
      prepareHeaders: () => {
        queueMicrotask(() => {
          kept.set("X-From-Hook", "2");
        });
        return kept;
      },
    });
    await fx.apiGetRaw("/x");
    expect(headersOf(fetchFn).get("X-From-Hook")).toBe("1");
  });

  it("sends the headers it received when a JavaScript hook returns null", async () => {
    const fetchFn = answered();
    const fx = createFetch({
      fetchFn,
      prepareHeaders: (headers) => {
        headers.set("X-From-Hook", "1");
        return null as never;
      },
    });
    expect(await fx.apiGetRaw("/x", { passive: true })).toMatchObject({ ok: true });
    expect(headersOf(fetchFn).get("X-From-Hook")).toBe("1");
    expect(headersOf(fetchFn).get(PASSIVE_HEADER)).toBe("?1");
  });

  it("refuses it on a write, and any value but true, and sends nothing", async () => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn });
    expect(await fx.apiPostRaw("/x", {}, { passive: true })).toMatchObject(INVALID);
    expect(await fx.apiDeleteRaw("/x", { passive: true })).toMatchObject(INVALID);
    expect(await fx.apiGetRaw("/x", { passive: false } as never)).toMatchObject(INVALID);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
