import {
  serveTransportCase,
  TRANSPORT_FIXTURE,
  type TransportCase,
  type TransportSession,
} from "@cplieger/httpwire/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ClientOpts,
  type ConditionalSpec,
} from "./client.js";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

const SENT_HEADERS = [
  "Content-Type",
  "Wire-Version",
  "If-Match",
  "If-None-Match",
  "Idempotency-Key",
  "Account-Expect",
  "Authorization",
];

const GENERATIONS = "the client keeps no account generation or adoption";
const REWRITTEN = "the one account rule sends no Account-Expect the page did not pass";

/** Cases the fixture tag deletes or rewrites to the one account rule, by name, with the reason. */
const NOT_RUN: Readonly<Record<string, string>> = {
  "setsAccount in a none realm is invalid": "the client has no none realm",
  "a first read after a sibling adopted the same account is delivered": GENERATIONS,
  "a first read after a sibling adopted another account is superseded": GENERATIONS,
  "a session write without expect is invalid": REWRITTEN,
  "a session write expecting an unknown account is invalid": GENERATIONS,
  "a sign-in sent before another move is superseded": GENERATIONS,
  "a send suspended across a restore is superseded, not sent": GENERATIONS,
  "a signed-out write after a restore, before the re-read, is not sent": GENERATIONS,
  "a signed-out write after the re-read meeting B's account_mismatch is superseded": REWRITTEN,
  "a write under A meeting B's account_mismatch after a read moved to B has no otherAccount":
    GENERATIONS,
  "a frozen first read restored after a sign-in never adopts its answer": GENERATIONS,
  "a hintless refusal to a first read after a sibling adopted B is http": GENERATIONS,
  "a write carrying A after another tab signed in as B is otherAccount": REWRITTEN,
  "a write queued under A sent after the move is not sent": GENERATIONS,
  "a late answer from before the move is superseded": GENERATIONS,
  "a read after a lost sign-in meets account_mismatch and is superseded": REWRITTEN,
  "a read after its own session was revoked moves to signed out": REWRITTEN,
  "a throwing onAccountChanged is reported and the account still moves": GENERATIONS,
  "a write's wire_mismatch under another version is unexpected":
    "the fixture tag answers it http, as refused before anything ran",
};

const isNoneRealm = (c: TransportCase) => c.opts?.account?.mode === "none";

/** The spec a generated client hands the transport: a bytes body as a Blob, no `declared`. */
function specOf(c: TransportCase): ConditionalSpec {
  const { declared: _declared, body, replay, ...rest } = c.spec;
  return {
    ...(rest as Omit<ConditionalSpec, "body" | "replay">),
    ...(body === undefined
      ? {}
      : {
          body:
            body.kind === "json"
              ? body
              : {
                  kind: "bytes",
                  value: new Blob([body.value], { type: body.type }),
                  type: body.type,
                },
        }),
    ...(replay === undefined ? {} : { replay: { windowMs: replay.windowMs } }),
  };
}

/** The page's expectation: the call's, else the account a session realm last received. */
function expectOf(c: TransportCase): string | undefined {
  const a = c.opts?.account;
  if (a?.mode !== "session") {
    return undefined;
  }
  const s: TransportSession = a;
  const hint = s.expect?.account ?? s.account;
  return hint === "unknown" ? undefined : hint;
}

async function run(c: TransportCase) {
  // Every request goes same-origin, which the fixture serves as a session realm's.
  const served = serveTransportCase({
    ...c,
    opts: { ...c.opts, account: { mode: "session" } },
  });
  const ctrl = new AbortController();
  const calls = { onWireChanged: 0, onAuthLost: 0, reported: 0 };
  const hook = (name: "onWireChanged" | "onAuthLost") => () => {
    calls[name]++;
    if (c.opts?.throwingHooks === true) {
      throw new Error(`${name} threw`);
    }
  };
  vi.spyOn(console, "error").mockImplementation(() => {
    calls.reported++;
  });
  configureClient({
    wireVersion: TRANSPORT_FIXTURE.wireVersion,
    onWireChanged: hook("onWireChanged"),
    onAuthLost: hook("onAuthLost"),
    authLostCodes: c.opts?.authLostCodes ?? [],
    fetchFn: async (input, init) => {
      const res = await served.fetch(input, init);
      if (c.opts?.abort === "duringBody") {
        ctrl.abort();
      }
      return res;
    },
  });
  if (c.opts?.abort === "beforeSend") {
    ctrl.abort();
  }
  const expectHint = expectOf(c);
  const opts: ClientOpts = {
    signal: ctrl.signal,
    ...(c.opts?.timeoutMs === undefined ? {} : { timeoutMs: c.opts.timeoutMs }),
    ...(c.opts?.key === undefined ? {} : { key: c.opts.key }),
    ...(expectHint === undefined ? {} : { expect: expectHint }),
  };
  const ep = TRANSPORT_FIXTURE.endpoints[c.spec.operation];
  if (ep === undefined) {
    throw new Error(`no row ${c.spec.operation}`);
  }
  const result = await clientRequest(specOf(c), ep.decode, opts);
  const { headers: _headers, ...got } = result as typeof result & { headers?: Headers };
  delete (got as { envelope?: unknown }).envelope;
  if (got.ok && "data" in got && got.data instanceof Blob) {
    return { got: { ...got, data: await got.data.text() }, calls, sent: served.sent };
  }
  return { got, calls, sent: served.sent };
}

describe("TRANSPORT_FIXTURE", () => {
  it("names every case it does not run", () => {
    const names = new Set(TRANSPORT_FIXTURE.cases.map((c) => c.name));
    expect(Object.keys(NOT_RUN).filter((n) => !names.has(n))).toEqual([]);
  });

  it.each(
    TRANSPORT_FIXTURE.cases.filter((c) => !isNoneRealm(c) && !Object.hasOwn(NOT_RUN, c.name)),
  )("$name", async (c) => {
    const { got, calls, sent } = await run(c);
    expect(got).toEqual(c.want);
    expect(calls).toEqual({
      onWireChanged: c.calls?.onWireChanged ?? 0,
      onAuthLost: c.calls?.onAuthLost ?? 0,
      reported: c.calls?.reported ?? 0,
    });
    expect(sent).toHaveLength(c.exchanges.length);
    for (const [i, x] of c.exchanges.entries()) {
      const req = sent[i];
      for (const name of SENT_HEADERS) {
        expect(req?.headers.get(name) ?? undefined, name).toBe(x.request.headers[name]);
      }
      const body = (await req?.text()) ?? "";
      const want = c.spec.body;
      expect(body === "" ? undefined : body).toBe(
        want === undefined
          ? undefined
          : want.kind === "json"
            ? JSON.stringify(want.value)
            : want.value,
      );
    }
  });
});
