import { describe, it, expect, vi, beforeEach } from "vitest";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";
import { configureTransport, transportAction, _resetTransportForTest } from "./transport.js";
import { getActionLog } from "./registry.js";
import { retryNetwork } from "./error.js";
import { notifyError } from "./notifier.js";
import { ActionError } from "./error.js";
import { defineAction } from "./define.js";
import { RETRY_STANDARD } from "./types.js";
import type { ActionOutcome } from "./types.js";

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

  it("replays a keyed lost reply inside its window with the command of the dispatch", async () => {
    const arg = { doc: { text: "t" } };
    const sent: unknown[] = [];
    const later = vi.fn(() => Promise.resolve({ ok: true, status: 200 }));
    mockSend.mockImplementation((cmd: unknown) => {
      sent.push(structuredClone(cmd));
      if (sent.length > 1) {
        return Promise.resolve({ ok: true, status: 200 });
      }
      arg.doc.text = "changed";
      configureTransport(later);
      return Promise.resolve({ ok: false, status: 0, code: "network" });
    });
    const command = vi.fn((a: Doc) => ({ type: "save", doc: a.doc }));
    const action = keyed({ replay: { windowMs: WINDOW }, retry: { count: 2, delay: 1 } }, command);
    const outcome = await action.dispatch(arg).outcome;
    expect(outcome).toMatchObject({ status: "success", attempts: 2 });
    expect(command).toHaveBeenCalledTimes(1);
    expect(later).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ doc: { text: "t" }, idempotency_key: expect.any(String) });
    expect(sent[1]).toEqual(sent[0]);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("sends no replay when half the window passes as the command is copied", async () => {
    const clone = globalThis.structuredClone;
    let copies = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(globalThis, "structuredClone").mockImplementation(((
      v: unknown,
      o?: StructuredSerializeOptions,
    ) => {
      copies += 1;
      // The pinned copy, then one per send: the third is the replay's.
      if (copies === 3) {
        vi.spyOn(performance, "now").mockImplementation(() => now() + WINDOW / 2);
      }
      return clone(v, o);
    }) as typeof structuredClone);
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "network" });
    try {
      const action = keyed(
        { replay: { windowMs: WINDOW }, retry: { count: 2, delay: 1 } },
        (a) => ({
          type: "save",
          doc: a.doc,
        }),
      );
      const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(outcome).toMatchObject({ status: "error", attempts: 1, error: { mayHaveRun: true } });
      expect(retryOf(0)).toBeDefined();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("starts the window at the first copy that left, after a send the adapter reports unsent", async () => {
    const wall = Date.now();
    const mono = performance.now();
    let skew = 0;
    vi.spyOn(Date, "now").mockImplementation(() => wall + skew);
    vi.spyOn(performance, "now").mockImplementation(() => mono + skew);
    mockSend
      .mockImplementationOnce(() => {
        skew = 2 * WINDOW;
        return Promise.resolve({ ok: false, status: 0, code: "network", sent: false });
      })
      .mockResolvedValueOnce({ ok: false, status: 0, code: "network" })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    try {
      const action = keyed(
        { replay: { windowMs: WINDOW }, retry: { count: 2, delay: 1 } },
        (a) => ({
          type: "save",
          doc: a.doc,
        }),
      );
      const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
      expect(outcome).toMatchObject({ status: "success", attempts: 3 });
      expect(mockSend).toHaveBeenCalledTimes(3);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("replays a keyed lost reply to an httpwire server, one the definition gives lists", async () => {
    mockSend
      .mockResolvedValueOnce({ ok: false, status: 0, code: "network" })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const action = keyed(
      { replay: { windowMs: WINDOW }, retry: { count: 2, delay: 1 }, noEffect: ["stale_version"] },
      (a) => ({ type: "save", doc: a.doc }),
    );
    const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
    expect(outcome).toMatchObject({ status: "success", attempts: 2 });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("sends nothing more once a replay is refused", async () => {
    mockSend
      .mockResolvedValueOnce({ ok: false, status: 0, code: "network" })
      .mockResolvedValue({ ok: false, status: 429, code: "rate_limited" });
    const action = keyed({ replay: { windowMs: WINDOW }, retry: { count: 2, delay: 1 } }, (a) => ({
      type: "save",
      doc: a.doc,
    }));
    const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      attempts: 2,
      error: { status: 429, mayHaveRun: true },
    });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(retryOf(0)).toBeDefined();
  });

  it.each([
    ["listed in noEffect", ["action_unresolved"]],
    ["not listed", undefined],
  ] as const)(
    "answered action_unresolved, %s, settles waiting and offers nothing",
    async (_l, noEffect) => {
      mockSend.mockResolvedValue({ ok: false, status: 409, code: "action_unresolved" });
      const rollback = vi.fn();
      const onError = vi.fn();
      const action = keyed(
        {
          replay: { windowMs: WINDOW },
          retry: { count: 2, delay: 1 },
          optimistic: () => "op",
          rollback,
          onError,
          ...(noEffect !== undefined && { noEffect }),
        },
        (a) => ({ type: "save", doc: a.doc }),
      );
      const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
      expect(outcome).toMatchObject({ status: "waiting", code: "action_unresolved", detail: {} });
      expect(outcome).not.toHaveProperty("retryAfterMs");
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
      expect(notifyError).not.toHaveBeenCalled();
    },
  );

  it("fails a keyed lost reply as final when the action gives no replay window", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "network" });
    const action = keyed({}, (a) => ({ type: "save", doc: a.doc }));
    const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true, final: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("sends the Retry through the adapter of the dispatch, never one configured since", async () => {
    const adapterA = vi.fn(() => Promise.resolve({ ok: false, status: 0, code: "network" }));
    const adapterB = vi.fn(() => Promise.resolve({ ok: true, status: 200 }));
    configureTransport(adapterA);
    const action = keyed({ replay: { windowMs: WINDOW } }, (a) => ({ type: "save", doc: a.doc }));
    await action.dispatch({ doc: { text: "t" } }).outcome;
    configureTransport(adapterB);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(adapterA.mock.calls.length + adapterB.mock.calls.length).toBe(2);
    });
    expect(adapterA).toHaveBeenCalledTimes(2);
    expect(adapterB).not.toHaveBeenCalled();
  });

  it("hands each send its own copy of the command, so an adapter that consumes the key cannot change the next", async () => {
    const keys: unknown[] = [];
    mockSend.mockImplementation((cmd: Record<string, unknown>) => {
      keys.push(cmd["idempotency_key"]);
      delete cmd["idempotency_key"];
      return Promise.resolve(
        keys.length === 1 ? { ok: false, status: 0, code: "network" } : { ok: true, status: 200 },
      );
    });
    const action = keyed({ replay: { windowMs: WINDOW } }, (a) => ({ type: "save", doc: a.doc }));
    await action.dispatch({ doc: { text: "t" } }).outcome;
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
    expect(keys[0]).toEqual(expect.any(String));
    expect(keys[1]).toBe(keys[0]);
  });

  it("fails a command holding a callback that timed out after sending as final and may have run", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 0, code: "timeout" });
    const action = transportAction<{ chatID: string }>({
      name: "test.transport_callback",
      command: ({ chatID }) => ({ type: "start", chat_id: chatID, done: () => undefined }),
      retryable: () => true,
      retry: RETRY_STANDARD,
      error: "Start failed",
    });
    const outcome = await action.dispatch({ chatID: "c1" }).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", mayHaveRun: true, final: true },
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it.each([
    ["null", null],
    [
      "a result whose ok throws",
      Object.defineProperty({}, "ok", {
        get: () => {
          throw new Error("bad");
        },
      }),
    ],
  ])("fails an adapter answering %s as may have run, sent once", async (_name, answer) => {
    mockSend.mockResolvedValue(answer);
    const action = transportAction<{ chatID: string }>({
      name: "test.transport_bad_result",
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

  it.each([
    [413, "upload_over_cap"],
    [409, "idempotency_in_flight"],
  ])(
    "fails a real %s %s that lands as the timeout fires as may have run, with no rollback",
    async (status, code) => {
      mockSend.mockImplementation(
        (_cmd: unknown, { signal }: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            signal.addEventListener("abort", () => {
              resolve({ ok: false, status, code });
            });
          }),
      );
      const rollback = vi.fn();
      const action = transportAction<{ chatID: string }>({
        name: "test.transport_timeout_race",
        command: ({ chatID }) => ({ type: "upload", chat_id: chatID }),
        timeout: 20,
        retryable: () => true,
        retry: RETRY_STANDARD,
        optimistic: () => "op",
        rollback,
        error: "Upload failed",
      });
      const outcome = await action.dispatch({ chatID: "c1" }).outcome;
      expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
      expect(rollback).not.toHaveBeenCalled();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(retryOf(0)).toBeUndefined();
    },
  );

  it("fails a codeless 409 that lands as the timeout fires as may have run", async () => {
    mockSend.mockImplementation(
      (_cmd: unknown, { signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => {
            resolve({ ok: false, status: 409 });
          });
        }),
    );
    const outcome = await transportAction<{ chatID: string }>({
      name: "test.transport_timeout_cut",
      command: ({ chatID }) => ({ type: "upload", chat_id: chatID }),
      timeout: 20,
      retryable: () => true,
      retry: RETRY_STANDARD,
      error: "Upload failed",
    }).dispatch({ chatID: "c1" }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, "invalid"],
    [409, "idempotency_record_expired"],
  ])("fails a %s %s as final, sent once, with no Retry", async (status, code) => {
    mockSend.mockResolvedValue({ ok: false, status, code });
    const action = keyed({ replay: { windowMs: WINDOW } }, (a) => ({ type: "save", doc: a.doc }));
    const outcome = await action.dispatch({ doc: { text: "t" } }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { code, final: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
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

  it("sends a code in noEffect once, and its Retry sends it again", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 409, code: "name_taken" });
    const outcome = await listed().dispatch({ id: "c1" }).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "name_taken", manualRetry: true },
    });
    expect(outcome.status === "error" && outcome.error.mayHaveRun).toBeFalsy();
    expect(mockSend).toHaveBeenCalledTimes(1);
    retryOf(0)?.onClick();
    await vi.waitFor(() => {
      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  });

  it.each([
    ["upload_over_cap in noEffect", { noEffect: ["upload_over_cap"] }],
    [
      "upload_over_cap in both lists",
      { noEffect: ["upload_over_cap"], preLookup: ["upload_over_cap"] },
    ],
  ])("fails %s as may have run, sent once, with no Retry", async (_name, lists) => {
    mockSend.mockResolvedValue({ ok: false, status: 413, code: "upload_over_cap" });
    const outcome = await transportAction<{ id: string }>({
      name: "test.transport_listed_upload",
      command: ({ id }) => ({ type: "upload", id }),
      retryable: () => true,
      retry: RETRY_STANDARD,
      error: "Upload failed",
      ...lists,
    }).dispatch({ id: "c1" }).outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it.each([
    ["noEffect", [1]],
    ["noEffect", "name_taken"],
    ["preLookup", [1]],
  ])("refuses a %s of %j at definition", (list, value) => {
    const def = { name: "test.transport_bad_list", command: () => ({ type: "x" }), [list]: value };
    expect(() => transportAction(def as never)).toThrow(TypeError);
  });
});

describe("transportAction with a definition timeout", () => {
  const answerOnAbort = (r: unknown) => (_cmd: unknown, opts: { signal: AbortSignal }) =>
    new Promise((resolve) => {
      opts.signal.addEventListener("abort", () => resolve(r), { once: true });
    });

  it("ends timeout, status 0, keeping mayHaveRun, as a plain snapshot", async () => {
    mockSend.mockImplementation(answerOnAbort({ ok: false, status: 0, code: "timeout" }));
    const action = transportAction<string>({
      name: "test.transport_timeout",
      command: (id) => ({ type: "x", id }),
      error: false,
      timeout: 20,
    });
    const outcome = await action.dispatch("a").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { code: "timeout", status: 0, mayHaveRun: true },
    });
    expect(outcome.status === "error" && outcome.error.message).toMatch(/^cancelled/);
    expect(outcome.status === "error" && outcome.error).not.toBeInstanceOf(ActionError);
  });

  it("keeps a carried 502's facts when the timeout fires in the retry backoff", async () => {
    mockSend.mockResolvedValue({ ok: false, status: 502, error: "bad gateway" });
    const action = transportAction<string>({
      name: "test.transport_timeout_backoff",
      command: (id) => ({ type: "x", id }),
      error: false,
      idempotencyKey: true,
      replay: { windowMs: 60_000 },
      retry: { count: 3, delay: 1000 },
      retryable: () => true,
      networkMode: "always",
      timeout: 50,
    });
    const outcome = await action.dispatch("a").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { status: 502, mayHaveRun: true } });
    expect(outcome.status === "error" && outcome.error.code).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  describe("a composed parent whose children take its signal", () => {
    const ran = (o: ActionOutcome<unknown>): boolean =>
      o.status === "success" ||
      (o.status === "error" && o.error.mayHaveRun === true) ||
      (o.status === "cancelled" && o.mayHaveRun === true);
    const parent = (timeout: number) => {
      const child = transportAction<string>({
        name: "test.child",
        command: (id) => ({ type: "x", id }),
        error: false,
      });
      return defineAction<string, void>({
        name: "test.parent",
        error: false,
        timeout,
        run: async (id, signal) => {
          const outcomes = await Promise.all(
            [id, `${id}2`].map((n) => child.dispatch(n, { signal }).outcome),
          );
          if (signal.aborted) {
            throw new ActionError("cancelled", {
              code: "cancelled",
              mayHaveRun: outcomes.some(ran),
            });
          }
        },
      });
    };

    it("ends timeout with mayHaveRun when its own timeout fires mid-fan-out", async () => {
      mockSend.mockImplementation(answerOnAbort({ ok: false, status: 0, code: "cancelled" }));
      const outcome = await parent(20).dispatch("a").outcome;
      expect(outcome).toMatchObject({
        status: "error",
        error: { code: "timeout", status: 0, mayHaveRun: true },
      });
    });

    it("ends cancelled with mayHaveRun when handle.abort() stops it", async () => {
      mockSend.mockImplementation(answerOnAbort({ ok: false, status: 0, code: "cancelled" }));
      const handle = parent(5000).dispatch("a");
      await Promise.resolve();
      handle.abort();
      await expect(handle.outcome).resolves.toEqual({ status: "cancelled", mayHaveRun: true });
    });
  });
});
