// configureApi and debouncedDispatch read each declared setting once, through
// the caller's own object: a class getter answers, Object.prototype supplies
// nothing, and a caller hook runs on the object that supplied it.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { apiAction, configureApi, _resetApiConfigForTest } from "./api.js";
import { defineAction, _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { debouncedDispatch } from "./debounce.js";

type Call = [string, RequestInit];

function okFetch(): typeof fetch & { mock: { calls: Call[] } } {
  return vi.fn(() => Promise.resolve(new Response("{}", { status: 200 }))) as never;
}

function getAction() {
  return apiAction<string>({
    name: "snapshot.get",
    request: (id) => ({ method: "GET", path: `/items/${id}` }),
  });
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  _resetApiConfigForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("configureApi reads its config once at the boundary", () => {
  it("takes a baseUrl a class getter supplies, reading it once", async () => {
    const fetchFn = okFetch();
    let reads = 0;
    class Config {
      readonly fetchFn = fetchFn;
      get baseUrl(): string {
        reads++;
        return "https://api.example.com";
      }
    }
    configureApi(new Config());
    const action = getAction();
    await action.dispatch("1");
    await action.dispatch("2");
    expect(fetchFn.mock.calls.map((c) => c[0])).toEqual([
      "https://api.example.com/items/1",
      "https://api.example.com/items/2",
    ]);
    expect(reads).toBe(1);
  });

  it("ignores a baseUrl Object.prototype supplies", async () => {
    const fetchFn = okFetch();
    Object.defineProperty(Object.prototype, "baseUrl", {
      value: "https://evil.example",
      writable: true,
      configurable: true,
    });
    try {
      configureApi({ fetchFn });
      await getAction().dispatch("1");
    } finally {
      Reflect.deleteProperty(Object.prototype, "baseUrl");
    }
    expect(fetchFn.mock.calls[0]![0]).toBe("/items/1");
  });

  it("calls prepareHeaders on the config that supplied it", async () => {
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
    await getAction().dispatch("1");
    expect(new Headers(fetchFn.mock.calls[0]![1].headers).get("Authorization")).toBe("t-1");
  });
});

describe("debouncedDispatch reads its options once at construction", () => {
  it("keeps the wait it read when the getter later answers differently", () => {
    vi.useFakeTimers();
    const run = vi.fn(async (a: string) => a);
    const action = defineAction({ name: "snapshot.debounce", run });
    let wait = 100;
    let reads = 0;
    const opts = {
      get wait(): number {
        reads++;
        return wait;
      },
    };
    const debounced = debouncedDispatch(action, opts);
    wait = 10_000;
    debounced("a");
    vi.advanceTimersByTime(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(reads).toBe(1);
  });

  it("ignores a wait Object.prototype supplies", () => {
    vi.useFakeTimers();
    const run = vi.fn(async (a: string) => a);
    const action = defineAction({ name: "snapshot.debounce.polluted", run });
    Object.defineProperty(Object.prototype, "wait", {
      value: 10_000,
      writable: true,
      configurable: true,
    });
    let debounced;
    try {
      debounced = debouncedDispatch(action, {} as { wait: number });
    } finally {
      Reflect.deleteProperty(Object.prototype, "wait");
    }
    debounced("a");
    vi.advanceTimersByTime(0);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
