import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { retryNetwork } from "./error.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});

afterEach(() => {
  _resetApiConfigForTest();
});

// vitest.config.ts's redirect fixture: /__redirect/from/<id> answers 307 to
// /__redirect/to/<id>, and /__redirect/hits/<id> reports both counts.
describe("apiAction and a refused redirect", () => {
  it('fails with code "redirect", is not retried, and never reaches the target', async () => {
    const id = crypto.randomUUID();
    configureApi({ redirect: "error" });
    const action = apiAction<void, unknown>({
      name: "test.redirect.refused",
      retryable: retryNetwork,
      retry: { count: 2, delay: 1 },
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { status: 0, code: "redirect", message: "redirect refused" },
    });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0 });
  });

  it("keeps the redirect mode configureApi read once", async () => {
    const id = crypto.randomUUID();
    let reads = 0;
    configureApi({
      get redirect(): "follow" | "error" {
        return reads++ === 0 ? "error" : "follow";
      },
    });
    const action = apiAction<void, unknown>({
      name: "test.redirect.configured-once",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0 });
  });

  it("keeps the configuration a dispatch started with while prepareHeaders is pending", async () => {
    const id = crypto.randomUUID();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const pending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    configureApi({
      redirect: "error",
      prepareHeaders: async () => {
        entered();
        await gate;
        return undefined;
      },
    });
    const action = apiAction<void, unknown>({
      name: "test.redirect.reconfigured-headers",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const dispatched = action.dispatch();
    await pending;
    configureApi({ redirect: "follow" });
    release();
    const outcome = await dispatched.outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0 });
  });

  it("keeps the configuration a dispatch started with across a retry backoff", async () => {
    const id = crypto.randomUUID();
    let calls = 0;
    const fetchFn: typeof fetch = (input, init) => {
      calls++;
      return calls === 1 ? Promise.reject(new TypeError("offline")) : fetch(input, init);
    };
    configureApi({ redirect: "error", fetchFn });
    const action = apiAction<void, unknown>({
      name: "test.redirect.reconfigured-backoff",
      retryable: retryNetwork,
      networkMode: "always",
      retry: {
        count: 1,
        delay: () => {
          configureApi({ redirect: "follow" });
          return 1;
        },
      },
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const outcome = await action.dispatch().outcome;
    expect(calls).toBe(2);
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0 });
  });
});

// The fixture's second server, another origin, so the request is preflighted.
async function otherOrigin(): Promise<string> {
  return ((await (await fetch("/__redirect/origin")).json()) as { origin: string }).origin;
}

describe("apiAction and a redirect it cannot observe", () => {
  async function crossOrigin(id: string, retry: boolean) {
    configureApi({ baseUrl: await otherOrigin(), redirect: "error" });
    return apiAction<void, unknown>({
      name: `test.redirect.cross-origin.${String(retry)}`,
      ...(retry ? { retryable: retryNetwork, retry: { count: 2, delay: 1 } } : {}),
      networkMode: "always",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
  }

  it("repeats the write under retryNetwork when CORS hides the 307", async () => {
    const id = crypto.randomUUID();
    const outcome = await (await crossOrigin(id, true)).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "network" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 3, to: 0 });
  });

  it("sends the write once when the action sets no retry", async () => {
    const id = crypto.randomUUID();
    const outcome = await (await crossOrigin(id, false)).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "network" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0 });
  });
});
