import { RESEND_CASES, type ResendAnswer } from "@cplieger/httpwire/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { accountChanged } from "./account.js";
import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ClientFailure,
  type EndpointSpec,
} from "./client.js";

// httpwire's rules of "Sending a write again", which every API's document carries.

const WIRE = "3.4";

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
  });
});

afterEach(() => {
  _resetClientForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const head = { "Content-Type": "application/json", "Wire-Version": WIRE };

const proxy = (status: number) => new Response("<h1>Bad gateway</h1>", { status });

/** The answer of one sending, `afterMs` after it. */
async function answer(a: ResendAnswer): Promise<Response> {
  if (a.afterMs !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, a.afterMs));
  }
  switch (a.kind) {
    case "lost":
      throw new TypeError("connection reset");
    case "cut":
      return new Response(
        new ReadableStream({
          start: (c) => {
            c.error(new TypeError("cut"));
          },
        }),
        { headers: head },
      );
    case "proxy":
      return proxy(502);
    case "other":
      return new Response("<h1>Sign in</h1>", { headers: { "Content-Type": "text/html" } });
    case "success":
      return new Response("{}", { headers: head });
    case "refusal": {
      const { status, code, retryAfterMs } = a;
      const envelope = { code, message: "m", remediation: "r", request_id: "q" };
      return new Response(
        JSON.stringify({
          ...envelope,
          ...(retryAfterMs !== undefined && { retry_after_ms: retryAfterMs }),
        }),
        { status, headers: head },
      );
    }
  }
}

const LOST: ResendAnswer = { kind: "lost" };
const DONE: ResendAnswer = { kind: "success" };

/** A server that gives `answers` in their order and the last one for good. */
function server(...answers: readonly ResendAnswer[]) {
  // As text, since each sending reuses the request it is made from.
  const sent: string[] = [];
  const at: number[] = [];
  configureClient({
    fetchFn: (url, init) => {
      const { signal: _signal, headers, ...rest } = init ?? {};
      sent.push(JSON.stringify([url, rest, [...new Headers(headers)]]));
      at.push(performance.now());
      const next = answers[Math.min(sent.length, answers.length) - 1];
      return next === undefined ? Promise.reject(new Error("no answer")) : answer(next);
    },
  });
  return { sent, at: () => at.map((t) => t - (at[0] ?? 0)) };
}

/** A write whose codes are those `answers` refuse with. */
function write(
  method: string,
  replay: EndpointSpec["replay"],
  answers: readonly ResendAnswer[] = [],
): EndpointSpec {
  const refusals = answers.flatMap((a) => (a.kind === "refusal" ? [a] : []));
  const gone = replay?.gone;
  return {
    method,
    wire: WIRE,
    path: "/api/notes/n1",
    operation: "notes.write",
    route: `${method} /api/notes/{id}`,
    ...(replay?.tag === true && { headers: { "If-Match": '"v7"' } }),
    ...(method !== "DELETE" && { body: { kind: "json", value: { text: "x" } } }),
    answers: gone === undefined ? { 200: { body: "json" } } : { 204: { body: "none" } },
    codes: [...refusals.map((a) => a.code), ...(gone === undefined ? [] : [gone])],
    noEffect: refusals.filter((a) => a.noEffect).map((a) => a.code),
    preLookup: refusals.filter((a) => a.preLookup).map((a) => a.code),
    ...(replay !== undefined && { replay }),
  };
}

const KEYED = write("POST", { windowMs: 600_000 });

/** Runs `pending` to its end on the made-up clock. */
async function ended<R>(pending: Promise<R>): Promise<R> {
  let over = false;
  void pending.finally(() => (over = true));
  while (!over) {
    await vi.advanceTimersByTimeAsync(100);
  }
  return pending;
}

describe("a write that is sent again", () => {
  it.each(RESEND_CASES)("$name", async ({ method, replay, answers, sendings, want }) => {
    const { sent } = server(...answers);
    const r = await ended(clientRequest(write(method, replay, answers), (v) => v));
    expect(sent).toHaveLength(sendings);
    expect(r.ok ? "done" : r.mayHaveRun ? "mayHaveRun" : "refused").toBe(want);
  });

  it("is the same request each time, under one key, after 1, 2 and 4 seconds", async () => {
    const { sent, at } = server(LOST, LOST, LOST, DONE);
    const r = await ended(clientRequest(KEYED, (v) => v, { expect: "ada" }));
    expect(r).toMatchObject({ ok: true, data: {} });
    expect(at()).toEqual([0, 1000, 3000, 7000]);
    expect(new Set(sent).size).toBe(1);
    expect(JSON.parse(sent[0] ?? "")).toEqual([
      new URL("/api/notes/n1", location.href).href,
      expect.objectContaining({ method: "POST", body: '{"text":"x"}' }),
      expect.arrayContaining([
        ["idempotency-key", expect.stringMatching(/^".{22,}"$/)],
        ["account-expect", '"ada"'],
      ]),
    ]);
  });

  it("answers a delete that finds the thing gone with the delete's own success", async () => {
    server(LOST, {
      kind: "refusal",
      status: 404,
      code: "note_missing",
      noEffect: true,
    });
    const spec = write("DELETE", { tag: true, gone: "note_missing" });
    const r = await ended(clientRequest(spec, () => "never"));
    expect(r).toMatchObject({ ok: true, status: 204, data: undefined });
  });

  it("tells the page before each pause, and a throw there changes nothing", async () => {
    server(LOST, { kind: "proxy" }, DONE);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const heard: ClientFailure<string>[] = [];
    const r = await ended(
      clientRequest(KEYED, (v) => v, {
        onAgain: (failure) => {
          heard.push(failure);
          throw new Error("the page's own");
        },
      }),
    );
    expect(r.ok).toBe(true);
    expect(heard).toMatchObject([
      { failure: "network", mayHaveRun: true },
      { failure: "unexpected", status: 502, mayHaveRun: true },
    ]);
  });

  it("ends when the page ends it, in a pause too", async () => {
    const { sent } = server(LOST);
    const began = performance.now();
    const ctrl = new AbortController();
    const pending = clientRequest(KEYED, (v) => v, { signal: ctrl.signal });
    await vi.advanceTimersByTimeAsync(500);
    ctrl.abort();
    expect(await pending).toEqual({
      ok: false,
      failure: "cancelled",
      status: 0,
      sent: true,
      mayHaveRun: true,
    });
    expect(performance.now() - began).toBe(500);
    expect(vi.getTimerCount()).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("leaves nothing on the page's signal after a pause", async () => {
    server(LOST, DONE);
    const { signal } = new AbortController();
    const hear = vi.spyOn(signal, "addEventListener");
    await ended(clientRequest(KEYED, (v) => v, { signal }));
    const ends = hear.mock.calls.flatMap(([, , how]) =>
      typeof how === "object" && how.signal !== undefined ? [how.signal.aborted] : [],
    );
    expect(ends).toEqual([true]);
  });

  it("tells the page nothing more once it has ended the call, whatever still comes", async () => {
    const ctrl = new AbortController();
    configureClient({
      fetchFn: () => {
        ctrl.abort();
        return Promise.resolve(new Response("late", { status: 502 }));
      },
    });
    const onAgain = vi.fn();
    const r = await clientRequest(KEYED, (v) => v, { signal: ctrl.signal, onAgain });
    expect(r).toMatchObject({ failure: "cancelled", mayHaveRun: true });
    expect(onAgain).not.toHaveBeenCalled();
  });

  it("knows that nothing was done when the page ends it after refusals alone", async () => {
    const busy = {
      kind: "refusal",
      status: 503,
      code: "store_unavailable",
      noEffect: true,
    } as const;
    server(busy);
    const began = performance.now();
    const ctrl = new AbortController();
    const pending = clientRequest(write("PUT", { tag: true }, [busy]), (v) => v, {
      signal: ctrl.signal,
      onAgain: () => {
        ctrl.abort();
      },
    });
    expect(await pending).toMatchObject({ failure: "cancelled", mayHaveRun: false });
    expect(performance.now()).toBe(began);
  });

  it.each([502, 503, 504])("takes a proxy's own %i for no answer", async (status) => {
    let sent = 0;
    configureClient({
      fetchFn: () => (++sent === 1 ? Promise.resolve(proxy(status)) : answer(DONE)),
    });
    expect((await ended(clientRequest(KEYED, (v) => v))).ok).toBe(true);
    expect(sent).toBe(2);
  });

  it("takes a refusal that is not about this moment for an answer, whenever it was made", async () => {
    const forbidden = {
      kind: "refusal",
      status: 403,
      code: "auth_forbidden",
      noEffect: true,
      preLookup: true,
    } as const;
    const { sent } = server(forbidden);
    const r = await ended(clientRequest(write("PUT", { tag: true }, [forbidden]), (v) => v));
    expect(r).toMatchObject({ code: "auth_forbidden", mayHaveRun: false });
    expect(sent).toHaveLength(1);
  });

  it("ends at once in a pause when another account comes", async () => {
    server(LOST);
    const began = performance.now();
    const pending = clientRequest(KEYED, (v) => v);
    await vi.advanceTimersByTimeAsync(500);
    accountChanged();
    expect(await pending).toMatchObject({ failure: "cancelled", mayHaveRun: true });
    expect(performance.now() - began).toBe(500);
  });

  it("tells the page nothing more once another account has come", async () => {
    configureClient({
      fetchFn: () => {
        accountChanged();
        return Promise.reject(new TypeError("lost"));
      },
    });
    const onAgain = vi.fn();
    const r = await clientRequest(KEYED, (v) => v, { onAgain });
    expect(r).toMatchObject({ failure: "cancelled", mayHaveRun: true });
    expect(onAgain).not.toHaveBeenCalled();
  });

  it("calls a success open that came for the account before", async () => {
    server(DONE);
    const r = await clientRequest(KEYED, () => accountChanged());
    expect(r).toMatchObject({ ok: false, failure: "cancelled", mayHaveRun: true });
    const { body: _, ...read } = write("GET", undefined);
    const got = await clientRequest(read, () => accountChanged());
    expect(got).toMatchObject({ ok: false, failure: "cancelled", mayHaveRun: false });
  });

  it("knows that nothing was done when refusals alone came before another account", async () => {
    const busy = {
      kind: "refusal",
      status: 503,
      code: "store_unavailable",
      noEffect: true,
    } as const;
    server(busy);
    const ctrl = new AbortController();
    const pending = clientRequest(write("PUT", { tag: true }, [busy]), (v) => v, {
      signal: ctrl.signal,
      onAgain: () => {
        accountChanged();
        ctrl.abort();
      },
    });
    expect(await pending).toMatchObject({ failure: "cancelled", mayHaveRun: false });
  });

  it.each([
    ["the computer slept: the timer comes late", () => vi.advanceTimersByTime(0), 200_000],
    ["the clock was set forward", () => vi.setSystemTime(Date.now() + 200_000), 0],
  ])("is not sent past its time when %s", async (_name, jump, slept) => {
    const { sent } = server(LOST);
    const pending = clientRequest(write("PUT", { tag: true }), (v) => v);
    await vi.advanceTimersByTimeAsync(10);
    vi.spyOn(performance, "now").mockReturnValue(performance.now() + slept);
    jump();
    expect(await ended(pending)).toMatchObject({ failure: "network", mayHaveRun: true });
    expect(sent).toHaveLength(1);
  });

  it("counts on when the clock is set back", async () => {
    const { sent } = server(LOST);
    const pending = clientRequest(write("PUT", { tag: true }), (v) => v);
    await vi.advanceTimersByTimeAsync(10);
    vi.setSystemTime(Date.now() - 86_400_000);
    await ended(pending);
    expect(sent).toHaveLength(7);
  });

  it("is a read's or a plain write's one sending: nothing is sent again", async () => {
    const { sent } = server(LOST);
    const { body: _, ...read } = { ...write("GET", undefined) };
    expect(await ended(clientRequest(read, (v) => v))).toMatchObject({ mayHaveRun: false });
    expect(await ended(clientRequest(write("POST", undefined), (v) => v))).toMatchObject({
      mayHaveRun: true,
    });
    expect(sent).toHaveLength(2);
  });
});

// docs/transport.md "A write that is sent again", run as written there.
describe("the documented save", () => {
  const refused = { kind: "refusal", status: 409, code: "name_taken", noEffect: true } as const;

  it.each<[string, readonly ResendAnswer[], readonly string[]]>([
    ["saved after a lost answer", [LOST, DONE], ["No connection, trying again", "saved"]],
    ["refused", [refused], ["refused"]],
    [
      "refused after a lost answer",
      [LOST, refused],
      ["No connection, trying again", "It is not certain whether this was saved", "read"],
    ],
  ])("says what is known when it is %s", async (_name, answers, want) => {
    server(...answers);
    const said: string[] = [];
    const spec = write("POST", { windowMs: 600_000 }, answers);
    const view = { expect: "ada" };
    const decodeNote = (v: unknown) => v;
    const show = (text: string) => said.push(text);
    const showSaved = (_note: unknown) => said.push("saved");
    const showRefusal = (_failure: ClientFailure<string>) => said.push("refused");
    const reload = () => Promise.resolve(said.push("read"));
    const save = async () => {
      const res = await clientRequest(spec, decodeNote, {
        expect: view.expect,
        onAgain: () => show("No connection, trying again"),
      });
      if (res.ok) {
        showSaved(res.data);
      } else if (res.mayHaveRun) {
        show("It is not certain whether this was saved");
        void reload();
      } else {
        showRefusal(res);
      }
    };
    await ended(save());
    expect(said).toEqual(want);
  });
});
