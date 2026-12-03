import { describe, expect, it, vi } from "vitest";

import { createFetch } from "./instance.js";
import type { RedirectMode } from "./types.js";

// vitest.config.ts's redirect fixture: /__redirect/from/<id> answers 307 to
// /__redirect/to/<id>, which echoes its hit counts and the method and body it
// received.
interface Hits {
  from: number;
  to: number;
  method?: string;
  body?: string;
}

const FOLLOWED = { from: 1, to: 1, method: "POST", body: '{"password":"x"}' };

function route(): { from: string; hits: () => Promise<Hits> } {
  const id = crypto.randomUUID();
  return {
    from: `/__redirect/from/${id}`,
    hits: async () => (await fetch(`/__redirect/hits/${id}`)).json() as Promise<Hits>,
  };
}

const REFUSED = { ok: false, status: 0, code: "redirect", error: "redirect refused" };

describe("request redirect mode", () => {
  it('refuses a 307 under a per-request redirect: "error" and sends nothing to its target', async () => {
    const r = route();
    const res = await createFetch().requestRaw("POST", r.from, {
      body: { password: "x" },
      redirect: "error",
    });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual({ from: 1, to: 0 });
  });

  it("applies the instance's redirect mode to every request", async () => {
    const r = route();
    const res = await createFetch({ redirect: "error" }).requestRaw("POST", r.from, {
      body: { password: "x" },
    });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual({ from: 1, to: 0 });
  });

  it("lets a per-request redirect mode override the instance's", async () => {
    const r = route();
    const res = await createFetch({ redirect: "error" }).requestRaw<Hits>("POST", r.from, {
      body: { password: "x" },
      redirect: "follow",
    });
    expect(res).toMatchObject({ ok: true, status: 200, data: FOLLOWED });
  });

  it("follows a 307 with its method and body when no mode is set", async () => {
    const r = route();
    const res = await createFetch().requestRaw<Hits>("POST", r.from, { body: { password: "x" } });
    expect(res).toMatchObject({ ok: true, status: 200, data: FOLLOWED });
  });

  it('passes "error" to fetch as "manual", the winning mode only, and nothing when unset', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    await createFetch({ fetchFn }).requestRaw("GET", "/x");
    await createFetch({ fetchFn, redirect: "error" }).requestRaw("GET", "/x");
    await createFetch({ fetchFn, redirect: "error" }).requestRaw("GET", "/x", {
      redirect: "follow",
    });
    await createFetch({ fetchFn }).requestRaw("GET", "/x", { redirect: "error" });
    const inits = fetchFn.mock.calls.map((call) => (call as unknown[])[1] as RequestInit);
    expect("redirect" in inits[0]!).toBe(false);
    expect(inits.slice(1).map((init) => init.redirect)).toEqual(["manual", "follow", "manual"]);
  });

  it('refuses an unfiltered 3xx from a custom fetchFn under "error"', async () => {
    const fetchFn = vi.fn(
      async () => new Response(null, { status: 308, headers: { Location: "/elsewhere" } }),
    );
    const res = await createFetch({ fetchFn }).requestRaw("PUT", "/x", { redirect: "error" });
    expect(res).toEqual(REFUSED);
  });

  it("refuses a mode other than follow or error from JavaScript, before sending", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    const manual = "manual" as unknown as RedirectMode;
    const res = await createFetch({ fetchFn }).requestRaw("GET", "/x", { redirect: manual });
    expect(res).toMatchObject({ ok: false, status: 0, code: "invalid" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(() => createFetch({ redirect: manual })).toThrow(TypeError);
  });
});
