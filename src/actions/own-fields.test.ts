// configureApi takes baseUrl and redirect, and a request spec takes headers,
// only from the object's own properties, so a polluted Object.prototype
// cannot choose where an action's request goes, what it carries or its
// redirect mode.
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
    expect(fetchFn.mock.calls[0]![0]).toBe("/items/1");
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

  it("calls prepareHeaders as a method of its config", async () => {
    const fetchFn = okFetch();
    class Config {
      readonly #token = "t-1";
      readonly fetchFn = fetchFn;
      prepareHeaders(h: Headers): Headers {
        h.set("Authorization", this.#token);
        return h;
      }
    }
    configureApi(new Config());
    await send({ method: "GET", path: "/items/1" });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).get("Authorization")).toBe("t-1");
  });
});
