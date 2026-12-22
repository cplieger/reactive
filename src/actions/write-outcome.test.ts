import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { WIRE_CODES } from "@cplieger/httpwire";

import { ActionError } from "./error.js";
import {
  attemptOf,
  decideFailure,
  failedAttempt,
  NO_LISTS,
  REPLAY_WINDOW_ENDED,
  refused,
  windowEnded,
  windowEndedError,
  windowEndedFailure,
  writeOutcome,
} from "./write-outcome.js";
import type { Failed, Lists, WriteOutcome } from "./write-outcome.js";

const lists = (noEffect: string[]): Lists => ({ noEffect: new Set(noEffect) });

type Failure = Parameters<typeof writeOutcome>[0];
type Answer = WriteOutcome | "copy";

// [row, failure, lists, plain layer's answer, httpwire layer's answer]; "copy" is notRun on a
// first copy and mayHaveRun on a later one.
const ROWS: [string, Failure, Lists, Answer, Answer][] = [
  ["W1 invalid", { status: 0, code: "invalid" }, NO_LISTS, "copy", "copy"],
  ["W1 network unsent", { status: 0, code: "network", sent: false }, NO_LISTS, "copy", "copy"],
  ["W1 timeout unsent", { status: 0, code: "timeout", sent: false }, NO_LISTS, "copy", "copy"],
  ["W1 cancelled unsent", { status: 0, code: "cancelled", sent: false }, NO_LISTS, "copy", "copy"],
  [
    "W2 network sent",
    { status: 0, code: "network", sent: true },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  ["W2 timeout, sent absent", { status: 0, code: "timeout" }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W2 redirect", { status: 0, code: "redirect" }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  [
    "W2 redirect unsent",
    { status: 0, code: "redirect", sent: false },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  ["W2 no code", { status: 0 }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W3 decode 200", { status: 200, code: "decode" }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W3 decode 304", { status: 304, code: "decode" }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W4 unexpected 400", { status: 400, code: "unexpected" }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W5 codeless 400", { status: 400 }, NO_LISTS, "copy", "mayHaveRun"],
  ["W5 codeless 429", { status: 429 }, NO_LISTS, "copy", "mayHaveRun"],
  ["W5 codeless 502", { status: 502 }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["W5 codeless 504", { status: 504 }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  [
    "W6 wire_mismatch 409",
    { status: 409, code: "wire_mismatch", body: {} },
    NO_LISTS,
    "copy",
    "copy",
  ],
  [
    "W7 outcome_unknown",
    { status: 502, code: "outcome_unknown", body: {} },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W7 internal_error",
    { status: 500, code: "internal_error", body: {} },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W7 timeout 504",
    { status: 504, code: "timeout", body: {} },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W7 idempotency_in_flight in noEffect",
    { status: 409, code: "idempotency_in_flight", body: {} },
    lists(["idempotency_in_flight"]),
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W23 action_unresolved 409, unlisted",
    { status: 409, code: "action_unresolved", body: {} },
    NO_LISTS,
    "copy",
    "notRun",
  ],
  [
    "W23 action_unresolved 409 in noEffect",
    { status: 409, code: "action_unresolved", body: {} },
    lists(["action_unresolved"]),
    "copy",
    "notRun",
  ],
  [
    "redirected action_unresolved 409",
    { status: 409, code: "action_unresolved", body: {}, redirected: true },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W26 action_unresolved 400",
    { status: 400, code: "action_unresolved", body: {} },
    NO_LISTS,
    "copy",
    "mayHaveRun",
  ],
  [
    "W8 maintenance in noEffect",
    { status: 503, code: "maintenance", body: {} },
    lists(["maintenance"]),
    "copy",
    "copy",
  ],
  [
    "W8 store_unavailable in noEffect",
    { status: 503, code: "store_unavailable", body: {} },
    lists(["store_unavailable"]),
    "copy",
    "copy",
  ],
  [
    "W9 stale_version in noEffect",
    { status: 409, code: "stale_version", body: {} },
    lists(["stale_version"]),
    "copy",
    "copy",
  ],
  [
    "W9 a listed 5xx on a plain layer",
    { status: 503, code: "chat_unreadable", body: {} },
    lists(["chat_unreadable"]),
    "copy",
    "copy",
  ],
  [
    "W10 or W11 app 4xx, no lists",
    { status: 409, code: "name_taken", body: {} },
    NO_LISTS,
    "copy",
    "mayHaveRun",
  ],
  [
    "W10 or W11 rate_limited, no lists",
    { status: 429, code: "rate_limited", body: {} },
    NO_LISTS,
    "copy",
    "mayHaveRun",
  ],
  [
    "W11 upload_over_cap 413",
    { status: 413, code: "upload_over_cap", body: {} },
    NO_LISTS,
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W11 upload_over_cap 413 in noEffect",
    { status: 413, code: "upload_over_cap", body: {} },
    lists(["upload_over_cap"]),
    "mayHaveRun",
    "mayHaveRun",
  ],
  ["W11 busy 503", { status: 503, code: "busy", body: {} }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  ["redirected 429", { status: 429, redirected: true }, NO_LISTS, "mayHaveRun", "mayHaveRun"],
  [
    "redirected 409 in noEffect",
    { status: 409, code: "name_taken", body: {}, redirected: true },
    lists(["name_taken"]),
    "mayHaveRun",
    "mayHaveRun",
  ],
  [
    "W11 sync_failed 502 outside the lists",
    { status: 502, code: "sync_failed", body: {} },
    lists(["name_taken"]),
    "mayHaveRun",
    "mayHaveRun",
  ],
];

const expected = (a: Answer, first: boolean): WriteOutcome =>
  a === "copy" ? (first ? "notRun" : "mayHaveRun") : a;

describe("writeOutcome", () => {
  for (const [row, failure, l, plain, wire] of ROWS) {
    for (const first of [true, false]) {
      it(`${row}, first ${String(first)}: plain and httpwire`, () => {
        expect(writeOutcome(failure, l, false, first)).toBe(expected(plain, first));
        expect(writeOutcome(failure, l, true, first)).toBe(expected(wire, first));
      });
    }
  }

  it("answers mayHaveRun for every httpwire code but wire_mismatch and action_unresolved with no lists", () => {
    const notRun = new Set(["wire_mismatch", "action_unresolved"]);
    for (const code of WIRE_CODES) {
      const answer = writeOutcome({ status: 409, code, body: {} }, NO_LISTS, true, true);
      expect([code, answer]).toEqual([code, notRun.has(code) ? "notRun" : "mayHaveRun"]);
    }
  });
});

describe("windowEnded", () => {
  it("ends a keyed resend's window on whichever clock reaches its end first", () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(10_000);
    const mono = vi.spyOn(performance, "now").mockReturnValue(100);
    const sends = { firstAt: 10_000, firstMono: 100, uncertain: true };
    expect(windowEnded(sends, true, 1000)).toBe(false);
    now.mockReturnValue(10_000 - 3_600_000);
    mono.mockReturnValue(1099);
    expect(windowEnded(sends, true, 1000)).toBe(false);
    mono.mockReturnValue(1100);
    expect(windowEnded(sends, true, 1000)).toBe(true);
    now.mockReturnValue(11_000);
    mono.mockReturnValue(100);
    expect(windowEnded(sends, true, 1000)).toBe(true);
    expect(windowEnded({ ...sends, uncertain: false }, true, 1000)).toBe(false);
    expect(windowEnded(sends, false, 1000)).toBe(false);
  });
});

describe("failedAttempt", () => {
  const call = { keyed: true, windowMs: 1000, httpwire: false };

  it("keeps any message exactly, whatever the outcome and call", async () => {
    await fc.assert(
      fc.property(
        fc.string(),
        fc.constantFrom<WriteOutcome>("notRun", "mayHaveRun"),
        fc.boolean(),
        fc.boolean(),
        (message, outcome, keyed, httpwire) => {
          const sends = { firstAt: 1, firstMono: 1, uncertain: false };
          const err = failedAttempt(
            sends,
            { error: { message, mayHaveRun: outcome === "mayHaveRun" }, outcome },
            { keyed, windowMs: keyed ? 1000 : undefined, httpwire },
          );
          expect(err.message).toBe(message);
        },
      ),
    );
  });

  it("marks a mayHaveRun once, records it, and gives a keyed row its deadline", () => {
    const sends = { firstAt: 5000, uncertain: false };
    const err = failedAttempt(
      sends,
      { error: { message: "lost", code: "network" }, outcome: "mayHaveRun" },
      call,
    );
    expect(err).toBeInstanceOf(ActionError);
    expect(err.message).toBe("lost");
    expect([err.mayHaveRun, err.replayUntil, sends.uncertain]).toEqual([true, 6000, true]);
    const again = failedAttempt(
      sends,
      { error: { message: err.message }, outcome: "mayHaveRun" },
      call,
    );
    expect(again.message).toBe(err.message);
  });

  it("gives no deadline once the window has ended on the monotonic clock, whatever the wall clock says", () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    const mono = vi.spyOn(performance, "now").mockReturnValue(1199);
    const sends = { firstAt: 5000, firstMono: 200, uncertain: false };
    const lost = { error: { message: "lost" }, outcome: "mayHaveRun" } as const;
    expect(failedAttempt(sends, lost, call).replayUntil).toBe(6000);
    mono.mockReturnValue(1200);
    const late = failedAttempt(sends, lost, call);
    expect([late.mayHaveRun, late.replayUntil]).toEqual([true, undefined]);
  });

  it("records half the window past the first send's monotonic time as the replay bound", () => {
    const sends = { firstAt: 5000, firstMono: 200, uncertain: false };
    const err = failedAttempt(sends, { error: { message: "lost" }, outcome: "mayHaveRun" }, call);
    expect(attemptOf(err)).toEqual({ replayBound: 700 });
    const ran = failedAttempt(sends, { error: { message: "x" }, outcome: "notRun" }, call);
    expect(attemptOf(ran)).toEqual({});
  });

  it("keeps a hook's mayHaveRun, final and manualRetry over a notRun outcome", () => {
    const sends = { firstAt: 5000, uncertain: false };
    const err = failedAttempt(
      sends,
      {
        error: {
          message: "x",
          status: 400,
          mayHaveRun: true,
          final: true,
          manualRetry: true,
          replayUntil: 1,
        },
        outcome: "notRun",
      },
      call,
    );
    expect([err.mayHaveRun, err.final, err.manualRetry, err.replayUntil]).toEqual([
      true,
      true,
      true,
      6000,
    ]);
    expect(sends.uncertain).toBe(true);
  });

  it("settles the sends on notRun and gives no deadline to an unkeyed or windowless row", () => {
    const sends = { firstAt: 5000, uncertain: true };
    const ran = failedAttempt(
      sends,
      { error: { message: "x", status: 409 }, outcome: "notRun" },
      call,
    );
    expect([ran.mayHaveRun, ran.replayUntil, sends.uncertain]).toEqual([
      undefined,
      undefined,
      false,
    ]);
    const lost = { error: { message: "x" }, outcome: "mayHaveRun" } as const;
    const unkeyed = failedAttempt(sends, lost, { ...call, keyed: false });
    const windowless = failedAttempt(sends, lost, { ...call, windowMs: undefined });
    expect([unkeyed.replayUntil, windowless.replayUntil]).toEqual([undefined, undefined]);
  });

  it("keeps status, code and cause, and leaves an httpwire failure to a person unless the row replays", () => {
    const cause = new Error("c");
    const f = {
      error: { message: "x", status: 409, code: "k", cause },
      outcome: "notRun",
    } as const;
    const err = failedAttempt({ uncertain: false }, f, {
      ...call,
      windowMs: undefined,
      httpwire: true,
    });
    expect([err.status, err.code, err.cause, err.manualRetry, err.message]).toEqual([
      409,
      "k",
      cause,
      true,
      "x",
    ]);
    expect(
      failedAttempt({ uncertain: false }, f, { ...call, httpwire: true }).manualRetry,
    ).not.toBe(true);
  });

  it("leaves a refusal of a keyed row that replays to a person, on either layer", () => {
    const f = { error: { message: "x", status: 429 }, outcome: "notRun", refused: true } as const;
    for (const httpwire of [false, true]) {
      expect(failedAttempt({ uncertain: false }, f, { ...call, httpwire }).manualRetry).toBe(true);
    }
  });
});

describe("refused", () => {
  it.each([
    [{ status: 400 }, true],
    [{ status: 409, code: "stale_version", body: {} }, true],
    [{ status: 503, code: "maintenance", body: {} }, true],
    [{ status: 500, code: "unexpected" }, false],
    [{ status: 503 }, false],
    [{ status: 502, code: "outcome_unknown", body: {} }, false],
    [{ status: 500, code: "internal_error", body: {} }, false],
    [{ status: 504, code: "timeout", body: {} }, false],
    [{ status: 409, code: "idempotency_in_flight", body: {} }, false],
    [{ status: 0, code: "network" }, false],
    [{ status: 200, code: "decode" }, false],
  ] as const)("%o refuses: %s", (failure, want) => {
    expect(refused(failure)).toBe(want);
  });
});

describe("windowEndedError", () => {
  it("is a final may-have-run failure coded replay_window_ended", () => {
    const err = windowEndedError();
    expect(err).toBeInstanceOf(ActionError);
    expect(REPLAY_WINDOW_ENDED).toBe("replay_window_ended");
    expect({
      message: err.message,
      code: err.code,
      mayHaveRun: err.mayHaveRun,
      final: err.final,
      status: err.status,
    }).toEqual({
      message: "replay window ended",
      code: "replay_window_ended",
      mayHaveRun: true,
      final: true,
      status: undefined,
    });
  });

  it("is the error of windowEndedFailure, which may have run", () => {
    const f = windowEndedFailure();
    expect(f.outcome).toBe("mayHaveRun");
    expect(f.error.code).toBe(REPLAY_WINDOW_ENDED);
    expect(f.error.final).toBe(true);
  });
});

describe("decideFailure", () => {
  const failed: Failed = {
    error: new ActionError("no", { status: 502, code: "upstream" }),
    outcome: "mayHaveRun",
    refused: false,
  };
  const answer = { status: 502 };
  const kept = { ok: false, ...failed };

  it.each([
    ["no hook", failed, { status: 502 }, false, false],
    ["a status-0 answer", failed, { status: 0 }, false, true],
    ["a negative status", failed, { status: -1 }, false, true],
    ["a NaN status", failed, { status: NaN }, false, true],
    ["an aborted attempt", failed, answer, true, true],
    [
      "a waiting failure",
      { ...failed, waiting: { code: "action_unresolved", detail: {} } },
      answer,
      false,
      true,
    ],
    ["a final failure", { ...failed, error: { message: "no", final: true } }, answer, false, true],
  ] as const)("skips the hook for %s and keeps the failure", async (_n, f, a, aborted, hooked) => {
    const hook = vi.fn(() => ({ kind: "success" as const, value: 1 }));
    await expect(decideFailure(f, a, aborted, hooked ? hook : undefined)).resolves.toEqual({
      ok: false,
      ...f,
    });
    expect(hook).not.toHaveBeenCalled();
  });

  it("resolves a success decision with its value, for a failure that may have run", async () => {
    await expect(
      decideFailure(failed, answer, false, () => ({ kind: "success", value: "v" })),
    ).resolves.toEqual({ ok: true, value: "v" });
  });

  it("awaits a hook that returns a promise", async () => {
    const hook = () => Promise.resolve({ kind: "success", value: 2 }) as never;
    await expect(decideFailure(failed, answer, false, hook)).resolves.toEqual({
      ok: true,
      value: 2,
    });
  });

  it("keeps the failure for an undefined decision", async () => {
    await expect(decideFailure(failed, answer, false, () => undefined)).resolves.toEqual(kept);
  });

  it("rebuilds a replacement error from its own fields, keeping the outcome", async () => {
    const cause = new Error("root");
    const decided = await decideFailure(failed, answer, false, () => ({
      kind: "error",
      error: {
        message: "worded",
        status: 409,
        code: "taken",
        cause,
        mayHaveRun: true,
        final: true,
        manualRetry: true,
        replayUntil: 99,
      },
    }));
    expect(decided.ok).toBe(false);
    if (decided.ok) return;
    expect(decided.outcome).toBe("mayHaveRun");
    expect(decided.refused).toBe(false);
    expect(decided.error).toBeInstanceOf(ActionError);
    const e = decided.error;
    expect([e.message, e.status, e.code, e.cause, e.mayHaveRun, e.final, e.manualRetry]).toEqual([
      "worded",
      409,
      "taken",
      cause,
      true,
      true,
      true,
    ]);
    expect(decided.error.replayUntil).toBeUndefined();
  });

  it("copies no field a replacement leaves out", async () => {
    const decided = await decideFailure(failed, answer, false, () => ({
      kind: "error",
      error: { message: "bare" },
    }));
    if (decided.ok) throw new Error("expected a failure");
    const e = decided.error;
    expect([e.status, e.code, e.cause, e.mayHaveRun, e.final, e.manualRetry]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("never clears the classified flags: failedAttempt restores mayHaveRun and keeps manualRetry", async () => {
    const decided = await decideFailure(
      { ...failed, error: { message: "no", manualRetry: true } },
      answer,
      false,
      () => ({ kind: "error", error: { message: "worded", mayHaveRun: false } }),
    );
    if (decided.ok) throw new Error("expected a failure");
    const thrown = failedAttempt({ uncertain: false }, decided, {
      keyed: false,
      windowMs: undefined,
      httpwire: true,
    });
    expect([thrown.message, thrown.mayHaveRun, thrown.manualRetry]).toEqual(["worded", true, true]);
  });

  it("fails with the thrown error when the hook throws", async () => {
    const decided = await decideFailure(failed, answer, false, () => {
      throw new ActionError("hook broke", { code: "hook" });
    });
    if (decided.ok) throw new Error("expected a failure");
    expect([decided.error.message, decided.error.code, decided.outcome]).toEqual([
      "hook broke",
      "hook",
      "mayHaveRun",
    ]);
  });

  it.each([
    ["null", null],
    ["a string", "success"],
    ["an unknown kind", { kind: "retry" }],
    ["no kind", { value: 1 }],
  ])("fails bad_decision for a decision that is %s", async (_n, v) => {
    const decided = await decideFailure(failed, answer, false, () => v as never);
    if (decided.ok) throw new Error("expected a failure");
    expect(decided.error.message).toBe("decodeError returned neither undefined nor a decision");
    expect(decided.error.code).toBe("bad_decision");
    expect(decided.outcome).toBe("mayHaveRun");
  });
});
