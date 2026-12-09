import { createFakeServer, type GeneratedEndpoint } from "@cplieger/httpwire/testing";
import { afterEach, describe, expect, it } from "vitest";

import * as here from "./index.js";
import { _resetClientForTest, type EndpointSpec } from "./client.js";
import { openTab, until, type Tab } from "./test-helpers/tab.js";

// docs/transport.md "An account change".

const WIRE = "0123456789abcdef";
const HINT_A = `${"a".repeat(21)}A`;
const HINT_B = `${"b".repeat(21)}A`;
const CANCELLED = { ok: false, failure: "cancelled", status: 0, sent: true };

let tab: Tab | undefined;

afterEach(() => {
  _resetClientForTest();
  tab?.close();
  tab = undefined;
});

function decodeNotes(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) {
    throw new TypeError("not a list of notes");
  }
  return v as string[];
}

const notesSpec: EndpointSpec<200, "GET"> = {
  method: "GET",
  wire: WIRE,
  path: "/api/notes",
  operation: "notes.list",
  route: "GET /api/notes",
  answers: { 200: { body: "json" } },
  codes: ["auth_required"],
  noEffect: [],
  preLookup: [],
};

const saveSpec: EndpointSpec<200, "POST"> = {
  ...notesSpec,
  method: "POST",
  operation: "notes.save",
  route: "POST /api/notes",
  body: { kind: "json", value: { text: "x" } },
};

const signInSpec: EndpointSpec<200, "POST"> = {
  method: "POST",
  wire: WIRE,
  path: "/api/session",
  operation: "auth.signIn",
  route: "POST /api/session",
  body: { kind: "json", value: { user: "b" } },
  answers: { 200: { body: "json" } },
  codes: ["account_mismatch"],
  noEffect: ["account_mismatch"],
  preLookup: ["account_mismatch"],
  setsAccount: true,
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Wire-Version": WIRE },
  });

const authRequired = (): Response =>
  json({ code: "auth_required", message: "m", remediation: "r", request_id: "req-1" }, 401);

/** A `fetch` that answers when `release` is called, whatever its signal does meanwhile. */
function held(answer: () => Response): {
  readonly fetchFn: typeof fetch;
  readonly signals: (AbortSignal | undefined)[];
  release(): void;
} {
  const signals: (AbortSignal | undefined)[] = [];
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return {
    signals,
    release: () => {
      release();
    },
    fetchFn: async (_input, init) => {
      signals.push(init?.signal ?? undefined);
      await gate;
      return answer();
    },
  };
}

describe("an account change in this tab", () => {
  it("aborts a read in flight, which answers cancelled", async () => {
    let signal: AbortSignal | undefined;
    here.configureClient({
      fetchFn: (_input, init) =>
        new Promise((_resolve, reject) => {
          signal = init?.signal ?? undefined;
          signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    });
    const pending = here.clientRequest(notesSpec, decodeNotes);
    await until(() => signal !== undefined);
    expect(signal?.aborted).toBe(false);
    here.accountChanged();
    expect(signal?.aborted).toBe(true);
    await expect(pending).resolves.toEqual(CANCELLED);
  });

  it("refuses a read's answer that arrives after it", async () => {
    const server = held(() => json(["A's note"]));
    here.configureClient({ fetchFn: server.fetchFn });
    const pending = here.clientRequest(notesSpec, decodeNotes);
    await until(() => server.signals.length > 0);
    here.accountChanged();
    server.release();
    await expect(pending).resolves.toEqual(CANCELLED);
  });

  it("leaves a write in flight to finish, and refuses its answer", async () => {
    const server = held(() => json(["saved"]));
    here.configureClient({ fetchFn: server.fetchFn });
    const pending = here.clientRequest(saveSpec, decodeNotes);
    await until(() => server.signals.length > 0);
    here.accountChanged();
    expect(server.signals[0]?.aborted).toBe(false);
    server.release();
    await expect(pending).resolves.toEqual(CANCELLED);
  });

  it("answers a request begun after it", async () => {
    here.configureClient({ fetchFn: () => Promise.resolve(json(["B's note"])) });
    here.accountChanged();
    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      ok: true,
      data: ["B's note"],
    });
  });
});

describe("a session loss", () => {
  it("is an account change, then onAuthLost, once for answers begun together", async () => {
    const order: string[] = [];
    const server = held(authRequired);
    here.configureClient({
      fetchFn: server.fetchFn,
      authLostCodes: ["auth_required"],
      onAuthLost: (code) => order.push(`onAuthLost ${code}`),
    });
    here.onAccountChanged(() => order.push("onAccountChanged"));
    const both = Promise.all([
      here.clientRequest(notesSpec, decodeNotes),
      here.clientRequest(saveSpec, decodeNotes),
    ]);
    await until(() => server.signals.length === 2);
    server.release();
    const [first, second] = await both;
    expect(first).toMatchObject({ ok: false, failure: "http", code: "auth_required" });
    expect(second).toEqual(CANCELLED);
    expect(order).toEqual(["onAccountChanged", "onAuthLost auth_required"]);
  });

  it("calls neither for a code authLostCodes does not list", async () => {
    const order: string[] = [];
    here.configureClient({
      fetchFn: () => Promise.resolve(authRequired()),
      onAuthLost: (code) => order.push(`onAuthLost ${code}`),
    });
    here.onAccountChanged(() => order.push("onAccountChanged"));
    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      failure: "http",
      code: "auth_required",
    });
    expect(order).toEqual([]);
  });
});

describe("two accounts in two tabs", () => {
  const notesRow: GeneratedEndpoint<string[]> = {
    name: "notes.list",
    method: "GET",
    path: "/api/notes",
    decode: decodeNotes,
    codes: ["auth_required"],
    statuses: [200],
  };
  const signInRow: GeneratedEndpoint<unknown> = {
    name: "auth.signIn",
    method: "POST",
    path: "/api/session",
    decode: (v) => v,
    codes: ["account_mismatch"],
    statuses: [200],
  };
  const fakeServer = () =>
    createFakeServer({
      endpoints: { [notesRow.name]: notesRow, [signInRow.name]: signInRow },
      wireVersion: WIRE,
      account: HINT_A,
      setsCredential: [signInRow.name],
    });

  /** The fake's `fetch` for another realm, whose transport takes only that realm's `Response`. */
  const inRealm =
    (win: Window & typeof globalThis, f: typeof fetch): typeof fetch =>
    async (input, init) => {
      const r = await f(input, init);
      return new win.Response(await r.arrayBuffer(), {
        status: r.status,
        headers: [...r.headers],
      });
    };

  /** A tab's notes screen: it shows each list it reads and clears and reads again on a change. */
  function screenOn(f: typeof here) {
    const s = {
      notes: [] as readonly string[],
      applied: [] as (readonly string[])[],
      loading: Promise.resolve(),
      load: () => {
        s.loading = f.clientRequest(notesSpec, decodeNotes).then((r) => {
          if (r.ok) {
            s.notes = r.data;
            s.applied.push(r.data);
          }
        });
        return s.loading;
      },
    };
    f.onAccountChanged(() => {
      s.notes = [];
      void s.load();
    });
    return s;
  }

  it("shows only B's data in both tabs when A's delayed answer lands after B signs in", async () => {
    const fake = fakeServer();
    fake.answer(notesRow, ["A's note"]);
    tab = await openTab();
    const signals: (AbortSignal | undefined)[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    here.configureClient({
      fetchFn: async (input, init) => {
        const res = await fake.fetch(input, init);
        signals.push(init?.signal ?? undefined);
        if (signals.length === 1) {
          await gate;
        }
        return res;
      },
    });
    tab.fetch.configureClient({ fetchFn: inRealm(tab.win, fake.fetch) });
    const one = screenOn(here);
    const two = screenOn(tab.fetch);

    await two.load();
    expect(two.notes).toEqual(["A's note"]);
    const delayed = one.load();
    await until(() => signals.length === 1);

    fake.answer(signInRow, { user: "b" }, { accountHint: HINT_B });
    const signedIn = await tab.fetch.clientRequest(signInSpec, (v) => v, { expect: HINT_A });
    expect(signedIn.ok).toBe(true);
    fake.answer(notesRow, ["B's note"]);
    tab.fetch.accountChanged();
    await until(() => one.applied.length > 0);

    release();
    await delayed;
    await Promise.all([one.loading, two.loading]);
    expect(signals[0]?.aborted).toBe(true);
    expect(one.applied).toEqual([["B's note"]]);
    expect(one.notes).toEqual(["B's note"]);
    expect(two.notes).toEqual(["B's note"]);
  });

  it("takes a session loss in one tab to the other's listeners and reads", async () => {
    const fake = fakeServer();
    fake.refuse(notesRow, "auth_required", { status: 401 });
    tab = await openTab();
    const win = tab.win;
    here.configureClient({ fetchFn: fake.fetch, authLostCodes: ["auth_required"] });
    tab.fetch.configureClient({
      fetchFn: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new win.DOMException("aborted", "AbortError"));
          });
        }),
    });
    const mine: string[] = [];
    const theirs: string[] = [];
    here.onAccountChanged((g) => mine.push(g));
    tab.fetch.onAccountChanged((g) => theirs.push(g));
    const reading = tab.fetch.clientRequest(notesSpec, decodeNotes);

    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      failure: "http",
      code: "auth_required",
    });
    await expect(reading).resolves.toEqual(CANCELLED);
    expect(mine).toHaveLength(1);
    expect(theirs).toEqual(mine);
  });
});
