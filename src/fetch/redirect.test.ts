import { afterEach, describe, expect, it, vi } from "vitest";

import { createFetch } from "./instance.js";
import type { FetchInstance } from "./instance.js";
import type { FetchConfig, RedirectMode, RequestOptions } from "./types.js";

// vitest.config.ts's redirect fixture: /__redirect/from/<id> answers 307 to
// /__redirect/to/<id>, which echoes its hit counts and the method and body it
// received; /__redirect/hits/<id> reports the counts and what each from hit
// was sent, then forgets the id.
// afterEach reads every id a test allocated, so none is left behind when the
// test reads its result from the echo or fails before its own read.
interface Sent {
  method: string;
  body: string;
}

interface Hits {
  from: number;
  to: number;
  method?: string;
  body?: string;
  sent?: Sent[];
}

const PASSWORD = '{"password":"x"}';

/** The hits of a write refused at its origin, which received `method` and the password body. */
function refusedAt(method = "POST"): Hits {
  return { from: 1, to: 0, sent: [{ method, body: PASSWORD }] };
}

const FOLLOWED = { from: 1, to: 1, method: "POST", body: '{"password":"x"}' };

const allocated: string[] = [];

afterEach(async () => {
  await Promise.all(allocated.splice(0).map((id) => fetch(`/__redirect/hits/${id}`)));
});

function route(): { from: string; to: string; fail: string; hits: () => Promise<Hits> } {
  const id = crypto.randomUUID();
  allocated.push(id);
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
    expect(await r.hits()).toEqual(refusedAt());
  });

  it("applies the instance's redirect mode to every request", async () => {
    const r = route();
    const res = await createFetch({ redirect: "error" }).requestRaw("POST", r.from, {
      body: { password: "x" },
    });
    expect(res).toEqual(REFUSED);
    expect(await r.hits()).toEqual(refusedAt());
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
    expect(await r.hits()).toEqual(refusedAt());
  });

  it("sends a call under the mode its options held when it was made", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const api = createFetch({
      prepareHeaders: async () => {
        if (first) {
          first = false;
          await gate;
        }
        return undefined;
      },
    });
    const refused = route();
    const followed = route();
    const opts: { body: unknown; redirect: RedirectMode } = {
      body: { password: "x" },
      redirect: "error",
    };
    const pending = api.requestRaw("POST", refused.from, opts);
    opts.redirect = "follow";
    const second = api.requestRaw<Hits>("POST", followed.from, opts);
    release();
    expect(await pending).toEqual(REFUSED);
    expect(await refused.hits()).toEqual(refusedAt());
    expect(await second).toMatchObject({ ok: true, status: 200, data: FOLLOWED });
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
    expect(await r.hits()).toEqual(refusedAt());
  });

  it('refuses "manual" at compile time', () => {
    // @ts-expect-error -- RedirectMode leaves out "manual"
    const opts: RequestOptions = { redirect: "manual" };
    // @ts-expect-error -- RedirectMode leaves out "manual"
    const cfg: FetchConfig = { redirect: "manual" };
    expect([opts, cfg]).toHaveLength(2);
  });
});

describe("a per-request redirect mode through each helper", () => {
  const body = { password: "x" };
  const same = (v: unknown): unknown => v;

  const writes: [
    string,
    string,
    (api: FetchInstance, p: string, o: RequestOptions) => Promise<unknown>,
    unknown,
  ][] = [
    ["request", "POST", (api, p, o) => api.request("POST", p, Object.assign(o, { body })), null],
    [
      "requestRaw",
      "POST",
      (api, p, o) => api.requestRaw("POST", p, Object.assign(o, { body })),
      REFUSED,
    ],
    ["apiPostRaw", "POST", (api, p, o) => api.apiPostRaw(p, body, o), REFUSED],
    ["apiPutRaw", "PUT", (api, p, o) => api.apiPutRaw(p, body, o), REFUSED],
    ["apiPatchRaw", "PATCH", (api, p, o) => api.apiPatchRaw(p, body, o), REFUSED],
    [
      "apiDeleteRaw",
      "DELETE",
      (api, p, o) => api.apiDeleteRaw(p, Object.assign(o, { body })),
      REFUSED,
    ],
    ["apiPost", "POST", (api, p, o) => api.apiPost(p, body, o), null],
    ["apiPut", "PUT", (api, p, o) => api.apiPut(p, body, o), null],
    ["apiPatch", "PATCH", (api, p, o) => api.apiPatch(p, body, o), null],
    ["apiDelete", "DELETE", (api, p, o) => api.apiDelete(p, Object.assign(o, { body })), null],
    ["apiPostTyped", "POST", (api, p, o) => api.apiPostTyped(p, body, same, o), null],
  ];

  it.each(writes)(
    "is taken through %s, sending %s and its body",
    async (_name, method, write, refused) => {
      const r = route();
      expect(await write(createFetch(), r.from, { redirect: "error" })).toEqual(refused);
      expect(await r.hits()).toEqual(refusedAt(method));
    },
  );

  it("treats null options from JavaScript as absent in every helper", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response('{"n":1}', { headers: { "Content-Type": "application/json" } })),
    );
    const api = createFetch({ fetchFn });
    const none = null as unknown as RequestOptions;
    const data = { n: 1 };
    const plain: [string, () => Promise<unknown>][] = [
      ["apiGet", () => api.apiGet("/x", none)],
      ["apiDelete", () => api.apiDelete("/x", none)],
      ["apiPost", () => api.apiPost("/x", body, none)],
      ["apiPut", () => api.apiPut("/x", body, none)],
      ["apiPatch", () => api.apiPatch("/x", body, none)],
      ["apiGetTyped", () => api.apiGetTyped("/x", same, none)],
      ["apiPostTyped", () => api.apiPostTyped("/x", body, same, none)],
      ["request", () => api.request("POST", "/x", none)],
    ];
    for (const [name, call] of plain) {
      expect(await call(), name).toEqual(data);
    }
    const raw: [string, () => Promise<unknown>][] = [
      ["apiGetRaw", () => api.apiGetRaw("/x", none)],
      ["apiDeleteRaw", () => api.apiDeleteRaw("/x", none)],
      ["apiPostRaw", () => api.apiPostRaw("/x", body, none)],
      ["apiPutRaw", () => api.apiPutRaw("/x", body, none)],
      ["apiPatchRaw", () => api.apiPatchRaw("/x", body, none)],
      ["requestRaw", () => api.requestRaw("POST", "/x", none)],
    ];
    for (const [name, call] of raw) {
      expect(await call(), name).toMatchObject({ ok: true, status: 200, data });
    }
    expect(fetchFn.mock.calls[2]?.[1]?.body).toBe(JSON.stringify(body));
  });
});

/** Run `fn` while `Object.prototype` supplies a writable `field`. */
async function withPolluted<R>(field: string, value: unknown, fn: () => Promise<R>): Promise<R> {
  Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  try {
    return await fn();
  } finally {
    Reflect.deleteProperty(Object.prototype, field);
  }
}

describe("a polluted Object.prototype", () => {
  const body = { password: "x" };

  it("cannot override an instance's redirect mode on a write given no options", async () => {
    const api = createFetch({ redirect: "error" });
    const raw = route();
    const plain = route();
    const typed = route();
    const results = await withPolluted("redirect", "follow", async () => [
      await api.apiPostRaw(raw.from, body),
      await api.apiPost(plain.from, body),
      await api.apiPostTyped(typed.from, body, (v: unknown) => v),
    ]);
    expect(results).toEqual([REFUSED, null, null]);
    for (const r of [raw, plain, typed]) {
      expect(await r.hits()).toEqual(refusedAt());
    }
  });

  it("cannot override an instance's redirect mode on a call given an options literal", async () => {
    const api = createFetch({ redirect: "error" });
    const plain = route();
    const core = route();
    const raw = route();
    const results = await withPolluted("redirect", "follow", async () => [
      await api.apiPost(plain.from, body, { headers: { "X-Test": "1" } }),
      await api.request("POST", core.from, { body }),
      await api.apiPostRaw(raw.from, body, { signal: new AbortController().signal }),
    ]);
    expect(results).toEqual([null, null, REFUSED]);
    for (const r of [plain, core, raw]) {
      expect(await r.hits()).toEqual(refusedAt());
    }
  });

  it("cannot set the mode fetch reads for a request that has none", async () => {
    const modes: RequestRedirect[] = [];
    const fetchFn = vi.fn<typeof fetch>((url, init) => {
      modes.push(new Request(url, init).redirect);
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await withPolluted("redirect", "error", () =>
      createFetch({ fetchFn }).requestRaw("POST", "/x", { body }),
    );
    expect(modes).toEqual(["follow"]);
  });
});
