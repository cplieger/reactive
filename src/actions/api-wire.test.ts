import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { _resetForTest as resetCleanup } from "./cleanup.js";
import { notifyError } from "./notifier.js";
import type { ActionErrorLike } from "./types.js";

const WIRE = "3.4";
const OTHER = "4.0";

const inits: RequestInit[] = [];

/** A fetchFn answering `status` with a JSON body under Wire-Version `wire` (none when undefined). */
function answering(status: number, body: string, wire?: string): typeof fetch {
  return ((_url: string, init: RequestInit) => {
    inits.push(init);
    const headers = new Headers({ "Content-Type": "application/json" });
    if (wire !== undefined) {
      headers.set("Wire-Version", wire);
    }
    return Promise.resolve(new Response(body, { status, headers }));
  }) as typeof fetch;
}

beforeEach(() => {
  resetDefine();
  resetRegistry();
  resetCleanup();
  _resetApiConfigForTest();
  inits.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

const save = (expect?: string) =>
  apiAction<undefined>({
    name: "notes.save",
    request: () => ({
      method: "POST",
      path: "/api/notes",
      body: { text: "x" },
      ...(expect !== undefined && { expect }),
    }),
    error: "Failed",
  });

describe("configureApi's transport settings", () => {
  it("sends the wire version and the spec's expect on a write", async () => {
    configureApi({ fetchFn: answering(200, "{}", WIRE), wireVersion: WIRE });
    await save("AAAAAAAAAAAAAAAAAAAAAA").dispatch(undefined);
    const headers = inits[0]?.headers as Headers;
    expect(headers.get("Wire-Version")).toBe(WIRE);
    expect(headers.get("Account-Expect")).toBe('"AAAAAAAAAAAAAAAAAAAAAA"');
  });

  it("settles a write by the answer of a server that has only grown", async () => {
    const onWireChanged = vi.fn();
    configureApi({ fetchFn: answering(200, "{}", "3.10"), wireVersion: WIRE, onWireChanged });
    expect(await save().dispatch(undefined).outcome).toMatchObject({ status: "success" });
    expect(inits).toHaveLength(1);
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("fails a write's answer under another version as unexpected and reports it", async () => {
    const onWireChanged = vi.fn();
    configureApi({ fetchFn: answering(200, "{}", OTHER), wireVersion: WIRE, onWireChanged });
    const { outcome } = save().dispatch(undefined);
    expect(await outcome).toMatchObject({
      status: "error",
      error: { status: 200, code: "unexpected" },
    });
    expect(onWireChanged).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it("calls onAuthLost for a listed code", async () => {
    const onAuthLost = vi.fn();
    configureApi({
      fetchFn: answering(
        401,
        JSON.stringify({
          code: "session_expired",
          message: "m",
          remediation: "r",
          request_id: "q",
        }),
        WIRE,
      ),
      wireVersion: WIRE,
      authLostCodes: ["session_expired"],
      onAuthLost,
    });
    const { outcome } = save().dispatch(undefined);
    expect(await outcome).toMatchObject({
      status: "error",
      error: { status: 401, code: "session_expired" },
    });
    expect(onAuthLost).toHaveBeenCalledExactlyOnceWith("session_expired");
  });

  it("fails a dispatch whose expect is not printable ASCII as invalid, nothing sent", async () => {
    configureApi({ fetchFn: answering(200, "{}", WIRE), wireVersion: WIRE });
    const result = await save("caf\u00e9").dispatch(undefined).outcome;
    expect(result).toMatchObject({ status: "error", error: { code: "invalid" } });
    expect(inits).toHaveLength(0);
  });

  it("fails an expect outside printable ASCII as final, offering no Retry", async () => {
    vi.mocked(notifyError).mockClear();
    configureApi({ fetchFn: answering(200, "{}", WIRE), wireVersion: WIRE });
    const result = await apiAction<undefined>({
      name: "notes.save_expect",
      request: () => ({ method: "POST", path: "/api/notes", body: {}, expect: "caf\u00e9" }),
      retryable: () => true,
      error: "Failed",
    }).dispatch(undefined).outcome;
    expect(result).toMatchObject({ status: "error", error: { code: "invalid", final: true } });
    expect(notifyError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifyError).mock.calls[0]?.[0]?.retry).toBeUndefined();
    expect(inits).toHaveLength(0);
  });

  it("keeps an enveloped refusal's message and carries only the app's words in the notice", async () => {
    vi.mocked(notifyError).mockClear();
    const refusal = JSON.stringify({
      code: "note_locked",
      message: "SERVER WORDS",
      remediation: "r",
      request_id: "q",
    });
    configureApi({ fetchFn: answering(409, refusal, WIRE), wireVersion: WIRE });
    const read = (name: string, error?: string | ((a: undefined, e: ActionErrorLike) => string)) =>
      apiAction<undefined>({
        name,
        request: () => ({ method: "GET", path: "/api/notes" }),
        ...(error !== undefined && { error }),
      });
    const words: Record<string, string> = { note_locked: "Someone else is editing this note" };
    const seen: string[] = [];
    await read("notes.load").dispatch(undefined).outcome;
    await read("notes.open", "Open failed").dispatch(undefined).outcome;
    await read("notes.read", (_a, e) => {
      seen.push(e.message);
      return words[e.code ?? ""] ?? "Read failed";
    }).dispatch(undefined).outcome;
    expect(vi.mocked(notifyError).mock.calls.map((c) => c[0].words)).toEqual([
      undefined,
      "Open failed",
      "Someone else is editing this note",
    ]);
    expect(vi.mocked(notifyError).mock.calls.map((c) => c[0].error.message)).toEqual([
      "SERVER WORDS",
      "SERVER WORDS",
      "SERVER WORDS",
    ]);
    expect(seen).toEqual(["SERVER WORDS"]);
  });

  it("gives a refusal carrying error, code and message the envelope's message", async () => {
    vi.mocked(notifyError).mockClear();
    const refusal = JSON.stringify({
      error: "LEGACY WORDS",
      code: "note_locked",
      message: "SERVER WORDS",
    });
    configureApi({ fetchFn: answering(409, refusal) });
    const result = await apiAction<undefined>({
      name: "notes.load",
      request: () => ({ method: "GET", path: "/api/notes" }),
    }).dispatch(undefined).outcome;
    expect(result).toMatchObject({
      status: "error",
      error: { status: 409, code: "note_locked", message: "SERVER WORDS" },
    });
    expect(vi.mocked(notifyError).mock.calls.map((c) => c[0].words)).toEqual([undefined]);
  });

  it("gives a refusal without an envelope message the fetch layer's error text", async () => {
    configureApi({ fetchFn: answering(409, JSON.stringify({ error: "note locked", code: "x" })) });
    const result = await apiAction<undefined>({
      name: "notes.load",
      error: false,
      request: () => ({ method: "GET", path: "/api/notes" }),
    }).dispatch(undefined).outcome;
    expect(result).toMatchObject({
      status: "error",
      error: { status: 409, code: "x", message: "note locked" },
    });
  });

  it("words an enveloped refusal from decodeError alone", async () => {
    vi.mocked(notifyError).mockClear();
    const refusal = JSON.stringify({ code: "note_locked", message: "SERVER WORDS" });
    configureApi({ fetchFn: answering(409, refusal) });
    await apiAction<undefined>({
      name: "notes.load",
      request: () => ({ method: "GET", path: "/api/notes" }),
      decodeError: (info) =>
        info.code === "note_locked"
          ? {
              kind: "error",
              error: { message: "Someone else is editing this note", code: info.code },
            }
          : undefined,
    }).dispatch(undefined).outcome;
    expect(vi.mocked(notifyError).mock.calls.map((c) => c[0])).toEqual([
      {
        action: "notes.load",
        error: expect.objectContaining({ message: "Someone else is editing this note" }),
      },
    ]);
  });

  it("refuses a malformed wireVersion", () => {
    expect(() => {
      configureApi({ wireVersion: "nope" });
    }).toThrow(TypeError);
  });
});
