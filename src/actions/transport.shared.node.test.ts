// A command holding shared memory. Browser pages without cross-origin isolation have no
// SharedArrayBuffer, so the node project runs this file.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { resetActionFramework } from "./test-helpers/action-test-setup.js";
import { configureTransport, transportAction } from "./transport.js";
import { notifyError } from "./notifier.js";

const send = vi.fn();

beforeEach(() => {
  resetActionFramework();
  vi.clearAllMocks();
  send.mockReset();
  configureTransport(send);
});

describe("transportAction, a keyed command holding a SharedArrayBuffer", () => {
  it.each([
    ["a view over it", (b: SharedArrayBuffer) => ({ data: new Uint8Array(b) })],
    ["it in a Map", (b: SharedArrayBuffer) => ({ data: new Map([["b", b]]) })],
  ] as const)("holding %s, is sent once and never resent", async (_how, wrap) => {
    send.mockResolvedValue({ ok: false, status: 0, code: "network" });
    const action = transportAction<SharedArrayBuffer>({
      name: "test.transport_shared",
      idempotencyKey: true,
      retryable: () => true,
      retry: { count: 2, delay: 1 },
      replay: { windowMs: 60_000 },
      networkMode: "always",
      command: (b) => ({ type: "save", ...wrap(b) }),
    });
    const outcome = await action.dispatch(new SharedArrayBuffer(4)).outcome;
    expect(send).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true, final: true } });
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.retry).toBeUndefined();
  });
});
