import { PASSIVE_HEADER } from "@cplieger/httpwire";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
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

  it("refuses it on a write, and any value but true, and sends nothing", async () => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn });
    expect(await fx.apiPostRaw("/x", {}, { passive: true })).toMatchObject(INVALID);
    expect(await fx.apiDeleteRaw("/x", { passive: true })).toMatchObject(INVALID);
    expect(await fx.apiGetRaw("/x", { passive: false } as never)).toMatchObject(INVALID);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("createFetch and the prepareHeaders result", () => {
  let frame: HTMLIFrameElement;
  beforeEach(() => {
    frame = document.createElement("iframe");
    document.body.append(frame);
  });
  afterEach(() => {
    frame.remove();
  });
  const realm = () => frame.contentWindow as unknown as typeof globalThis;

  /** What a hook gives, from the headers it received, and how a later microtask changes it. */
  type Given = (received: Headers) => { result: unknown; change: () => void };
  const SHAPES: [string, Given][] = [
    [
      "a Headers",
      () => {
        const h = new Headers({ "X-From-Hook": "1" });
        return {
          result: h,
          change: () => {
            h.set("X-From-Hook", "2");
          },
        };
      },
    ],
    [
      "another frame's Headers",
      () => {
        const h = new (realm().Headers)({ "X-From-Hook": "1" });
        return {
          result: h,
          change: () => {
            h.set("X-From-Hook", "2");
          },
        };
      },
    ],
    [
      "a record",
      () => {
        const r = { "X-From-Hook": "1" };
        return {
          result: r,
          change: () => {
            r["X-From-Hook"] = "2";
          },
        };
      },
    ],
    [
      "pairs",
      () => {
        const pair: [string, string] = ["X-From-Hook", "1"];
        return {
          result: [pair],
          change: () => {
            pair[1] = "2";
          },
        };
      },
    ],
    [
      "nothing",
      (received) => {
        received.set("X-From-Hook", "1");
        return {
          result: undefined,
          change: () => {
            received.set("X-From-Hook", "2");
          },
        };
      },
    ],
    [
      "null",
      (received) => {
        received.set("X-From-Hook", "1");
        return {
          result: null,
          change: () => {
            received.set("X-From-Hook", "2");
          },
        };
      },
    ],
  ];

  it.each(SHAPES)("sends %s as it was when the hook gave it", async (_name, given) => {
    const fetchFn = answered();
    const fx = createFetch({
      fetchFn,
      prepareHeaders: (headers) => {
        const { result, change } = given(headers);
        queueMicrotask(change);
        return result as never;
      },
    });
    expect(await fx.apiGetRaw("/x", { passive: true })).toMatchObject({ ok: true });
    expect(headersOf(fetchFn).get("X-From-Hook")).toBe("1");
    expect(headersOf(fetchFn).get(PASSIVE_HEADER)).toBe("?1");
  });

  it.each([
    ["a promise", () => Promise.resolve(new Headers({ "X-From-Hook": "1" }))],
    ["another frame's promise", () => realm().Promise.resolve(new Headers({ "X-From-Hook": "1" }))],
    [
      "a thenable",
      () => ({
        then(resolve: (h: Headers) => void) {
          resolve(new Headers({ "X-From-Hook": "1" }));
        },
      }),
    ],
  ])("sends the headers %s settles with", async (_name, result) => {
    const fetchFn = answered();
    const fx = createFetch({ fetchFn, prepareHeaders: () => result() as never });
    expect(await fx.apiGetRaw("/x")).toMatchObject({ ok: true });
    expect(headersOf(fetchFn).get("X-From-Hook")).toBe("1");
  });

  it("sends in the call's own turn with a synchronous hook, as with none", async () => {
    for (const prepareHeaders of [undefined, () => new Headers({ "X-From-Hook": "1" })]) {
      const fetchFn = answered();
      const sent = createFetch({ fetchFn, ...(prepareHeaders && { prepareHeaders }) }).apiGetRaw(
        "/x",
      );
      expect(fetchFn).toHaveBeenCalledOnce();
      await sent;
    }
  });
});
