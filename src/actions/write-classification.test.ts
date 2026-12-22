// One failed answer classifies the same on both builders: apiAction on a plain layer reads it from
// the fetch layer's ApiErr, transportAction from the TransportSendResult carrying the same fields.
import * as fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./notifier.js", () => ({
  configure: vi.fn(),
  notifySuccess: vi.fn(),
  notifyError: vi.fn(),
  _resetNotifierForTest: vi.fn(),
}));

import { _resetApiConfigForTest, apiAction, configureApi } from "./api.js";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";
import { configureTransport, transportAction } from "./transport.js";
import type { ActionOutcome } from "./types.js";

const WINDOW = 60_000;

interface Row {
  readonly status: number;
  readonly code?: string;
  /** The server's JSON body. */
  readonly body?: Record<string, unknown>;
}

// [name, answer, listed]. The code is read from the body, as the fetch layer does; a listed row's
// definition gives NO_EFFECT.
const ROWS: [string, Row, boolean][] = [
  ["a 400 refusal with no code", { status: 400, body: { error: "bad" } }, false],
  ["a 400 with a code", { status: 400, code: "name_taken", body: { error: "taken" } }, false],
  ["a 404 with no body", { status: 404 }, false],
  ["a 400 coded unexpected with a body", { status: 400, code: "unexpected", body: {} }, false],
  ["a 500 with no code", { status: 500, body: { error: "boom" } }, false],
  ["a 502 outcome_unknown", { status: 502, code: "outcome_unknown", body: {} }, false],
  [
    "a 409 that ends the key",
    { status: 409, code: "idempotency_credential_changed", body: {} },
    false,
  ],
  [
    "an action_unresolved with its facts in the body",
    {
      status: 409,
      code: "action_unresolved",
      body: { retry_after_ms: 5, detail: { action_id: "a1", since: "t0" } },
    },
    false,
  ],
  ["a 4xx code in noEffect", { status: 409, code: "note_locked", body: {} }, true],
  ["a 4xx code outside the lists", { status: 400, code: "bad_input", body: {} }, true],
  ["a 5xx code in noEffect", { status: 503, code: "note_locked", body: {} }, true],
  ["a 5xx code outside the lists", { status: 503, code: "sync_failed", body: {} }, true],
  ["a 503 internal_error in noEffect", { status: 503, code: "internal_error", body: {} }, true],
];

const NO_EFFECT = ["note_locked", "internal_error"];

/** The JSON the server sends for `row`. */
function wireBody(row: Row): string | undefined {
  if (row.body === undefined) {
    return undefined;
  }
  return JSON.stringify({ ...row.body, ...(row.code !== undefined && { code: row.code }) });
}

/** What the transport adapter answers for the same row: the parsed body the fetch layer keeps. */
function sendResult(row: Row): Record<string, unknown> {
  const raw = wireBody(row);
  return {
    ok: false,
    status: row.status,
    ...(row.code !== undefined && { code: row.code }),
    ...(raw !== undefined && { body: JSON.parse(raw) as unknown }),
  };
}

/** The facts both builders must agree on. */
function factsOf(o: ActionOutcome<unknown>): Record<string, unknown> {
  if (o.status === "waiting") {
    return { status: o.status, code: o.code, detail: o.detail, retryAfterMs: o.retryAfterMs };
  }
  if (o.status !== "error") {
    return { status: o.status };
  }
  const e = o.error;
  return {
    status: o.status,
    httpStatus: e.status,
    code: e.code,
    mayHaveRun: e.mayHaveRun === true,
    final: e.final === true,
    manualRetry: e.manualRetry === true,
    replays: e.replayUntil !== undefined,
  };
}

async function viaApi(row: Row, listed: boolean, keyed: boolean) {
  const raw = wireBody(row);
  const fetchFn = vi.fn(() => {
    const headers = new Headers({ "Content-Type": "application/json" });
    return Promise.resolve(new Response(raw ?? null, { status: row.status, headers }));
  });
  configureApi({ fetchFn: fetchFn as typeof fetch });
  const action = apiAction<undefined>({
    name: "classify.api",
    request: () => ({
      method: "POST",
      path: "/api/x",
      body: {},
      ...(keyed && { replay: { windowMs: WINDOW } }),
      ...(listed && { noEffect: NO_EFFECT }),
    }),
    error: false,
    ...(keyed && { idempotencyKey: true }),
  });
  const outcome = await action.dispatch(undefined).outcome;
  return { facts: factsOf(outcome), sends: fetchFn.mock.calls.length, outcome };
}

async function viaTransport(row: Row, listed: boolean, keyed: boolean, error?: string) {
  const result = { ...sendResult(row), ...(error !== undefined && { error }) };
  const send = vi.fn(() => Promise.resolve(result));
  configureTransport(send as never);
  const action = transportAction<undefined>({
    name: "classify.transport",
    command: () => ({ type: "x" }),
    error: false,
    ...(keyed && { idempotencyKey: true, replay: { windowMs: WINDOW } }),
    ...(listed && { noEffect: NO_EFFECT }),
  });
  const outcome = await action.dispatch(undefined).outcome;
  return { facts: factsOf(outcome), sends: send.mock.calls.length, outcome };
}

beforeEach(() => {
  resetActionFramework();
  _resetApiConfigForTest();
});

describe("a failed write classifies the same on apiAction and transportAction", () => {
  describe.each([
    ["unkeyed", false],
    ["keyed with a replay window", true],
  ])("%s", (_k, keyed) => {
    it.each(ROWS)("%s", async (_n, row, listed) => {
      const api = await viaApi(row, listed, keyed);
      resetActionFramework();
      const transport = await viaTransport(row, listed, keyed);
      expect([transport.facts, transport.sends]).toEqual([api.facts, api.sends]);
      expect(api.sends).toBe(1);
    });
  });

  it("pins the answers the table relies on", async () => {
    const facts = async (row: Row, listed = false) =>
      (await viaTransport(row, listed, false)).facts;
    expect(await facts({ status: 400, code: "unexpected", body: {} })).toMatchObject({
      mayHaveRun: false,
    });
    expect(await facts({ status: 500, body: { error: "boom" } })).toMatchObject({
      mayHaveRun: true,
    });
    expect(await facts({ status: 400, code: "bad_input", body: {} }, true)).toMatchObject({
      mayHaveRun: false,
      manualRetry: false,
    });
    expect(await facts({ status: 503, code: "note_locked", body: {} }, true)).toMatchObject({
      mayHaveRun: false,
    });
    expect(
      await facts({
        status: 409,
        code: "action_unresolved",
        body: { retry_after_ms: 5, detail: { action_id: "a1", since: "t0" } },
      }),
    ).toEqual({
      status: "waiting",
      code: "action_unresolved",
      detail: { action_id: "a1", since: "t0" },
      retryAfterMs: 5,
    });
  });
});

describe("a builder failure that may have run keeps the server's message", () => {
  it("delivers any 500's error text exactly, with mayHaveRun, on both builders", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string(), fc.boolean(), async (message, keyed) => {
        const row: Row = { status: 500, body: { error: message } };
        resetActionFramework();
        const api = await viaApi(row, false, keyed);
        resetActionFramework();
        const transport = await viaTransport(row, false, keyed, message);
        for (const { outcome } of [api, transport]) {
          expect(outcome).toMatchObject({ status: "error", error: { message, mayHaveRun: true } });
        }
      }),
      { numRuns: 50 },
    );
  });
});
