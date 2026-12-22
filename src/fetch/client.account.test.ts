import { createFakeServer, type GeneratedEndpoint } from "@cplieger/httpwire/testing";
import { afterEach, describe, expect, it } from "vitest";

import * as here from "./index.js";
import { _resetClientForTest, type EndpointSpec } from "./client.js";
import { capped, holdAnnouncements, openTab, until, type Tab } from "./test-helpers/tab.js";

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
  codes: ["auth_required", "account_mismatch", "stale_version", "outcome_unknown"],
  noEffect: ["auth_required", "account_mismatch", "stale_version"],
  preLookup: ["auth_required", "account_mismatch"],
};

const keyedSaveSpec: EndpointSpec<200, "POST"> = { ...saveSpec, replay: { windowMs: 60_000 } };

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

/** An httpwire answer; `hint` is the `Account-Hint` it names, none when absent. */
const json = (body: unknown, status = 200, hint?: string): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Wire-Version": WIRE,
      ...(hint === undefined ? {} : { "Account-Hint": `"${hint}"` }),
    },
  });

const refusal = (code: string, status: number): Response =>
  json({ code, message: "m", remediation: "r", request_id: "req-1" }, status, "");

const authRequired = (): Response => refusal("auth_required", 401);

/** `f`, after a first answer that names A. */
function afterA(f: typeof fetch): typeof fetch {
  let first = true;
  return (input, init) => {
    if (first) {
      first = false;
      return Promise.resolve(json(["A's note"], 200, HINT_A));
    }
    return f(input, init);
  };
}

/** Read once through an {@link afterA} `fetch`, which signs this tab's generation in. */
async function signInAsA(): Promise<void> {
  await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({ ok: true });
}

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

/** A 200 whose body arrives when `end` is called. */
function streaming(hint: string): { readonly res: Response; end(body: string): void } {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  return {
    res: new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Wire-Version": WIRE,
        "Account-Hint": `"${hint}"`,
      },
    }),
    end: (text) => {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  };
}

/** A decoder recording every value it is handed. */
function recording(): { readonly seen: unknown[]; readonly decode: (v: unknown) => unknown } {
  const seen: unknown[] = [];
  return { seen, decode: (v) => (seen.push(v), v) };
}

/** `f`'s answers, for another realm, whose transport takes only that realm's `Response`. */
const inRealm =
  (win: Window & typeof globalThis, f: typeof fetch): typeof fetch =>
  async (input, init) => {
    const r = await f(input, init);
    return new win.Response(await r.arrayBuffer(), {
      status: r.status,
      headers: [...r.headers],
    });
  };

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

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

  it("refuses a read's no-effect refusal that arrives after it", async () => {
    const server = held(authRequired);
    here.configureClient({ fetchFn: server.fetchFn });
    const pending = here.clientRequest({ ...notesSpec, noEffect: ["auth_required"] }, decodeNotes);
    await until(() => server.signals.length > 0);
    here.accountChanged();
    server.release();
    await expect(pending).resolves.toEqual(CANCELLED);
  });

  it.each([
    ["http", "stale_version", 412, { noEffect: true, preLookup: false }],
    ["http", "outcome_unknown", 502, { noEffect: false, preLookup: false }],
    ["refused", "note_locked", 423, {}],
  ] as const)(
    "keeps only the status, code and flags of a write's %s refusal %s",
    async (failure, code, status, flags) => {
      const server = held(() =>
        json(
          {
            code,
            message: "A's note is locked",
            remediation: "Ask A",
            request_id: "req-a",
            retry_after_ms: 5,
            upstream: { service: "notes", status: 503 },
            detail: { owner: "A" },
          },
          status,
          HINT_A,
        ),
      );
      here.configureClient({ fetchFn: server.fetchFn });
      const pending = here.clientRequest(saveSpec, decodeNotes);
      await until(() => server.signals.length > 0);
      here.accountChanged();
      server.release();
      const res = await pending;
      expect(res).toEqual({
        ok: false,
        failure,
        status,
        code,
        ...flags,
        envelope: { code, message: "", remediation: "", request_id: "" },
        headers: expect.any(Headers) as Headers,
      });
      expect("headers" in res && [...res.headers]).toEqual([]);
    },
  );

  it.each([
    ["an http", "idempotency_credential_changed", 409, true],
    ["a refused", "idempotency_credential_changed", 409, false],
  ])("ends the key on %s %s answered after it to a resend", async (_arm, code, status, listed) => {
    let sent = 0;
    const resend = held(() => refusal(code, status));
    here.configureClient({
      fetchFn: (input, init) =>
        ++sent === 1 ? Promise.reject(new TypeError("lost")) : resend.fetchFn(input, init),
    });
    const spec = listed
      ? { ...keyedSaveSpec, codes: [...keyedSaveSpec.codes, code], noEffect: [code] }
      : keyedSaveSpec;
    const intent = here.keyedAction(60_000);
    const send = () =>
      intent.send((key) => here.clientRequest(spec, decodeNotes, { key, expect: HINT_A }));
    await send();
    expect(intent.canSend()).toBe(true);
    const pending = send();
    await until(() => resend.signals.length > 0);
    here.accountChanged();
    resend.release();
    await expect(pending).resolves.toMatchObject({ code, envelope: { message: "" } });
    expect(intent.outcome).toBe("mayHaveRun");
    expect(intent.canSend()).toBe(false);
  });

  it("ends the key on a resend's account_mismatch answered after it", async () => {
    let sent = 0;
    const resend = held(() => refusal("account_mismatch", 409));
    here.configureClient({
      fetchFn: (input, init) =>
        ++sent === 1 ? Promise.reject(new TypeError("lost")) : resend.fetchFn(input, init),
    });
    const intent = here.keyedAction(60_000);
    const send = () =>
      intent.send((key) => here.clientRequest(keyedSaveSpec, decodeNotes, { key, expect: HINT_A }));
    await send();
    const pending = send();
    await until(() => resend.signals.length > 0);
    here.accountChanged();
    resend.release();
    await expect(pending).resolves.toMatchObject({ failure: "http", code: "account_mismatch" });
    expect(intent.outcome).toBe("mayHaveRun");
    expect(intent.canSend()).toBe(false);
  });

  it.each([
    ["read", notesSpec],
    ["write", saveSpec],
  ])("never hands the decoder a %s body that arrives after it", async (_kind, spec) => {
    const body = streaming(HINT_A);
    const { seen, decode } = recording();
    here.configureClient({ fetchFn: () => Promise.resolve(body.res) });
    const pending = here.clientRequest(spec, decode);
    await tick();
    here.accountChanged();
    body.end('["A\'s note"]');
    await expect(pending).resolves.toEqual(CANCELLED);
    expect(seen).toEqual([]);
  });

  it("announces no wire version an answer begun before it carries", async () => {
    const other = "fedcba9876543210";
    const answer = () =>
      new Response("[]", {
        status: 200,
        headers: { "Content-Type": "application/json", "Wire-Version": other },
      });
    const server = held(answer);
    let first = true;
    const changed: string[] = [];
    here.configureClient({
      fetchFn: (input, init) =>
        first ? ((first = false), server.fetchFn(input, init)) : Promise.resolve(answer()),
      onWireChanged: (_spec, got) => changed.push(got),
    });
    const pending = here.clientRequest(notesSpec, decodeNotes);
    await until(() => server.signals.length > 0);
    here.accountChanged();
    server.release();
    await expect(pending).resolves.toEqual(CANCELLED);
    expect(changed).toEqual([]);
    await here.clientRequest(notesSpec, decodeNotes);
    expect(changed).toEqual([other]);
  });

  it("aborts the read a listener started inside an abort it caused, at the next change", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const first = held(() => json(["A's note"]));
    const nested = held(() => json(["A's note"]));
    let reads = 0;
    let announced = false;
    here.configureClient({
      fetchFn: (input, init) => {
        reads++;
        if (reads === 1) {
          init?.signal?.addEventListener("abort", () => {
            if (!announced) {
              announced = true;
              here.accountChanged();
            }
          });
          return first.fetchFn(input, init);
        }
        return nested.fetchFn(input, init);
      },
    });
    let late: Promise<unknown> | undefined;
    here.onAccountChanged(
      capped(() => {
        late ??= here.clientRequest(notesSpec, decodeNotes);
      }),
    );
    kept.push(here.clientRequest(notesSpec, decodeNotes));
    await until(() => first.signals.length > 0);
    here.accountChanged();
    await until(() => nested.signals.length > 0);
    here.accountChanged();
    expect(nested.signals[0]?.aborted).toBe(true);
    nested.release();
    first.release();
    await expect(late).resolves.toEqual(CANCELLED);
    await Promise.all(kept);
  });

  it("keeps a keyed write's account_mismatch, which ran nothing and ends the key", async () => {
    const server = held(() => refusal("account_mismatch", 409));
    here.configureClient({ fetchFn: server.fetchFn });
    const intent = here.keyedAction(60_000);
    const pending = intent.send((key) =>
      here.clientRequest(keyedSaveSpec, decodeNotes, { key, expect: HINT_A }),
    );
    await until(() => server.signals.length > 0);
    here.accountChanged();
    server.release();
    await expect(pending).resolves.toMatchObject({
      ok: false,
      failure: "http",
      code: "account_mismatch",
      noEffect: true,
    });
    expect(intent.outcome).toBe("notRun");
    expect(intent.canSend()).toBe(false);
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
    const reads = held(authRequired);
    const writes = held(authRequired);
    here.configureClient({
      fetchFn: afterA((input, init) =>
        (init?.method === "POST" ? writes : reads).fetchFn(input, init),
      ),
      authLostCodes: ["auth_required"],
      onAuthLost: (code) => order.push(`onAuthLost ${code}`),
    });
    await signInAsA();
    here.onAccountChanged(() => order.push("onAccountChanged"));
    const read = here.clientRequest(notesSpec, decodeNotes);
    const write = here.clientRequest(saveSpec, decodeNotes);
    await until(() => reads.signals.length === 1 && writes.signals.length === 1);
    reads.release();
    const first = await read;
    writes.release();
    const second = await write;
    expect(first).toMatchObject({ ok: false, failure: "http", code: "auth_required" });
    expect(second).toMatchObject({
      ok: false,
      failure: "http",
      code: "auth_required",
      noEffect: true,
    });
    expect(order).toEqual(["onAccountChanged", "onAuthLost auth_required"]);
  });

  it("settles a keyed write the loss refused as notRun", async () => {
    const server = held(authRequired);
    here.configureClient({
      fetchFn: afterA((input, init) =>
        init?.method === "POST" ? server.fetchFn(input, init) : Promise.resolve(authRequired()),
      ),
      authLostCodes: ["auth_required"],
    });
    await signInAsA();
    const intent = here.keyedAction(60_000);
    const save = intent.send((key) => here.clientRequest(keyedSaveSpec, decodeNotes, { key }));
    await until(() => server.signals.length > 0);
    await here.clientRequest(notesSpec, decodeNotes);
    server.release();
    await expect(save).resolves.toMatchObject({ failure: "http", code: "auth_required" });
    expect(intent.outcome).toBe("notRun");
  });

  it("changes the account once when a reloading listener is refused again", async () => {
    let sent = 0;
    const lost: string[] = [];
    here.configureClient({
      fetchFn: afterA(() => {
        sent++;
        return Promise.resolve(authRequired());
      }),
      authLostCodes: ["auth_required"],
      onAuthLost: (code) => lost.push(code),
    });
    await signInAsA();
    const heard: string[] = [];
    let reloaded = Promise.resolve();
    here.onAccountChanged(
      capped((g) => {
        heard.push(g);
        reloaded = here.clientRequest(notesSpec, decodeNotes).then(() => undefined);
      }),
    );
    await here.clientRequest(notesSpec, decodeNotes);
    await reloaded;
    expect(heard).toHaveLength(1);
    expect(sent).toBe(2);
    expect(lost).toEqual(["auth_required", "auth_required"]);
  });

  it("calls only onAuthLost for a refusal before any answer named an account", async () => {
    const order: string[] = [];
    here.configureClient({
      fetchFn: () => Promise.resolve(authRequired()),
      authLostCodes: ["auth_required"],
      onAuthLost: (code) => order.push(`onAuthLost ${code}`),
    });
    here.onAccountChanged(() => order.push("onAccountChanged"));
    await here.clientRequest(notesSpec, decodeNotes);
    expect(order).toEqual(["onAuthLost auth_required"]);
  });

  it("aborts a signed-in body still arriving when a 401 ends the session", async () => {
    const body = streaming(HINT_A);
    const { seen, decode } = recording();
    const heard: string[] = [];
    let reads = 0;
    here.configureClient({
      fetchFn: () => Promise.resolve(++reads === 1 ? body.res : authRequired()),
      authLostCodes: ["auth_required"],
    });
    here.onAccountChanged((g) => heard.push(g));
    const pending = here.clientRequest(notesSpec, decode);
    await tick();
    await here.clientRequest(notesSpec, decodeNotes);
    expect(heard).toHaveLength(1);
    body.end('["A\'s note"]');
    await expect(pending).resolves.toEqual(CANCELLED);
    expect(seen).toEqual([]);
  });

  it.each([
    ["in", HINT_B, 2],
    ["out", "", 1],
  ])("counts the account a sign-%s answer names for the next 401", async (_way, hint, changes) => {
    const heard: string[] = [];
    here.configureClient({
      fetchFn: (_input, init) =>
        Promise.resolve(init?.method === "POST" ? json({}, 200, hint) : authRequired()),
      authLostCodes: ["auth_required"],
    });
    here.onAccountChanged((g) => heard.push(g));
    await expect(here.clientRequest(signInSpec, (v) => v, { expect: "" })).resolves.toMatchObject({
      ok: true,
    });
    here.accountChanged();
    await here.clientRequest(notesSpec, decodeNotes);
    await here.clientRequest(notesSpec, decodeNotes);
    expect(heard).toHaveLength(changes);
  });

  it("changes the account once when a key a read admitted is refused", async () => {
    const heard: string[] = [];
    const lost: string[] = [];
    let reads = 0;
    here.configureClient({
      fetchFn: () =>
        Promise.resolve(++reads === 1 ? json(["key's note"], 200, "") : authRequired()),
      authLostCodes: ["auth_required"],
      onAuthLost: (code) => lost.push(code),
    });
    here.onAccountChanged((g) => heard.push(g));
    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({ ok: true });
    await here.clientRequest(notesSpec, decodeNotes);
    await here.clientRequest(notesSpec, decodeNotes);
    expect(heard).toHaveLength(1);
    expect(lost).toEqual(["auth_required", "auth_required"]);
  });

  it("changes the account on a new tab's first 401 once another tab saw the session", async () => {
    tab = await openTab();
    tab.fetch.configureClient({
      fetchFn: inRealm(tab.win, () => Promise.resolve(json(["A's note"], 200, HINT_A))),
    });
    await expect(tab.fetch.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      ok: true,
    });
    const theirs: string[] = [];
    tab.fetch.onAccountChanged((g) => theirs.push(g));
    here.configureClient({
      fetchFn: () => Promise.resolve(authRequired()),
      authLostCodes: ["auth_required"],
    });
    const mine: string[] = [];
    here.onAccountChanged((g) => mine.push(g));
    await here.clientRequest(notesSpec, decodeNotes);
    expect(mine).toHaveLength(1);
    await until(() => theirs.length > 0);
    expect(theirs).toEqual(mine);
  });

  it("lets a sign-in answer while a signed-out read is refused", async () => {
    const server = held(() => json({ user: "b" }, 200, HINT_B));
    const heard: string[] = [];
    here.configureClient({
      fetchFn: (input, init) =>
        init?.method === "POST" ? server.fetchFn(input, init) : Promise.resolve(authRequired()),
      authLostCodes: ["auth_required"],
    });
    here.onAccountChanged((g) => heard.push(g));
    const signIn = here.clientRequest(signInSpec, (v) => v, { expect: "" });
    await until(() => server.signals.length > 0);
    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      code: "auth_required",
    });
    server.release();
    await expect(signIn).resolves.toMatchObject({ ok: true, data: { user: "b" } });
    expect(heard).toEqual([]);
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
    f.onAccountChanged(
      capped(() => {
        s.notes = [];
        // load() returns s.loading, which the tests await.
        s.loading = s.load();
      }),
    );
    return s;
  }

  it("shows only B's data in both tabs when A's delayed answer lands after B signs in", async () => {
    const fake = fakeServer();
    // Each answer is the notes of the account the fake has signed in when the request arrives.
    const served: typeof fetch = (input, init) => {
      fake.answer(notesRow, [fake.account === HINT_B ? "B's note" : "A's note"]);
      return fake.fetch(input, init);
    };
    tab = await openTab();
    const signals: (AbortSignal | undefined)[] = [];
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    here.configureClient({
      fetchFn: async (input, init) => {
        const res = await served(input, init);
        signals.push(init?.signal ?? undefined);
        if (signals.length === 1) {
          await gate;
        }
        return res;
      },
    });
    tab.fetch.configureClient({ fetchFn: inRealm(tab.win, served) });
    const one = screenOn(here);
    const two = screenOn(tab.fetch);

    await two.load();
    expect(two.notes).toEqual(["A's note"]);
    const delayed = one.load();
    await until(() => signals.length === 1);

    fake.answer(signInRow, { user: "b" }, { accountHint: HINT_B });
    const signedIn = await tab.fetch.clientRequest(signInSpec, (v) => v, { expect: HINT_A });
    expect(signedIn.ok).toBe(true);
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
    fake.answer(notesRow, ["A's note"]);
    tab = await openTab();
    const win = tab.win;
    here.configureClient({ fetchFn: fake.fetch, authLostCodes: ["auth_required"] });
    await expect(here.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({ ok: true });
    fake.account = "";
    fake.refuse(notesRow, "auth_required", { status: 401 });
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

  it("changes the account once when both tabs' reloads are refused after a loss", async () => {
    const fake = fakeServer();
    fake.answer(notesRow, ["A's note"]);
    tab = await openTab();
    let sent = 0;
    const counted =
      (f: typeof fetch): typeof fetch =>
      (input, init) => {
        sent++;
        return f(input, init);
      };
    here.configureClient({ fetchFn: counted(fake.fetch), authLostCodes: ["auth_required"] });
    tab.fetch.configureClient({
      fetchFn: counted(inRealm(tab.win, fake.fetch)),
      authLostCodes: ["auth_required"],
    });
    const one = screenOn(here);
    const two = screenOn(tab.fetch);
    const mine: string[] = [];
    const theirs: string[] = [];
    here.onAccountChanged((g) => mine.push(g));
    tab.fetch.onAccountChanged((g) => theirs.push(g));
    await Promise.all([one.load(), two.load()]);
    expect(two.notes).toEqual(["A's note"]);

    fake.account = "";
    fake.refuse(notesRow, "auth_required", { status: 401 });
    await one.load();
    await until(() => theirs.length > 0);
    await Promise.all([one.loading, two.loading]);
    // Long enough for hundreds of rounds of the loop a signed-out generation could start.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mine).toHaveLength(1);
    expect(theirs).toEqual(mine);
    expect(sent).toBe(5);
    expect(two.notes).toEqual([]);
  });

  it("refuses A's answer in a tab that gets it before the announcement", async () => {
    let held_: { deliver(): void } | undefined;
    tab = await openTab((win) => {
      held_ = holdAnnouncements(win);
    });
    const server = held(() => json(["A's note"], 200, HINT_A));
    let reads = 0;
    tab.fetch.configureClient({
      fetchFn: inRealm(tab.win, (input, init) =>
        ++reads === 1
          ? server.fetchFn(input, init)
          : Promise.resolve(json(["B's note"], 200, HINT_B)),
      ),
    });
    const two = screenOn(tab.fetch);
    const loading = two.load();
    await until(() => server.signals.length > 0);
    here.accountChanged();
    server.release();
    await loading;
    await two.loading;
    held_?.deliver();
    await tick();
    expect(two.applied).toEqual([["B's note"]]);
    expect(two.notes).toEqual(["B's note"]);
  });

  it("clears a tab without BroadcastChannel on the storage event, and refuses its late answer", async () => {
    tab = await openTab((win) => {
      (win as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
    });
    const poll = held(() => json(["A's late note"], 200, HINT_A));
    let reads = 0;
    tab.fetch.configureClient({
      fetchFn: inRealm(tab.win, (input, init) => {
        reads++;
        if (reads === 2) {
          return poll.fetchFn(input, init);
        }
        return Promise.resolve(json([reads === 1 ? "A's note" : "B's note"], 200, HINT_A));
      }),
    });
    const two = screenOn(tab.fetch);
    await two.load();
    const polling = two.load();
    await until(() => poll.signals.length > 0);
    here.accountChanged();
    await until(() => two.applied.length === 2);
    poll.release();
    await polling;
    expect(two.applied).toEqual([["A's note"], ["B's note"]]);
    expect(two.notes).toEqual(["B's note"]);
  });

  it("does not count a 401 begun before another tab's sign-in as a new loss", async () => {
    let held_: { deliver(): void } | undefined;
    tab = await openTab((win) => {
      held_ = holdAnnouncements(win);
    });
    const poll = held(authRequired);
    let reads = 0;
    tab.fetch.configureClient({
      fetchFn: inRealm(tab.win, (input, init) =>
        ++reads === 1
          ? Promise.resolve(json(["A's note"], 200, HINT_A))
          : poll.fetchFn(input, init),
      ),
      authLostCodes: ["auth_required"],
    });
    await expect(tab.fetch.clientRequest(notesSpec, decodeNotes)).resolves.toMatchObject({
      ok: true,
    });
    const polling = tab.fetch.clientRequest(notesSpec, decodeNotes);
    await until(() => poll.signals.length > 0);
    here.configureClient({
      fetchFn: () => Promise.resolve(json({ user: "b" }, 200, HINT_B)),
      authLostCodes: ["auth_required"],
    });
    const mine: string[] = [];
    const theirs: string[] = [];
    here.onAccountChanged((g) => mine.push(g));
    tab.fetch.onAccountChanged((g) => theirs.push(g));
    await expect(here.clientRequest(signInSpec, (v) => v, { expect: "" })).resolves.toMatchObject({
      ok: true,
    });
    const g = here.accountChanged();
    poll.release();
    await expect(polling).resolves.toEqual(CANCELLED);
    held_?.deliver();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mine).toEqual([g]);
    expect(theirs).toEqual([g]);
  });
});
