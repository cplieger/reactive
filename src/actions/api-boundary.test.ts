// prepareHeaders has the last word on the headers, a spec carries one body,
// and a sensitive action is never retried.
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
import { notifyError } from "./notifier.js";
import { _resetTransportForTest } from "./transport.js";
import type { RequestSpec } from "./types.js";

type Call = [string, RequestInit];

function okFetch(): typeof fetch & { mock: { calls: Call[] } } {
  return vi.fn(() => Promise.resolve(new Response("{}", { status: 200 }))) as never;
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
});

afterEach(() => {
  _resetApiConfigForTest();
  _resetTransportForTest();
  vi.restoreAllMocks();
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
    const [url, init] = fetchFn.mock.calls[0] ?? ["", {}];
    const sent = new Request(url, init);
    expect([...sent.headers]).toEqual([["authorization", "Bearer t"]]);
    expect(await sent.text()).toBe('{"a":1}');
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
    const spec: RequestSpec = { method: "POST", path: "/items", body: null, rawBody: "raw" };
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.null-body-raw",
      error: false,
      request: () => spec,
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

  it("refuses a ReadableStream rawBody, which fetch sends once, as final with no Retry", async () => {
    vi.mocked(notifyError).mockClear();
    const fetchFn = okFetch();
    configureApi({ fetchFn });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.stream-body",
      error: "Failed",
      retryable: () => true,
      request: () => ({ method: "POST", path: "/items", rawBody: stream }),
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "invalid", final: true } });
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.retry).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("an apiAction spec's noEffect and preLookup", () => {
  it.each([
    ["noEffect", "name_taken"],
    ["noEffect", [1]],
    ["preLookup", { length: 0 }],
    ["preLookup", [null]],
  ])("refuses a %s of %j as invalid and final, sending nothing", async (list, value) => {
    vi.mocked(notifyError).mockClear();
    const fetchFn = okFetch();
    configureApi({ fetchFn });
    const outcome = await apiAction<void, unknown>({
      name: "test.boundary.bad-list",
      error: "Failed",
      retryable: () => true,
      request: () => ({ method: "POST", path: "/items", body: {}, [list]: value }) as never,
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "invalid", final: true } });
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.retry).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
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
