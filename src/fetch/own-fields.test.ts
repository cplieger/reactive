// createFetch takes baseUrl, and a request takes headers, only from the
// object's own properties, so a polluted Object.prototype cannot choose where
// a request goes or what it carries. redirect.test.ts covers redirect.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createFetch } from "./instance.js";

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

describe("settings a polluted Object.prototype cannot supply", () => {
  it("takes no baseUrl the config omits", async () => {
    const fetchFn = stubFetch();
    await polluted("baseUrl", "https://evil.example", async () => {
      await createFetch({ fetchFn }).apiGetRaw("/a");
    });
    expect(fetchFn.mock.calls[0]![0]).toBe("/a");
  });

  it("sends no headers the options omit", async () => {
    const fetchFn = stubFetch();
    await polluted("headers", { "X-Evil": "1" }, async () => {
      await createFetch({ fetchFn }).apiGetRaw("/a", {});
    });
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).has("X-Evil")).toBe(false);
  });
});
