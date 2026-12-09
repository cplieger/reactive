import { afterEach, describe, expect, it, vi } from "vitest";

import { keyedAction, type KeyedAction } from "./action.js";
import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";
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
}
interface View {
  readonly expect: string;
}

const specOf = (draft: Draft): EndpointSpec => ({
  method: "POST",
  wire: WIRE,
  path: "/api/notes",
  operation: "notes.create",
  route: "POST /api/notes",
  body: { kind: "json", value: draft.body },
  answers: { 200: { body: "json" }, 201: { body: "json" } },
  codes: ["account_mismatch"],
  noEffect: ["account_mismatch"],
  preLookup: ["account_mismatch"],
  replay: { windowMs: WINDOW },
});

function restore(
  draft: Draft,
  view: View,
): { intent?: KeyedAction; checkOnly: boolean; foreign: boolean } {
  const spec = specOf(draft);
  const saved = JSON.parse(sessionStorage.getItem(`intent:${draft.id}`) ?? "null") as {
    operation?: string;
    body?: string;
    account?: string;
    checkOnly?: boolean;
    key: string;
    firstSentAt: number;
  } | null;
  const foreign = saved !== null && saved.account !== view.expect;
  const same =
    !foreign && saved?.operation === spec.operation && saved.body === JSON.stringify(draft.body);
  const intent = same ? keyedAction(WINDOW, saved) : undefined;
  const checkOnly = !foreign && saved?.checkOnly === true;
  return { ...(intent !== undefined && { intent }), checkOnly, foreign };
}

/** The documented press: the request is built once, with the account `view()` had then. */
function press(intent: KeyedAction, draft: Draft, view: () => View) {
  const spec = specOf(draft);
  const entry = `intent:${draft.id}`;
  const expect = view().expect;
  const request = (key: string) => {
    sessionStorage.setItem(
      entry,
      JSON.stringify({
        key,
        firstSentAt: intent.firstSentAt,
        operation: spec.operation,
        account: expect,
        body: JSON.stringify(draft.body),
      }),
    );
    return clientRequest(spec, (v) => v, { key, expect });
  };
  return async () => {
    const res = await intent.send(request);
    if (intent.outcome === "done" || intent.outcome === "notRun") {
      sessionStorage.removeItem(entry);
    }
    return res;
  };
}

function send(intent: KeyedAction, draft: Draft, view: View) {
  return press(intent, draft, () => view)();
}

describe("the documented keyed draft", () => {
  it("is saved before its request goes out, and a reload resends the same key", async () => {
    const row = keyedRow({ windowMs: WINDOW, wireVersion: WIRE, loseFirstReply: true });
    const savedAtSend: (string | null)[] = [];
    configureClient({
      fetchFn: (url, init) => {
        savedAtSend.push(sessionStorage.getItem("intent:a"));
        return row.fetchFn(url, init);
      },
    });
    const draft = { id: "a", body: { text: "hi" } };
    const view = { expect: "ada" };
    const first = keyedAction(WINDOW);
    await send(first, draft, view);
    expect(first.outcome).toBe("mayHaveRun");
    expect(JSON.parse(savedAtSend[0] ?? "{}")).toMatchObject({ key: first.key });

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
    const resend = press(intent, { id: "a", body: { text: "ada's" } }, () => page.view);
    await resend();
    expect(intent.canSend()).toBe(true);
    page.view = { expect: "bob" };
    await expect(resend()).resolves.toMatchObject({ failure: "http", code: "account_mismatch" });
    expect(sentExpect).toEqual(['"ada"', '"ada"']);
    expect(runs).toBe(0);
    expect(intent.canSend()).toBe(false);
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
      () => new Promise<Response>((resolve) => answers.push(() => void mismatch().then(resolve))),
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
    const onAccountMismatch = (from: View): Promise<void> => {
      if (from !== view) {
        return Promise.resolve();
      }
      view.suspended = true;
      return (reread ??= reload().finally(() => (reread = undefined)));
    };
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
