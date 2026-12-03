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
});
