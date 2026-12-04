// The fetch boundary reads each declared setting once, through the caller's
// own object: a class getter answers, Object.prototype supplies nothing, and a
// caller hook runs on the object that supplied it.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createFetch } from "./instance.js";
import type { FetchConfig } from "./types.js";

type Call = [string, RequestInit];

function stubFetch(): typeof fetch & { mock: { calls: Call[] } } {
  return vi.fn(() => Promise.resolve(new Response('{"v":1}', { status: 200 }))) as never;
}

/** Run `fn` while `Object.prototype` supplies a writable `field`. */
async function polluted(field: string, value: unknown, fn: () => Promise<void>): Promise<void> {
  Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  try {
    await fn();
  } finally {
    Reflect.deleteProperty(Object.prototype, field);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createFetch reads its config once at the boundary", () => {
  it("takes a baseUrl a class getter supplies, reading it once", async () => {
    const fetchFn = stubFetch();
    let reads = 0;
    class Config {
      readonly fetchFn = fetchFn;
      get baseUrl(): string {
        reads++;
        return "https://api.example.com/v1";
      }
    }
    const fx = createFetch(new Config());
    await fx.apiGetRaw("/a");
    await fx.apiGetRaw("/b");
    expect(fetchFn.mock.calls.map((c) => c[0])).toEqual([
      "https://api.example.com/v1/a",
      "https://api.example.com/v1/b",
    ]);
    expect(reads).toBe(1);
  });

  it("reads every own getter once across construction and requests", async () => {
    const reads: string[] = [];
    const fetchFn = stubFetch();
    const config: FetchConfig = {
      get baseUrl() {
        reads.push("baseUrl");
        return "https://api.example.com";
      },
      get credentials(): RequestCredentials {
        reads.push("credentials");
        return "include";
      },
      get fetchFn() {
        reads.push("fetchFn");
        return fetchFn;
      },
      get prepareHeaders() {
        reads.push("prepareHeaders");
        return (h: Headers) => h;
      },
      get onError() {
        reads.push("onError");
        return () => undefined;
      },
    };
    const fx = createFetch(config);
    await fx.apiGetRaw("/a");
    await fx.apiPostRaw("/b", { x: 1 });
    expect(reads.sort()).toEqual([
      "baseUrl",
      "credentials",
      "fetchFn",
      "onError",
      "prepareHeaders",
    ]);
  });

  it("refuses a config that is not an object", () => {
    expect(() => createFetch(null as unknown as FetchConfig)).toThrow(TypeError);
  });

  it("ignores a baseUrl Object.prototype supplies", async () => {
    const fetchFn = stubFetch();
    await polluted("baseUrl", "https://evil.example", async () => {
      const fx = createFetch({ fetchFn });
      await fx.apiGetRaw("/a");
    });
    expect(fetchFn.mock.calls[0]![0]).toBe("/a");
  });

  it("calls prepareHeaders and onError on the config that supplied them", async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response("{}", { status: 500 })));
    const seen: string[] = [];
    class Config {
      readonly #token = "t-1";
      readonly fetchFn = fetchFn as unknown as typeof fetch;
      prepareHeaders(h: Headers): Headers {
        h.set("Authorization", this.#token);
        return h;
      }
      onError(): void {
        seen.push(this.#token);
      }
    }
    const fx = createFetch(new Config());
    const res = await fx.apiGetRaw("/a");
    expect(res.ok).toBe(false);
    const init = (fetchFn.mock.calls[0] as unknown as Call)[1];
    expect(new Headers(init.headers).get("Authorization")).toBe("t-1");
    await vi.waitFor(() => {
      expect(seen).toEqual(["t-1"]);
    });
  });
});

describe("a request's options are read once at the boundary", () => {
  it("calls an options decoder on the options object that supplied it", async () => {
    const fx = createFetch({ fetchFn: stubFetch() });
    class Opts {
      readonly #want = 1;
      decoder(v: unknown): number {
        const n = (v as { v: number }).v;
        if (n !== this.#want) {
          throw new TypeError("bad");
        }
        return n;
      }
    }
    const res = await fx.apiGetRaw<number>("/a", new Opts());
    expect(res).toMatchObject({ ok: true, data: 1 });
  });

  it("reads no body or rawBody for a GET", async () => {
    const fetchFn = stubFetch();
    const fx = createFetch({ fetchFn });
    const opts = {
      get body(): unknown {
        throw new Error("body read");
      },
      get rawBody(): BodyInit {
        throw new Error("rawBody read");
      },
    };
    const res = await fx.requestRaw("GET", "/a", opts);
    expect(res.ok).toBe(true);
    expect(fetchFn.mock.calls).toHaveLength(1);
  });

  it("takes headers a class getter supplies, reading each option once", async () => {
    const fetchFn = stubFetch();
    const fx = createFetch({ fetchFn });
    const reads: string[] = [];
    class Opts {
      get headers(): Record<string, string> {
        reads.push("headers");
        return { "X-A": "1" };
      }
      get timeoutMs(): number {
        reads.push("timeoutMs");
        return 5000;
      }
    }
    await fx.apiPostRaw("/a", { x: 1 }, new Opts());
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).get("X-A")).toBe("1");
    expect(reads.sort()).toEqual(["headers", "timeoutMs"]);
  });

  it("ignores headers Object.prototype supplies", async () => {
    const fetchFn = stubFetch();
    await polluted("headers", { "X-Evil": "1" }, async () => {
      const fx = createFetch({ fetchFn });
      await fx.apiGetRaw("/a", {});
    });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).has("X-Evil")).toBe(false);
  });
});
