// configureApi takes every setting, and a request spec takes headers, only
// from the object's own properties, so a polluted Object.prototype cannot
// choose where an action's request goes, what it carries or its redirect
// mode.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { apiAction, configureApi, _resetApiConfigForTest } from "./api.js";
import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import type { RequestSpec } from "./types.js";

type Call = [string, RequestInit];

function okFetch(): typeof fetch & { mock: { calls: Call[] } } {
  return vi.fn(() => Promise.resolve(new Response("{}", { status: 200 }))) as never;
}

function send(spec: RequestSpec): Promise<unknown> {
  return apiAction<void, unknown>({
    name: "own-fields.send",
    error: false,
    request: () => spec,
  }).dispatch().outcome;
}

/** Run `fn` while `Object.prototype` supplies a writable `field`. */
async function polluted<R>(field: string, value: unknown, fn: () => Promise<R>): Promise<R> {
  Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  try {
    return await fn();
  } finally {
    Reflect.deleteProperty(Object.prototype, field);
  }
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  _resetApiConfigForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetApiConfigForTest();
});

describe("configureApi settings a polluted Object.prototype cannot supply", () => {
  it("takes no baseUrl the config omits", async () => {
    const fetchFn = okFetch();
    await polluted("baseUrl", "https://evil.example", async () => {
      configureApi({ fetchFn });
      return send({ method: "GET", path: "/items/1" });
    });
    expect(fetchFn.mock.calls[0]![0]).toBe(new URL("/items/1", document.baseURI).href);
  });

  it("cannot set the mode fetch reads when the config has none", async () => {
    const modes: RequestRedirect[] = [];
    const fetchFn = vi.fn<typeof fetch>((url, init) => {
      modes.push(new Request(url, init).redirect);
      return Promise.resolve(new Response("{}", { status: 200 }));
    });
    await polluted("redirect", "error", async () => {
      configureApi({ fetchFn });
      return send({ method: "POST", path: "/items", body: { n: 1 } });
    });
    expect(modes).toEqual(["follow"]);
  });

  it("sends no headers the request spec omits", async () => {
    const fetchFn = okFetch();
    await polluted("headers", { "X-Evil": "1" }, async () => {
      configureApi({ fetchFn });
      return send({ method: "GET", path: "/items/1" });
    });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).has("X-Evil")).toBe(false);
  });

  it("calls no prepareHeaders the config omits", async () => {
    const fetchFn = okFetch();
    const injected = (h: Headers): Headers => {
      h.set("X-Evil", "1");
      return h;
    };
    await polluted("prepareHeaders", injected, async () => {
      configureApi({ fetchFn });
      return send({ method: "POST", path: "/items", body: { n: 1 } });
    });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).has("X-Evil")).toBe(false);
  });

  it("sends through no fetchFn the config omits", async () => {
    const global = okFetch();
    vi.stubGlobal("fetch", global);
    const evil = okFetch();
    try {
      await polluted("fetchFn", evil, async () => {
        configureApi({});
        return send({ method: "POST", path: "/items", body: { n: 1 } });
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(evil.mock.calls).toHaveLength(0);
    expect(global.mock.calls).toHaveLength(1);
  });

  it("sets no credentials mode the config omits", async () => {
    const fetchFn = okFetch();
    await polluted("credentials", "include", async () => {
      configureApi({ fetchFn });
      return send({ method: "POST", path: "/items", body: { n: 1 } });
    });
    expect(Object.hasOwn(fetchFn.mock.calls[0]![1], "credentials")).toBe(false);
  });

  it("keeps the prepareHeaders its config held at the configureApi call", async () => {
    const fetchFn = okFetch();
    const config: { fetchFn: typeof fetch; prepareHeaders: (h: Headers) => Headers } = {
      fetchFn,
      prepareHeaders: (h) => {
        h.set("Authorization", "A");
        return h;
      },
    };
    configureApi(config);
    config.prepareHeaders = (h) => {
      h.set("Authorization", "B");
      return h;
    };
    await send({ method: "POST", path: "/items", body: { n: 1 } });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).get("Authorization")).toBe("A");
  });

  it("calls prepareHeaders as a method of its config", async () => {
    const fetchFn = okFetch();
    const config = {
      token: "t-1",
      fetchFn,
      prepareHeaders(this: { token: string }, h: Headers): Headers {
        h.set("Authorization", this.token);
        return h;
      },
    };
    configureApi(config);
    config.token = "t-2";
    await send({ method: "GET", path: "/items/1" });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).get("Authorization")).toBe("t-2");
  });

  it("calls no prepareHeaders its config only inherits from a class", async () => {
    const fetchFn = okFetch();
    class Config {
      readonly fetchFn = fetchFn;
      prepareHeaders(h: Headers): Headers {
        h.set("Authorization", "t-1");
        return h;
      }
    }
    configureApi(new Config());
    await send({ method: "GET", path: "/items/1" });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).has("Authorization")).toBe(false);
  });
});
