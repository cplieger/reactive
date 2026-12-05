// configureApi refuses a config that is not an object, apiAction's own
// records stay right under a polluted Object.prototype, prepareHeaders has
// the last word on the headers, a spec carries one body, a sensitive action
// is never retried, and a builder refuses a request or command that is not a
// function.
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
import { configureTransport, transportAction, _resetTransportForTest } from "./transport.js";
import { ActionError, retryNetwork, toActionError } from "./error.js";
import type { RequestSpec } from "./types.js";

type Call = [string, RequestInit];

function okFetch(): typeof fetch & { mock: { calls: Call[] } } {
  return vi.fn(() => Promise.resolve(new Response("{}", { status: 200 }))) as never;
}

// vitest.config.ts's redirect fixture, as redirect-retry.test.ts uses it.
const allocated: string[] = [];

const WRITE = { method: "POST", body: '{"password":"x"}' };

function newId(): string {
  const id = crypto.randomUUID();
  allocated.push(id);
  return id;
}

async function hits(id: string): Promise<unknown> {
  return (await fetch(`/__redirect/hits/${id}`)).json();
}

function postAction(id: string, name: string) {
  return apiAction<void, unknown>({
    name,
    retryable: retryNetwork,
    retry: { count: 2, delay: 1 },
    error: false,
    request: () => ({ method: "POST", path: `/__redirect/from/${id}`, body: { password: "x" } }),
  });
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});

afterEach(async () => {
  _resetApiConfigForTest();
  _resetTransportForTest();
  vi.restoreAllMocks();
  await Promise.all(allocated.splice(0).map((id) => fetch(`/__redirect/hits/${id}`)));
});

describe("configureApi refuses a config that is not an object", () => {
  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "x"],
  ])("throws a TypeError on %s and keeps the previous config", async (_label, bad) => {
    const id = newId();
    configureApi({ redirect: "error" });
    expect(() => {
      configureApi(bad as unknown as ApiConfig);
    }).toThrow(TypeError);
    const outcome = await postAction(id, "test.boundary.kept").dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await hits(id)).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("takes {} as the explicit empty config", async () => {
    const fetchFn = okFetch();
    configureApi({ fetchFn });
    configureApi({});
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.empty",
      error: false,
      request: () => ({ method: "GET", path: `/__redirect/hits/${newId()}` }),
    }).dispatch().outcome;
    expect(outcome.status).toBe("success");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("the library's own error records under a polluted Object.prototype", () => {
  // An accessor that drops every write and answers "network" turns an
  // assigned code into a retryable one.
  function polluteCode(): () => void {
    Object.defineProperty(Object.prototype, "code", {
      configurable: true,
      get: () => "network",
      set: () => undefined,
    });
    return () => {
      delete (Object.prototype as { code?: unknown }).code;
    };
  }

  it("does not retry a refused redirect: one origin POST, no target hit, code redirect", async () => {
    const id = newId();
    configureApi({ redirect: "error" });
    const restore = polluteCode();
    let outcome: unknown;
    try {
      outcome = await postAction(id, "test.boundary.polluted").dispatch().outcome;
    } finally {
      restore();
    }
    expect(outcome).toMatchObject({ status: "error", error: { status: 0, code: "redirect" } });
    expect(await hits(id)).toEqual({ from: 1, to: 0, sent: [WRITE] });
  });

  it("keeps toActionError's code and leaves an absent code absent", () => {
    const restore = polluteCode();
    let redirect: ReturnType<typeof toActionError>;
    let plain: ReturnType<typeof toActionError>;
    try {
      redirect = toActionError(new ActionError("refused", { status: 0, code: "redirect" }));
      plain = toActionError(new ActionError("teapot", { status: 418 }));
    } finally {
      restore();
    }
    expect(redirect.code).toBe("redirect");
    expect(Object.hasOwn(plain, "code")).toBe(false);
    expect(plain.code).toBeUndefined();
  });
});

describe("prepareHeaders has the last word on a JSON request's headers", () => {
  it("sends exactly the Headers it returns, adding no Content-Type", async () => {
    const fetchFn = okFetch();
    configureApi({ fetchFn, prepareHeaders: () => new Headers({ Authorization: "Bearer t" }) });
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.headers",
      error: false,
      request: () => ({ method: "POST", path: "/items", body: { a: 1 } }),
    }).dispatch().outcome;
    expect(outcome.status).toBe("success");
    const [, init] = fetchFn.mock.calls[0] ?? ["", {}];
    expect([...new Headers(init.headers)]).toEqual([["authorization", "Bearer t"]]);
    expect(init.body).toBe('{"a":1}');
  });

  it("still sees the JSON Content-Type it may keep", async () => {
    const fetchFn = okFetch();
    configureApi({ fetchFn, prepareHeaders: (h) => h });
    await apiAction<void, unknown>({
      name: "test.boundary.headers-kept",
      error: false,
      request: () => ({ method: "POST", path: "/items", body: { a: 1 } }),
    }).dispatch().outcome;
    const [, init] = fetchFn.mock.calls[0] ?? ["", {}];
    expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
  });
});

describe("a request spec carries one body", () => {
  it("refuses body with rawBody before prepareHeaders or the adapter runs", async () => {
    const fetchFn = okFetch();
    const prepareHeaders = vi.fn();
    configureApi({ fetchFn, prepareHeaders });
    const spec = { method: "POST", path: "/items", body: { a: 1 }, rawBody: "raw" };
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.two-bodies",
      error: false,
      request: () => spec as unknown as RequestSpec,
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "invalid" } });
    expect(prepareHeaders).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("takes a null body as absent and sends rawBody", async () => {
    const fetchFn = okFetch();
    configureApi({ fetchFn });
    const spec = { method: "POST", path: "/items", body: null, rawBody: "raw" };
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.null-body-raw",
      error: false,
      request: () => spec as unknown as RequestSpec,
    }).dispatch().outcome;
    expect(outcome.status).toBe("success");
    const [, init] = fetchFn.mock.calls[0] ?? ["", {}];
    expect(init.body).toBe("raw");
  });

  it("sends no Content-Type for a null body", async () => {
    const fetchFn = okFetch();
    configureApi({ fetchFn });
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.null-body",
      error: false,
      request: () => ({ method: "POST", path: "/items", body: null }),
    }).dispatch().outcome;
    expect(outcome.status).toBe("success");
    const [, init] = fetchFn.mock.calls[0] ?? ["", {}];
    expect(init.body).toBeUndefined();
    expect(new Headers(init.headers).has("Content-Type")).toBe(false);
  });

  it("does not type-check a spec with both bodies", () => {
    // @ts-expect-error -- body and rawBody are mutually exclusive.
    const spec: RequestSpec = { method: "POST", path: "/items", body: { a: 1 }, rawBody: "raw" };
    expect(spec.method).toBe("POST");
  });
});

describe("a sensitive apiAction whose definition gains retry and retryable", () => {
  it("makes one request against a retryable failure", async () => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response("{}", { status: 503 })));
    configureApi({ fetchFn });
    const def = {
      name: "test.boundary.sensitive-gains-retry",
      sensitive: true as const,
      error: false as const,
      request: (): RequestSpec => ({ method: "POST", path: "/password", body: { password: "x" } }),
    };
    const action = apiAction<void, unknown>(def);
    Object.assign(def, { retry: { count: 2, delay: 1 }, retryable: () => true });
    const outcome = await action.dispatch().outcome;
    expect(outcome.status).toBe("error");
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe("an action builder given a value that is not a function", () => {
  it.each([
    ["a string", "x"],
    ["null", null],
  ])("apiAction throws a TypeError for a request that is %s", (_label, bad) => {
    expect(() =>
      apiAction<void, unknown>({
        name: "test.boundary.bad-request",
        request: bad as unknown as () => RequestSpec,
      }),
    ).toThrow(TypeError);
  });

  it.each([
    ["a number", 1],
    ["null", null],
  ])("transportAction throws a TypeError for a command that is %s", (_label, bad) => {
    configureTransport(vi.fn(() => Promise.resolve({ ok: true, status: 202 })));
    expect(() =>
      transportAction<void>({
        name: "test.boundary.bad-command",
        command: bad as unknown as () => { type: string },
      }),
    ).toThrow(TypeError);
  });
});
