// decode/decodeError: the response-interpretation seam for nonstandard HTTP
// envelopes (200-with-error bodies, meaningful non-2xx bodies).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";
vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));
import { apiAction, configureApi } from "./api.js";
import { defineAction } from "./define.js";
import type { ApiErrorInfo } from "./api.js";
import { ActionError, hasErrorString, retryNetwork } from "./error.js";
import { notifyError, notifySuccess } from "./notifier.js";
import { getActionLog } from "./registry.js";
import { RETRY_STANDARD } from "./types.js";

const mockFetch = vi.fn();

beforeEach(() => {
  resetActionFramework();
  vi.clearAllMocks();
  mockFetch.mockReset();
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface CmdResult {
  output?: string;
}

describe("apiAction decode (2xx interpretation)", () => {
  it("routes a write's 200 body with an error field to the error branch as may have run, with no rollback", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "merge conflict" }), { status: 200 }),
    );
    const rollback = vi.fn();
    const action = apiAction<{ repo: string }, CmdResult, string>({
      name: "decode.git_envelope",
      request: ({ repo }) => ({ method: "POST", path: "/api/git/stage", body: { repo } }),
      optimistic: () => "op",
      rollback,
      decode: (data) => {
        if (hasErrorString(data) && data.error !== "") {
          throw new ActionError(data.error, { code: "git" });
        }
        return data as CmdResult;
      },
    });
    const result = await action.dispatch({ repo: "r" });
    expect(result).toBeNull();
    const log = getActionLog()[0];
    expect(log?.status).toBe("error");
    expect(log?.error?.message).toBe("merge conflict");
    expect(log?.error).toMatchObject({ code: "git", mayHaveRun: true });
    expect(rollback).not.toHaveBeenCalled();
    expect(vi.mocked(notifyError)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(notifySuccess)).not.toHaveBeenCalled();
  });

  it("returns the decoded value on a clean 2xx", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ output: "staged", noise: 1 }), { status: 200 }),
    );
    const action = apiAction<void, CmdResult>({
      name: "decode.lift",
      request: () => ({ method: "POST", path: "/api/git/stage" }),
      decode: (data) => {
        if (hasErrorString(data) && data.error !== "") {
          throw new ActionError(data.error, { code: "git" });
        }
        const out = (data as { output?: unknown }).output;
        return typeof out === "string" ? { output: out } : {};
      },
    });
    const result = await action.dispatch();
    expect(result).toEqual({ output: "staged" });
    expect(getActionLog()[0]?.status).toBe("success");
  });

  it("sees undefined for a 204 body and owns the interpretation", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
    const decode = vi.fn(() => ({ output: "empty" }));
    const action = apiAction<void, CmdResult>({
      name: "decode.204",
      request: () => ({ method: "POST", path: "/api/x" }),
      decode,
    });
    const result = await action.dispatch();
    expect(decode).toHaveBeenCalledWith(undefined, { status: 204, spec: expect.anything() });
    expect(result).toEqual({ output: "empty" });
  });
});

interface DeleteResult {
  code?: string;
  dependents?: string[];
}

describe("apiAction decodeError (non-2xx reinterpretation)", () => {
  it("resolves a 409 body as a success payload", async () => {
    const envelope = { code: "has_dependents", dependents: ["job-a", "job-b"] };
    mockFetch.mockResolvedValue(new Response(JSON.stringify(envelope), { status: 409 }));
    const action = apiAction<{ name: string }, DeleteResult>({
      name: "decode.delete_tool",
      request: ({ name }) => ({ method: "DELETE", path: `/api/tools/${name}` }),
      error: false,
      decodeError: (info) =>
        info.status === 409
          ? { kind: "success", value: (info.body ?? {}) as DeleteResult }
          : undefined,
    });
    const result = await action.dispatch({ name: "x" });
    expect(result).toEqual(envelope);
    expect(getActionLog()[0]?.status).toBe("success");
    expect(vi.mocked(notifyError)).not.toHaveBeenCalled();
  });

  it("replaces the default error when the hook returns kind: error", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "raw upstream text" }), { status: 502 }),
    );
    const action = apiAction<void, void>({
      name: "decode.replace_error",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError: (info) =>
        info.status === 502
          ? { kind: "error", error: { message: "upstream offline", status: 502, code: "upstream" } }
          : undefined,
    });
    await action.dispatch();
    const log = getActionLog()[0];
    expect(log?.status).toBe("error");
    expect(log?.error?.message).toBe("upstream offline");
    expect(log?.error?.code).toBe("upstream");
  });

  it("keeps the default ActionError mapping when the hook returns undefined", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "Not found" }), { status: 404 }),
    );
    const decodeError = vi.fn(() => undefined);
    const action = apiAction<void, void>({
      name: "decode.default_mapping",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError,
    });
    await action.dispatch();
    expect(decodeError).toHaveBeenCalledWith(
      expect.objectContaining({ status: 404, message: "Not found", body: { error: "Not found" } }),
      { spec: expect.anything() },
    );
    const log = getActionLog()[0];
    expect(log?.error?.status).toBe(404);
    expect(log?.error?.message).toBe("Not found");
  });

  it("never runs on a transport failure (status 0), preserving retry/cancel semantics", async () => {
    mockFetch.mockRejectedValue(new TypeError("Failed to fetch"));
    const decodeError = vi.fn(() => undefined);
    const action = apiAction<void, void>({
      name: "decode.transport_failure",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError,
    });
    await action.dispatch();
    expect(decodeError).not.toHaveBeenCalled();
    expect(getActionLog()[0]?.error?.code).toBe("network");
  });

  it("never runs on cancellation", async () => {
    mockFetch.mockRejectedValue(new DOMException("The operation was aborted", "AbortError"));
    const decodeError = vi.fn(() => undefined);
    const action = apiAction<void, void>({
      name: "decode.cancelled",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError,
    });
    const h = action.dispatch();
    h.abort();
    await h;
    expect(decodeError).not.toHaveBeenCalled();
    expect(getActionLog()[0]?.status).toBe("cancelled");
  });
});

describe("apiAction decodeError — the info the hook receives", () => {
  it("carries the status, message, server code, body and headers of the failed response", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "nope", code: "conflict" }), {
        status: 409,
        headers: { "X-Trace": "t1" },
      }),
    );
    let seen: ApiErrorInfo | undefined;
    const action = apiAction<void, void>({
      name: "decode.info_shape",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError: (info) => {
        seen = info;
        return undefined;
      },
    });
    await action.dispatch();
    expect(seen?.status).toBe(409);
    expect(seen?.message).toBe("nope");
    expect(seen?.code).toBe("conflict");
    expect(seen?.body).toEqual({ error: "nope", code: "conflict" });
    expect((seen?.headers as Headers | undefined)?.get("X-Trace")).toBe("t1");
    expect(Object.keys(seen ?? {}).sort()).toEqual([
      "body",
      "code",
      "headers",
      "message",
      "status",
    ]);
  });

  it("omits the optional fields the response did not supply", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 500 }));
    let seen: ApiErrorInfo | undefined;
    const action = apiAction<void, void>({
      name: "decode.info_sparse",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError: (info) => {
        seen = info;
        return undefined;
      },
    });
    await action.dispatch();
    expect(Object.keys(seen ?? {}).sort()).toEqual(["headers", "message", "status"]);
  });
});

describe("apiAction decodeError — normalizing a plain error object", () => {
  it("carries status, code and cause onto the thrown ActionError", async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ error: "gateway" }), { status: 502 }),
    );
    const cause = new Error("socket reset");
    const action = apiAction<void, void>({
      name: "decode.normalize_plain",
      request: () => ({ method: "GET", path: "/api/x" }),
      error: false,
      decodeError: () => ({
        kind: "error",
        error: { message: "upstream offline", status: 503, code: "upstream", cause },
      }),
    });
    await action.dispatch();
    const err = getActionLog()[0]?.error;
    expect(err?.message).toBe("upstream offline");
    expect(err?.status).toBe(503);
    expect(err?.code).toBe("upstream");
    expect(err?.cause).toBe(cause);
  });
});

describe("apiAction, a write's hooks never make it safe to resend", () => {
  const WIRE = "0123456789abcdef";
  const html = (status: number) =>
    Promise.resolve(new Response("<html>bad gateway</html>", { status }));
  const json = (body: unknown, status: number) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
      }),
    );
  const save = (over: Record<string, unknown>) =>
    apiAction<void, unknown, string>({
      name: "decode.write_safety",
      request: () => ({ method: "POST", path: "/api/notes", body: { text: "t" } }),
      retry: RETRY_STANDARD,
      networkMode: "always",
      error: "Save failed",
      ...over,
    });
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

  it("keeps a 502 outcome_unknown that decodeError replaces as may have run", async () => {
    mockFetch.mockImplementation(() => json({ error: "e", code: "outcome_unknown" }, 502));
    const outcome = await save({
      retryable: retryNetwork,
      decodeError: () => ({ kind: "error", error: { message: "upstream offline", status: 502 } }),
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("keeps the mayHaveRun a hook's plain error sets", async () => {
    mockFetch.mockImplementation(() => json({ error: "e", code: "bad" }, 400));
    const outcome = await save({
      retryable: () => true,
      decodeError: () => ({
        kind: "error",
        error: { message: "maybe saved", status: 400, mayHaveRun: true },
      }),
    }).dispatch().outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "maybe saved", mayHaveRun: true },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("fails a 200 whose decode throws as may have run, with no rollback", async () => {
    mockFetch.mockImplementation(() => json({ ok: true }, 200));
    const rollback = vi.fn();
    const outcome = await save({
      retryable: () => true,
      optimistic: () => "op",
      rollback,
      decode: () => {
        throw new ActionError("bad shape");
      },
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(rollback).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("fails an HTML 502 whose decodeError throws as may have run", async () => {
    mockFetch.mockImplementation(() => html(502));
    const outcome = await save({
      retryable: () => true,
      decodeError: () => {
        throw new TypeError("hook bug");
      },
    }).dispatch().outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  describe("on an httpwire layer, a throw from", () => {
    it.each([
      [
        "decode on a 200",
        () => json({ ok: true }, 200),
        {
          decode: () => {
            throw new Error("bad shape");
          },
        },
      ],
      [
        "decodeError on an HTML 502",
        () => html(502),
        {
          decodeError: () => {
            throw new Error("hook bug");
          },
        },
      ],
    ] as const)("%s fails as may have run, sent once", async (_name, answer, hooks) => {
      mockFetch.mockImplementation(answer);
      configureApi({ fetchFn: mockFetch, wireVersion: WIRE });
      const outcome = await save({ retryable: () => true, ...hooks }).dispatch().outcome;
      expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(retryOf(0)).toBeUndefined();
    });

    it("prepareHeaders fails as not run, offering only the person's Retry", async () => {
      const prepareHeaders = vi.fn(() => {
        throw new Error("token store locked");
      });
      configureApi({ fetchFn: mockFetch, wireVersion: WIRE, prepareHeaders });
      const outcome = await save({ retryable: () => true }).dispatch().outcome;
      expect(outcome).toMatchObject({ status: "error", error: { manualRetry: true } });
      expect(outcome).not.toMatchObject({ error: { mayHaveRun: true } });
      expect(prepareHeaders).toHaveBeenCalledTimes(1);
      expect(mockFetch).not.toHaveBeenCalled();
      expect(retryOf(0)).toBeDefined();
    });
  });
});

describe("apiAction, a write's asynchronous hooks", () => {
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

  it("fails a 200 whose decode rejects as may have run, sent once, with no Retry", async () => {
    mockFetch.mockImplementation(() => Promise.resolve(new Response("{}", { status: 200 })));
    const outcome = await apiAction<string, unknown>({
      name: "decode.async_reject",
      request: (id) => ({ method: "POST", path: `/notes/${id}`, body: {} }),
      decode: () => Promise.reject(new Error("bad shape")),
      retryable: () => true,
      retry: RETRY_STANDARD,
      networkMode: "always",
      error: "Save failed",
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({ status: "error", error: { mayHaveRun: true } });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });

  it("delivers an asynchronous decodeError's words with the write's outcome", async () => {
    mockFetch.mockImplementation(() => Promise.resolve(new Response("<html>", { status: 502 })));
    const outcome = await apiAction<string>({
      name: "decode.async_error",
      request: (id) => ({ method: "POST", path: `/notes/${id}`, body: {} }),
      decodeError: () =>
        Promise.resolve({ kind: "error", error: { message: "Server busy" } }) as never,
      retryable: () => true,
      error: "Save failed",
    }).dispatch("n1").outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: { message: "Server busy", mayHaveRun: true },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("defineAction, a plain thrown error that carries safety flags", () => {
  const retryOf = (call: number) => vi.mocked(notifyError).mock.calls[call]?.[0]?.retry;

  it.each([
    ["mayHaveRun", { mayHaveRun: true }],
    ["final", { final: true }],
  ])("keeps %s, running once with no Retry", async (_name, flags) => {
    const run = vi.fn(async () => {
      throw Object.assign(new Error("lost"), flags);
    });
    const outcome = await defineAction<string, string>({
      name: "plain.flagged",
      run,
      retryable: () => true,
      retry: RETRY_STANDARD,
      networkMode: "always",
      error: "Failed",
    }).dispatch("x").outcome;
    expect(outcome).toMatchObject({ status: "error", error: flags });
    expect(run).toHaveBeenCalledTimes(1);
    expect(retryOf(0)).toBeUndefined();
  });
});

describe("apiAction definition checks", () => {
  it.each([
    ["decode", 1],
    ["decode", "fn"],
    ["decodeError", {}],
    ["decodeError", null],
  ])("throws a TypeError at definition for a %s of %j", (hook, value) => {
    const def = {
      name: "decode.bad_hook",
      request: () => ({ method: "GET" as const, path: "/x" }),
      [hook]: value,
    };
    expect(() => apiAction(def as never)).toThrow(
      new TypeError("apiAction: decode and decodeError must be functions"),
    );
  });
});

describe("apiAction decodeError — a malformed decision", () => {
  it("fails bad_decision with the classified flags", async () => {
    mockFetch.mockResolvedValue(new Response("{}", { status: 503 }));
    const action = apiAction<undefined, unknown>({
      name: "decode.bad_decision",
      request: () => ({ method: "POST", path: "/x" }),
      error: false,
      decodeError: (() => ({ kind: "maybe" })) as never,
    });
    const outcome = await action.dispatch(undefined).outcome;
    expect(outcome).toMatchObject({
      status: "error",
      error: {
        message: "decodeError returned neither undefined nor a decision",
        code: "bad_decision",
        mayHaveRun: true,
      },
    });
  });
});
