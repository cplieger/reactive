import { describe, expect, it, vi } from "vitest";

import { createFetch } from "./instance.js";
import type { FetchConfig, RedirectMode, RequestOptions } from "./types.js";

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

function route(): { from: string; to: string; fail: string; hits: () => Promise<Hits> } {
  const id = crypto.randomUUID();
  return {
    from: `/__redirect/from/${id}`,
    to: `/__redirect/to/${id}`,
    fail: `/__redirect/fail/${id}`,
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

  it('lets a per-request redirect: "error" override an explicit instance "follow"', async () => {
    const r = route();
    const res = await createFetch({ redirect: "follow" }).requestRaw("POST", r.from, {
      body: { password: "x" },
      redirect: "error",
    });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual({ from: 1, to: 0 });
  });

  it('returns a direct 200 under redirect: "error" with its decoded body', async () => {
    const r = route();
    const res = await createFetch({ redirect: "error" }).requestRaw<Hits>("POST", r.to, {
      body: { password: "x" },
    });
    expect(res).toMatchObject({
      ok: true,
      status: 200,
      data: { from: 0, to: 1, method: "POST", body: '{"password":"x"}' },
    });
  });

  it('keeps a direct 4xx\'s status and body under redirect: "error"', async () => {
    const r = route();
    const res = await createFetch({ redirect: "error" }).requestRaw("POST", r.fail, {
      body: { password: "x" },
    });
    expect(res).toMatchObject({
      ok: false,
      status: 409,
      error: "taken",
      code: "conflict",
      body: { error: "taken", code: "conflict" },
    });
  });

  it.each([301, 302, 303, 307, 308])(
    'refuses a raw %i from a custom fetchFn under "error"',
    async (status) => {
      const fetchFn = vi.fn(
        async () => new Response(null, { status, headers: { Location: "/elsewhere" } }),
      );
      const res = await createFetch({ fetchFn }).requestRaw("PUT", "/x", { redirect: "error" });
      expect(res).toEqual(REFUSED);
    },
  );

  it('keeps a raw 304 from a custom fetchFn as an HTTP failure under "error"', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 304 }));
    const res = await createFetch({ fetchFn }).requestRaw("GET", "/x", { redirect: "error" });
    expect(res).toMatchObject({ ok: false, status: 304, error: "HTTP 304" });
    expect(res).not.toMatchObject({ code: "redirect" });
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

  it("refuses the native clone of an opaque-redirect response from a custom fetchFn", async () => {
    const r = route();
    const fetchFn: typeof fetch = async (input, init) => (await fetch(input, init)).clone();
    const res = await createFetch({ fetchFn }).requestRaw("POST", r.from, {
      body: { password: "x" },
      redirect: "error",
    });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual({ from: 1, to: 0 });
  });

  it("refuses a mode other than follow or error from JavaScript, before sending", async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    const manual = "manual" as unknown as RedirectMode;
    const res = await createFetch({ fetchFn }).requestRaw("GET", "/x", { redirect: manual });
    expect(res).toMatchObject({ ok: false, status: 0, code: "invalid" });
    expect(fetchFn).not.toHaveBeenCalled();
    expect(() => createFetch({ redirect: manual })).toThrow(TypeError);
  });

  it('refuses "manual" at compile time', () => {
    // @ts-expect-error -- the compiler refuses it; a JavaScript caller meets the run-time check
    const opts: RequestOptions = { redirect: "manual" };
    // @ts-expect-error -- the compiler refuses it; a JavaScript caller meets the run-time check
    const cfg: FetchConfig = { redirect: "manual" };
    expect([opts, cfg]).toHaveLength(2);
  });

  it("keeps an inherited or changing instance redirect mode as validated", async () => {
    const settings = Object.create({ redirect: "error" }) as FetchConfig;
    const inherited = route();
    const fromClass = await createFetch(settings).requestRaw("POST", inherited.from, {
      body: { password: "x" },
    });
    expect(fromClass).toEqual(REFUSED);
    expect(await inherited.hits()).toEqual({ from: 1, to: 0 });

    let reads = 0;
    const changing = {
      get redirect(): RedirectMode {
        return reads++ === 0 ? "error" : "follow";
      },
    };
    const r = route();
    const res = await createFetch(changing).requestRaw("POST", r.from, { body: { password: "x" } });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual({ from: 1, to: 0 });
  });

  it("keeps an inherited or changing per-request redirect mode through the verb helpers", async () => {
    const inheriting = (): RequestOptions => Object.create({ redirect: "error" }) as RequestOptions;
    const api = createFetch();
    const writes = [api.apiPostRaw, api.apiPutRaw, api.apiPatchRaw];
    for (const write of writes) {
      const r = route();
      expect(await write(r.from, { password: "x" }, inheriting())).toEqual(REFUSED);
      expect(await r.hits()).toEqual({ from: 1, to: 0 });
    }
    const r = route();
    expect(await api.apiPost(r.from, { password: "x" }, inheriting())).toBeNull();
    expect(await r.hits()).toEqual({ from: 1, to: 0 });

    let reads = 0;
    const changing = {
      get redirect(): RedirectMode {
        return reads++ === 0 ? "error" : "follow";
      },
    };
    const c = route();
    expect(await api.apiPostRaw(c.from, { password: "x" }, changing)).toEqual(REFUSED);
    expect(await c.hits()).toEqual({ from: 1, to: 0 });
  });
});
