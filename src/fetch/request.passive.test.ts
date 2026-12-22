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

  it("sends no mark on a request that leaves it out", async () => {
    const fetchFn = answered();
    await createFetch({ fetchFn }).apiGetRaw("/x");
    expect(headersOf(fetchFn).has(PASSIVE_HEADER)).toBe(false);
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
