import { afterEach, describe, expect, it, vi } from "vitest";

import { keyedAction, type KeyedAction } from "./action.js";
import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";
import { accountHintOf } from "./request.js";
import { keyedRow } from "./test-helpers/keyed-row.js";

// docs/transport.md "Keeping an intent across a reload" and "The account", run as written there.

const WIRE = "0123456789abcdef";
const WINDOW = 60_000;

afterEach(() => {
  _resetClientForTest();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

interface Draft {
  readonly id: string;
  readonly body: { readonly text: string };
  readonly query?: string;
  readonly version?: string;
}
interface View {
  readonly expect: string;
}
interface SavedIntent {
  readonly key: string;
  readonly firstSentAt: number;
  readonly account: string;
  readonly request: string;
  readonly checkOnly?: boolean;
}

const decodeNote = (v: unknown): unknown => v;

/** The app's own step: an entry marked check-only is shown, never sent. */
function markCheckOnly(entry: string): void {
  const saved = JSON.parse(sessionStorage.getItem(entry) ?? "{}") as object;
  sessionStorage.setItem(entry, JSON.stringify({ ...saved, checkOnly: true }));
}

/**
 * The app drawing a draft: an intent that may have run and can no longer be sent, with no send of
 * it in flight, is check-only.
 */
function draw(intent: KeyedAction, draft: Draft, sending: boolean): void {
  if (!sending && intent.outcome === "mayHaveRun" && !intent.canSend()) {
    markCheckOnly(`intent:${draft.id}`);
  }
}

/** The spec of one intent, built once from a copy of the draft. */
const specOf = (draft: Draft) =>
  ({
    method: "POST",
    wire: WIRE,
    path: draft.query === undefined ? "/api/notes" : `/api/notes?${draft.query}`,
    operation: "notes.create",
    route: "POST /api/notes",
    headers: draft.version === undefined ? {} : { "If-Match": draft.version },
    body: { kind: "json", value: structuredClone(draft.body) },
    answers: { 200: { body: "json" }, 201: { body: "json" } },
    codes: ["account_mismatch"],
    noEffect: ["account_mismatch"],
    preLookup: ["account_mismatch"],
    replay: { windowMs: WINDOW },
  }) satisfies EndpointSpec;

function restore(
  draft: Draft,
  view: View,
): { intent?: KeyedAction; checkOnly: boolean; foreign: boolean } {
  const spec = specOf(draft);
  const entry = `intent:${draft.id}`;
  const body = JSON.stringify(spec.body.value);
  const sent = JSON.stringify([spec.operation, spec.path, spec.headers ?? {}, body]);
  const saved = JSON.parse(sessionStorage.getItem(entry) ?? "null") as SavedIntent | null;
  const foreign = saved !== null && saved.account !== view.expect;
  const same = !foreign && saved?.request === sent;
  const intent = same ? keyedAction(spec.replay.windowMs, saved) : undefined;
  const checkOnly = same && saved?.checkOnly === true;
  return { ...(intent !== undefined && { intent }), checkOnly, foreign };
}

/** The documented press: the request is built once, with the account `view` had then. */
function press(intent: KeyedAction, draft: Draft, view: View) {
  const spec = specOf(draft);
  const entry = `intent:${draft.id}`;
  const expect = view.expect;
  const body = JSON.stringify(spec.body.value);
  const sent = JSON.stringify([spec.operation, spec.path, spec.headers ?? {}, body]);
  const request = (key: string) => {
    sessionStorage.setItem(
      entry,
      JSON.stringify({ key, firstSentAt: intent.firstSentAt, account: expect, request: sent }),
    );
    return clientRequest(spec, decodeNote, { key, expect });
  };
  return async () => {
    const res = await intent.send(request);
    if (intent.outcome !== "mayHaveRun") {
      sessionStorage.removeItem(entry);
    } else if (!intent.canSend()) {
      markCheckOnly(entry);
    }
    return res;
  };
}

function send(intent: KeyedAction, draft: Draft, view: View) {
  return press(intent, draft, view)();
}

describe("the documented keyed draft", () => {
  it("is saved before its request goes out, and a reload resends the same key", async () => {
    const row = keyedRow({ windowMs: WINDOW, wireVersion: WIRE, loseFirstReply: true });
    const savedAtSend: (string | null)[] = [];
    const bodies: unknown[] = [];
    configureClient({
      fetchFn: (url, init) => {
        savedAtSend.push(sessionStorage.getItem("intent:a"));
        bodies.push(init?.body);
        return row.fetchFn(url, init);
      },
    });
    const draft = { id: "a", body: { text: "hi" } };
    const view = { expect: "ada" };
    const first = keyedAction(WINDOW);
    await send(first, draft, view);
    expect(first.outcome).toBe("mayHaveRun");
    const saved = JSON.parse(savedAtSend[0] ?? "{}") as SavedIntent;
    expect(saved).toMatchObject({ key: first.key });
    expect((JSON.parse(saved.request) as unknown[])[3]).toBe(bodies[0]);

    const { intent, checkOnly } = restore(draft, view);
    expect(checkOnly).toBe(false);
    expect(intent?.key).toBe(first.key);
    if (intent !== undefined) {
      await send(intent, draft, view);
    }
    expect(row.runs()).toBe(1);
    expect(intent?.outcome).toBe("done");
    expect(sessionStorage.getItem("intent:a")).toBeNull();
  });

  it("keeps two drafts apart and restores no entry saved for another request", async () => {
    configureClient({ fetchFn: () => Promise.reject(new TypeError("lost")) });
    const view = { expect: "ada" };
    const a = { id: "a", body: { text: "one" } };
    const b = { id: "b", body: { text: "two" } };
    const ia = keyedAction(WINDOW);
    const ib = keyedAction(WINDOW);
    await send(ia, a, view);
    await send(ib, b, view);
    expect(restore(a, view).intent?.key).toBe(ia.key);
    expect(restore(b, view).intent?.key).toBe(ib.key);
    expect(restore({ id: "a", body: { text: "edited" } }, view).intent).toBeUndefined();
  });

  it.each([
    ["its query", { query: "pin=1" }],
    ["a header", { version: '"v2"' }],
    ["its body", { body: { text: "edited" } }],
  ])("restores no intent for the same draft with only %s changed", async (_name, change) => {
    configureClient({ fetchFn: () => Promise.reject(new TypeError("lost")) });
    const view = { expect: "ada" };
    const draft = { id: "a", body: { text: "one" } };
    const intent = keyedAction(WINDOW);
    await send(intent, draft, view);
    expect(restore(draft, view).intent?.key).toBe(intent.key);
    expect(restore({ ...draft, ...change }, view).intent).toBeUndefined();
  });

  it("marks an intent whose window this page saw end check-only, though a reload's wall clock says it is open", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const mono = vi.spyOn(performance, "now").mockReturnValue(500);
    configureClient({ fetchFn: () => Promise.reject(new TypeError("lost")) });
    const view = { expect: "ada" };
    const draft = { id: "a", body: { text: "one" } };
    const intent = keyedAction(WINDOW);
    await send(intent, draft, view);
    expect(intent.canSend()).toBe(true);
    now.mockReturnValue(1_000_000 - 3_600_000);
    mono.mockReturnValue(500 + WINDOW);
    draw(intent, draft, false);
    mono.mockReturnValue(0);
    now.mockReturnValue(1_000_000 + 1);
    expect(restore(draft, view)).toMatchObject({ checkOnly: true, foreign: false });
  });

  it("leaves an intent drawn while its send was in flight sendable after the reply is lost", async () => {
    let lose!: () => void;
    const fetchFn = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((_resolve, reject) => {
          lose = () => {
            reject(new TypeError("lost"));
          };
        }),
    );
    configureClient({ fetchFn });
    const view = { expect: "ada" };
    const draft = { id: "a", body: { text: "one" } };
    const intent = keyedAction(WINDOW);
    let sending = true;
    const pending = send(intent, draft, view).finally(() => {
      sending = false;
    });
    await vi.waitFor(() => {
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    expect(intent.outcome).toBe("mayHaveRun");
    expect(intent.canSend()).toBe(false);
    draw(intent, draft, sending);
    lose();
    await pending;
    draw(intent, draft, sending);
    expect(intent.canSend()).toBe(true);
    const restored = restore(draft, view);
    expect(restored).toMatchObject({ checkOnly: false, foreign: false });
    expect(restored.intent?.key).toBe(intent.key);
  });

  it("restores nothing for a fresh draft, which stays sendable", () => {
    expect(restore({ id: "fresh", body: { text: "new" } }, { expect: "ada" })).toEqual({
      checkOnly: false,
      foreign: false,
    });
  });

  it("restores no intent of a draft saved under another account, and marks it foreign", async () => {
    configureClient({ fetchFn: () => Promise.reject(new TypeError("lost")) });
    const draft = { id: "a", body: { text: "one" } };
    await send(keyedAction(WINDOW), draft, { expect: "ada" });
    expect(restore(draft, { expect: "bob" })).toEqual({ checkOnly: false, foreign: true });
    expect(restore(draft, { expect: "ada" }).intent).toBeDefined();
  });

  it("marks a send that may have run and can no longer be sent check-only", async () => {
    configureClient({
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              code: "idempotency_credential_changed",
              message: "m",
              remediation: "r",
              request_id: "q",
            }),
            {
              status: 422,
              headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
            },
          ),
        ),
    });
    const draft = { id: "a", body: { text: "hi" } };
    const view = { expect: "ada" };
    const intent = keyedAction(WINDOW);
    await send(intent, draft, view);
    expect(intent.outcome).toBe("mayHaveRun");
    expect(intent.canSend()).toBe(false);
    expect(restore(draft, view)).toMatchObject({ checkOnly: true, foreign: false });
  });

  it("resends with the press's account after another signs in, which the server refuses", async () => {
    const page: { view: View } = { view: { expect: "ada" } };
    let runs = 0;
    const sentExpect: (string | null)[] = [];
    configureClient({
      fetchFn: (_url, init) => {
        const expected = new Headers(init?.headers).get("Account-Expect");
        sentExpect.push(expected);
        if (sentExpect.length === 1) {
          return Promise.reject(new TypeError("never reached the server"));
        }
        const signedIn = `"${page.view.expect}"`;
        if (expected !== signedIn) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                code: "account_mismatch",
                message: "m",
                remediation: "r",
                request_id: "q",
              }),
              {
                status: 409,
                headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
              },
            ),
          );
        }
        runs++;
        return Promise.resolve(
          new Response("{}", {
            headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
          }),
        );
      },
    });
    const intent = keyedAction(WINDOW);
    const resend = press(intent, { id: "a", body: { text: "ada's" } }, page.view);
    await resend();
    expect(intent.canSend()).toBe(true);
    page.view = { expect: "bob" };
    await expect(resend()).resolves.toMatchObject({ failure: "http", code: "account_mismatch" });
    expect(sentExpect).toEqual(['"ada"', '"ada"']);
    expect(runs).toBe(0);
    expect(intent.canSend()).toBe(false);
  });
});

describe("the documented account read", () => {
  it("fills the view with the read's data and its unquoted Account-Hint", async () => {
    configureClient({
      fetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ text: "hi" }), {
            headers: {
              "Content-Type": "application/json",
              "Wire-Version": WIRE,
              "Account-Hint": '"ada"',
            },
          }),
        ),
    });
    const readSpec: EndpointSpec = {
      method: "GET",
      wire: WIRE,
      path: "/api/notes/a",
      operation: "notes.get",
      route: "GET /api/notes/{id}",
      answers: { 200: { body: "json" } },
      codes: [],
      noEffect: [],
      preLookup: [],
    };
    let view: { readonly note?: unknown; readonly expect: string } = { expect: "" };
    const read = await clientRequest(readSpec, decodeNote);
    if (read.ok) {
      view = { note: read.data, expect: accountHintOf(read.headers) ?? "" };
    }
    expect(view).toEqual({ note: { text: "hi" }, expect: "ada" });
  });
});

describe("the documented account mismatch", () => {
  const mismatch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({
          code: "account_mismatch",
          message: "m",
          remediation: "r",
          request_id: "q",
        }),
        { status: 409, headers: { "Content-Type": "application/json", "Wire-Version": WIRE } },
      ),
    );

  it.each([
    ["after both refusals", false],
    ["between the two refusals", true],
  ])("re-reads once and replays no write when the re-read ends %s", async (_name, between) => {
    const answers: (() => void)[] = [];
    const fetchFn = vi.fn<typeof fetch>(
      () =>
        new Promise<Response>((resolve, reject) =>
          answers.push(() => {
            mismatch().then(resolve, reject);
          }),
        ),
    );
    configureClient({ fetchFn });
    let view: View & { suspended?: boolean } = { expect: "ada" };
    let finish!: () => void;
    const reload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = () => {
            view = { expect: "bob" };
            resolve();
          };
        }),
    );
    let reread: Promise<void> | undefined;
    function onAccountMismatch(from: View): Promise<void> {
      if (from !== view) {
        return Promise.resolve(); // already replaced
      }
      view.suspended = true;
      return (reread ??= reload().finally(() => (reread = undefined)));
    }
    const write = async (draft: Draft) => {
      const from = view;
      const res = await send(keyedAction(WINDOW), draft, from);
      if (!res.ok && res.failure === "http" && res.code === "account_mismatch") {
        await onAccountMismatch(from);
      }
    };
    const first = write({ id: "a", body: { text: "one" } });
    const second = write({ id: "b", body: { text: "two" } });
    await vi.waitFor(() => {
      expect(answers).toHaveLength(2);
    });
    answers[0]?.();
    await vi.waitFor(() => {
      expect(reload).toHaveBeenCalledTimes(1);
    });
    if (between) {
      finish();
      await first;
    }
    answers[1]?.();
    if (!between) {
      await new Promise((r) => setTimeout(r, 0));
      finish();
    }
    await Promise.all([first, second]);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(view).toEqual({ expect: "bob" });
  });
});
