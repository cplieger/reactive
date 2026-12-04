import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { apiAction, configureApi, _resetApiConfigForTest } from "./api.js";
import type { ApiConfig } from "./api.js";
import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { retryNetwork } from "./error.js";
import { subscribe } from "./registry.js";

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});

// vitest.config.ts's redirect fixture: /__redirect/from/<id> answers 307 to
// /__redirect/to/<id>, and /__redirect/hits/<id> reports both counts and what
// each from hit was sent, then forgets the id. afterEach reads every id a test
// allocated, so none is left behind when an assertion fails before its own read.
const allocated: string[] = [];

const WRITE = { method: "POST", body: '{"password":"x"}' };

function newId(): string {
  const id = crypto.randomUUID();
  allocated.push(id);
  return id;
}

afterEach(async () => {
  _resetApiConfigForTest();
  await Promise.all(allocated.splice(0).map((id) => fetch(`/__redirect/hits/${id}`)));
});

describe("apiAction and a refused redirect", () => {
  it('fails with code "redirect", is not retried, and never reaches the target', async () => {
    const id = newId();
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
    expect(hits).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("keeps the redirect mode configureApi read once", async () => {
    const id = newId();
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
    expect(hits).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("reads an inherited configureApi redirect mode once", async () => {
    const id = newId();
    let reads = 0;
    const settings = Object.create({
      get redirect(): "follow" | "error" {
        reads++;
        return "error";
      },
    }) as ApiConfig;
    configureApi(settings);
    const action = apiAction<void, unknown>({
      name: "test.redirect.configured-inherited",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toEqual({
      from: 1,
      to: 0,
      sent: [WRITE],
    });
    expect(reads).toBe(1);
  });

  it("keeps the previous redirect mode when configureApi refuses a mode", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    expect(() => configureApi({ redirect: "manual" as never })).toThrow(TypeError);
    const action = apiAction<void, unknown>({
      name: "test.redirect.refused-config",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toEqual({
      from: 1,
      to: 0,
      sent: [WRITE],
    });
  });

  it("keeps the configuration a dispatch started with while prepareHeaders is pending", async () => {
    const id = newId();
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
    expect(hits).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("keeps each backend's adapter, base URL, prepareHeaders and mode across a retry backoff, and a fresh dispatch takes B's", async () => {
    const id = newId();
    interface Sent {
      adapter: string;
      url: string;
      backend: string | null;
      redirect: RequestRedirect | undefined;
    }
    const sent: Sent[] = [];
    const record = (adapter: string, input: RequestInfo | URL, init?: RequestInit) => {
      const backend = new Headers(init?.headers).get("X-Backend");
      sent.push({ adapter, url: String(input), backend, redirect: init?.redirect });
    };
    let callsA = 0;
    const fetchA: typeof fetch = (input, init) => {
      record("A", input, init);
      callsA++;
      return callsA === 1 ? Promise.reject(new TypeError("offline")) : fetch(input, init);
    };
    const fetchB: typeof fetch = (input, init) => {
      record("B", input, init);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const baseA = location.origin;
    const baseB = "https://backend-b.invalid";
    const backend = (name: string) => (headers: Headers) => {
      headers.set("X-Backend", name);
      return undefined;
    };
    configureApi({
      baseUrl: baseA,
      redirect: "error",
      fetchFn: fetchA,
      prepareHeaders: backend("A"),
    });
    const action = apiAction<string, unknown>({
      name: "test.redirect.reconfigured-backoff",
      retryable: retryNetwork,
      networkMode: "always",
      retry: {
        count: 1,
        delay: () => {
          configureApi({
            baseUrl: baseB,
            redirect: "follow",
            fetchFn: fetchB,
            prepareHeaders: backend("B"),
          });
          return 1;
        },
      },
      error: false,
      request: (to) => ({
        method: "POST",
        path: `/__redirect/from/${to}`,
        body: { password: "x" },
      }),
    });
    const outcome = await action.dispatch(id).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toEqual({
      from: 1,
      to: 0,
      sent: [WRITE],
    });

    expect(await action.dispatch("fresh").outcome).toMatchObject({ status: "success" });
    const attemptA = {
      adapter: "A",
      url: `${baseA}/__redirect/from/${id}`,
      backend: "A",
      redirect: "manual",
    };
    expect(sent).toEqual([
      attemptA,
      attemptA,
      { adapter: "B", url: `${baseB}/__redirect/from/fresh`, backend: "B", redirect: "follow" },
    ]);
  });

  it("calls prepareHeaders with its config as this", async () => {
    const receivers: unknown[] = [];
    const config = {
      fetchFn: () => Promise.resolve(new Response("{}", { status: 200 })),
      prepareHeaders: function (this: unknown) {
        receivers.push(this);
        return undefined;
      },
    };
    configureApi(config);
    const action = apiAction<void, unknown>({
      name: "test.redirect.headers-receiver",
      request: () => ({ method: "GET", path: "/items" }),
    });
    expect(await action.dispatch().outcome).toMatchObject({ status: "success" });
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(config);
  });
});

// Each case configures "error", reconfigures "follow" after dispatch() returns
// or from a callback the dispatch runs before its first attempt, and expects
// the write refused at the origin with nothing sent to the target.
describe("apiAction under a polluted Object.prototype", () => {
  it("keeps configureApi's redirect mode on a request the action gives no options", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    const action = apiAction<void, unknown>({
      name: "test.redirect.polluted",
      error: false,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
    Object.defineProperty(Object.prototype, "redirect", {
      value: "follow",
      writable: true,
      configurable: true,
    });
    let outcome: unknown;
    try {
      outcome = await action.dispatch().outcome;
    } finally {
      Reflect.deleteProperty(Object.prototype, "redirect");
    }
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toEqual({
      from: 1,
      to: 0,
      sent: [WRITE],
    });
  });
});

// Each case pollutes Object.prototype across configureApi and the dispatch.
describe("apiAction settings under a polluted Object.prototype", () => {
  async function polluted<R>(fields: Record<string, unknown>, fn: () => Promise<R>): Promise<R> {
    for (const [field, value] of Object.entries(fields)) {
      Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
    }
    try {
      return await fn();
    } finally {
      for (const field of Object.keys(fields)) {
        Reflect.deleteProperty(Object.prototype, field);
      }
    }
  }

  function send(id: string, method: "POST" | "DELETE", body?: unknown) {
    return apiAction<void, unknown>({
      name: `test.redirect.settings.${id}`,
      error: false,
      // An omitted body is absent, never an own undefined.
      request: () => {
        const path = `/__redirect/to/${id}`;
        return body === undefined ? { method, path } : { method, path, body };
      },
    }).dispatch().outcome;
  }

  it("takes no configureApi setting the config omits", async () => {
    const id = newId();
    const fetchFn = vi.fn<typeof fetch>();
    const prepareHeaders = vi.fn<NonNullable<ApiConfig["prepareHeaders"]>>();
    const outcome = await polluted(
      { baseUrl: "https://polluted.invalid", credentials: "include", fetchFn, prepareHeaders },
      async () => {
        configureApi({ redirect: "error" });
        return send(id, "POST", { password: "x" });
      },
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(prepareHeaders).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ status: "success" });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toMatchObject({ from: 0, to: 1 });
  });

  it("sends no body or raw body the request omits", async () => {
    const del = newId();
    const post = newId();
    await polluted({ body: "smuggled" }, () => send(del, "DELETE"));
    await polluted({ rawBody: "smuggled" }, () => send(post, "POST", { password: "x" }));
    const hits = async (id: string) => (await fetch(`/__redirect/hits/${id}`)).json();
    expect(await hits(del)).toEqual({ from: 0, to: 1, method: "DELETE", body: "" });
    expect(await hits(post)).toEqual({
      from: 0,
      to: 1,
      method: "POST",
      body: '{"password":"x"}',
    });
  });
});

describe("apiAction keeps the configuration dispatch() was called under", () => {
  async function expectRefused(id: string, outcome: Promise<unknown>) {
    expect(await outcome).toMatchObject({
      status: "error",
      error: { status: 0, code: "redirect" },
    });
    expect(await (await fetch(`/__redirect/hits/${id}`)).json()).toEqual({
      from: 1,
      to: 0,
      sent: [WRITE],
    });
  }

  function write(id: string, extra: { scope?: string; optimistic?: () => undefined }) {
    return apiAction<void, unknown>({
      name: `test.redirect.entry.${id}`,
      error: false,
      ...extra,
      request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
    });
  }

  it("through a scope queue", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    const dispatched = write(id, { scope: "redirect-entry" }).dispatch();
    configureApi({ redirect: "follow" });
    await expectRefused(id, dispatched.outcome);
  });

  it("through an optimistic callback", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    const action = write(id, {
      optimistic: () => {
        configureApi({ redirect: "follow" });
        return undefined;
      },
    });
    await expectRefused(id, action.dispatch().outcome);
  });

  it("through a pending-state listener", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    const stop = subscribe((instance) => {
      if (instance.status === "pending") {
        configureApi({ redirect: "follow" });
      }
    });
    try {
      await expectRefused(id, write(id, {}).dispatch().outcome);
    } finally {
      stop();
    }
  });
});

// The fixture's second server, another origin, so the request is preflighted.
// Its from/<id> hides the 307 from the browser; its follow/<id> answers the
// same 307 to the same target with CORS allowed.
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

  it("delivers the write to the target when the cross-origin 307 allows CORS and is followed", async () => {
    const id = newId();
    configureApi({ baseUrl: await otherOrigin() });
    const action = apiAction<void, unknown>({
      name: "test.redirect.cross-origin.follow",
      networkMode: "always",
      error: false,
      request: () => ({
        method: "POST",
        path: `/__redirect/follow/${id}`,
        body: { password: "x" },
      }),
    });
    expect(await action.dispatch().outcome).toMatchObject({ status: "success" });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 1, ...WRITE, sent: [WRITE] });
  });

  it('refuses the readable cross-origin 307 under "error" and retryNetwork, sending the write once', async () => {
    const id = newId();
    configureApi({ baseUrl: await otherOrigin(), redirect: "error" });
    const action = apiAction<void, unknown>({
      name: "test.redirect.cross-origin.refused",
      retryable: retryNetwork,
      retry: { count: 2, delay: 1 },
      networkMode: "always",
      error: false,
      request: () => ({
        method: "POST",
        path: `/__redirect/follow/${id}`,
        body: { password: "x" },
      }),
    });
    const outcome = await action.dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("repeats the write under retryNetwork when CORS hides the 307", async () => {
    const id = newId();
    const outcome = await (await crossOrigin(id, true)).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "network" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 3, to: 0, sent: [WRITE, WRITE, WRITE] });
  });

  it("sends the write once when the action sets no retry", async () => {
    const id = newId();
    const outcome = await (await crossOrigin(id, false)).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "network" } });
    const hits = (await (await fetch(`/__redirect/hits/${id}`)).json()) as unknown;
    expect(hits).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });
});
