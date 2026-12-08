import { describe, it, expect, vi, beforeEach } from "vitest";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";
import { configureTransport, transportAction, _resetTransportForTest } from "./transport.js";
import { getActionLog } from "./registry.js";
import { retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import { RETRY_STANDARD } from "./types.js";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

const mockSend = vi.fn();

beforeEach(() => {
  resetActionFramework();
  vi.clearAllMocks();
  mockSend.mockReset();
  configureTransport(mockSend);
});

const testAction = () =>
  transportAction<{ chatID: string }>({
    name: "test.transport",
    command: ({ chatID }) => ({ type: "cancel", chat_id: chatID }),
    error: "Test failed",
  });

describe("transportAction error classification", () => {
  it("classifies timeout via r.code", async () => {
    mockSend.mockResolvedValue({
      ok: false,
      status: 0,
      error: "Request timed out",
      code: "timeout",
    });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const log = getActionLog();
    expect(log[0]?.status).toBe("error");
    expect(log[0]?.error?.code).toBe("timeout");
  });

  it("classifies cancelled via r.code", async () => {
    mockSend.mockResolvedValue({
      ok: false,
      status: 0,
      error: "Request cancelled",
      code: "cancelled",
    });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const log = getActionLog();
    expect(log[0]?.status).toBe("error");
    expect(log[0]?.error?.code).toBe("cancelled");
  });

  it("classifies network error via r.code", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, error: "Failed to fetch", code: "network" });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const log = getActionLog();
    expect(log[0]?.status).toBe("error");
    expect(log[0]?.error?.code).toBe("network");
  });

  it("HTTP errors without code throw with status only", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 500, error: "Internal Server Error" });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const log = getActionLog();
    expect(log[0]?.status).toBe("error");
    expect(log[0]?.error?.status).toBe(500);
    expect(log[0]?.error?.code).toBeUndefined();
  });

  it("signal.aborted takes precedence", async () => {
    mockSend.mockImplementation(async (_cmd, { signal }) => {
      await new Promise((r) => setTimeout(r, 10));
      if (signal.aborted) return { ok: false, status: 0, error: "cancelled", code: "network" };
      return { ok: true, status: 200 };
    });
    const action = testAction();
    const promise = action.dispatch({ chatID: "c1" });
    action.cancel();
    await promise;
    const log = getActionLog();
    expect(log[0]?.status).toBe("cancelled");
  });
});

describe("transportAction — unconfigured transport", () => {
  it("throws ActionError with code transport_not_configured when transport is not set", async () => {
    _resetTransportForTest();
    const action = transportAction<{ id: string }>({
      name: "test.no_transport",
      command: ({ id }) => ({ type: "test", id }),
      error: false,
    });
    const result = await action.dispatch({ id: "x" });
    expect(result).toBeNull();
    const log = getActionLog();
    expect(log[0]?.error?.code).toBe("transport_not_configured");
  });
});

describe("transportAction — a successful send", () => {
  it("resolves with the action's success outcome and does not throw", async () => {
    mockSend.mockResolvedValue({ ok: true, status: 200 });
    const action = testAction();
    const result = await action.dispatch({ chatID: "c1" });
    expect(result).toBeUndefined();
    expect(getActionLog()[0]?.status).toBe("success");
    expect(getActionLog()[0]?.error).toBeUndefined();
  });
});

describe("transportAction — error classification defaults", () => {
  it("reports a cancelled result as cancelled even when the signal never aborted", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "cancelled", sent: false });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const err = getActionLog()[0]?.error;
    expect(err?.code).toBe("cancelled");
    expect(err?.message).toBe("cancelled");
    expect(err?.status).toBeUndefined();
  });

  it("supplies the default timeout message when the transport sends none", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 504, code: "timeout" });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const err = getActionLog()[0]?.error;
    expect(err?.code).toBe("timeout");
    expect(err?.message).toBe(
      "Request timed out: it may already be saved; check before sending it again",
    );
    expect(err?.mayHaveRun).toBe(true);
    expect(err?.status).toBe(504);
  });

  it("supplies the default network message when the transport sends none", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "network", sent: false });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const err = getActionLog()[0]?.error;
    expect(err?.code).toBe("network");
    expect(err?.message).toBe("network error");
    expect(err?.status).toBe(0);
  });

  it("passes a server-supplied code through on an HTTP failure", async () => {
    mockSend.mockResolvedValue({
      ok: false,
      status: 422,
      error: "name already taken",
      code: "validation_failed",
    });
    const action = testAction();
    await action.dispatch({ chatID: "c1" });
    const err = getActionLog()[0]?.error;
    expect(err?.code).toBe("validation_failed");
    expect(err?.message).toBe("name already taken");
    expect(err?.status).toBe(422);
  });
});

describe("transportAction — idempotency key", () => {
  it("adds idempotency_key to command when configured", async () => {
    mockSend.mockResolvedValue({ ok: true, status: 200 });
    const action = transportAction<{ chatID: string }>({
      name: "test.idem_transport",
      idempotencyKey: true,
      command: ({ chatID }) => ({ type: "cancel", chat_id: chatID }),
      error: false,
    });
    await action.dispatch({ chatID: "c1" });
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sentCmd = mockSend.mock.calls[0]![0] as { idempotency_key?: string };
    expect(sentCmd.idempotency_key).toEqual(expect.any(String));
  });

  it("dispatching with a frozen command object does NOT throw", async () => {
    mockSend.mockResolvedValue({ ok: true, status: 200 });
    const frozenCmd = Object.freeze({ type: "cancel" as const, chat_id: "c1" });
    const action = transportAction<void>({
      name: "test.frozen_cmd",
      idempotencyKey: true,
      command: () => frozenCmd,
      error: "Frozen failed",
    });
    await action.dispatch(undefined);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const sent = mockSend.mock.calls[0]![0] as { idempotency_key?: string };
    expect(sent.idempotency_key).toEqual(expect.any(String));
  });
});

describe("transportAction, a command that may have been delivered", () => {
  const WINDOW = 60_000;
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[1];
  interface Doc {
    doc: { text: string };
  }
  const unkeyed = () =>
    transportAction<{ chatID: string }>({
      name: "test.transport_start",
      command: ({ chatID }) => ({ type: "start", chat_id: chatID }),
      retryable: retryNetwork,
      retry: RETRY_STANDARD,
      error: "Start failed",
    });
  // A non-literal definition, so the rows can pass options the type gains with the fix.
  const keyed = (over: Record<string, unknown>, command: (a: Doc) => { type: string }) => {
    const def = {
      name: "test.transport_keyed",
      idempotencyKey: true,
      retryable: () => true,
      error: "Save failed",
      command,
      ...over,
    };
    return transportAction<Doc>(def);
  };

  it("fails an unkeyed timeout after sending as mayHaveRun, sent once, with no Retry", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "timeout" });
    const outcome = await unkeyed().dispatch({ chatID: "c1" }).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", mayHaveRun: true },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("retries a timeout the adapter knows was never sent", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "timeout", sent: false });
    const outcome = await unkeyed().dispatch({ chatID: "c1" }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "timeout" } });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it("fails a throwing adapter as mayHaveRun, called once, with no Retry", async () => {
    mockSend.mockRejectedValue(new Error("boom"));
    const action = transportAction<{ chatID: string }>({
      name: "test.transport_throws",
      command: ({ chatID }) => ({ type: "start", chat_id: chatID }),
      retryable: () => true,
      retry: RETRY_STANDARD,
      error: "Start failed",
    });
    const outcome = await action.dispatch({ chatID: "c1" }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("resends the command pinned at dispatch, under its key, after a lost reply", async () => {
    const command = vi.fn((a: Doc) => ({ type: "save", doc: a.doc }));
    const arg: Doc = { doc: { text: "t" } };
    const sent: unknown[] = [];
    mockSend.mockImplementation((cmd: unknown) => {
      sent.push(structuredClone(cmd));
      if (sent.length > 1) {
        return Promise.resolve({ ok: true, status: 200 });
      }
      arg.doc.text = "changed";
      return Promise.resolve({ ok: false, status: 0, code: "network" });
    });
    const outcome = await keyed({ replay: { windowMs: WINDOW } }, command).dispatch(arg).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(outcome.status === "error" && outcome.error.final).toBeFalsy();
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
    expect(sent[0]).toMatchObject({ doc: { text: "t" }, idempotency_key: expect.any(String) });
    expect(sent[1]).toEqual(sent[0]);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("fails a keyed lost reply as final when the action gives no replay window", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "network" });
    const action = keyed({}, (a) => ({ type: "save", doc: a.doc }));
    const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true, final: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it.each([0, -1, 1.5, Number.NaN])("refuses a replay window of %s at definition", (windowMs) => {
    expect(() => keyed({ replay: { windowMs } }, (a) => ({ type: "save", doc: a.doc }))).toThrow(
      TypeError,
    );
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe("transportAction, a command to an httpwire server that passes its row's lists", () => {
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[1];
  const listed = () =>
    transportAction<{ id: string }>({
      name: "test.transport_listed",
      command: ({ id }) => ({ type: "rename", id }),
      retryable: () => true,
      retry: RETRY_STANDARD,
      noEffect: ["name_taken"],
      preLookup: [],
      error: "Rename failed",
    });

  it("fails a not_found the lists do not hold as mayHaveRun, sent once, with no Retry", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 404, code: "not_found" });
    const outcome = await listed().dispatch({ id: "c1" }).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "not_found", mayHaveRun: true },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("retries a code in noEffect, which ran nothing", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 409, code: "name_taken" });
    const outcome = await listed().dispatch({ id: "c1" }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code: "name_taken" } });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(retryOf(0)).toBeDefined();
  });

  it.each([[[1]], ["name_taken"]])("refuses a noEffect of %j at definition", (noEffect) => {
    const def = { name: "test.transport_bad_list", command: () => ({ type: "x" }), noEffect };
    expect(() => transportAction(def as never)).toThrow(TypeError);
  });
});
