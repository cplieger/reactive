import {
  serveTransportCase,
  TRANSPORT_FIXTURE,
  type TransportCase,
} from "@cplieger/httpwire/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type ClientFailure,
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

/** The spec a generated client hands the transport: a bytes body as a Blob. */
function specOf(c: TransportCase): ConditionalSpec {
  const { body, replay, ...rest } = c.spec;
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
    ...(replay === undefined ? {} : { replay }),
    wire: TRANSPORT_FIXTURE.wireVersion,
  };
}

async function run(c: TransportCase) {
  const served = serveTransportCase(c);
  const ctrl = new AbortController();
  let once: ClientFailure<string> | undefined;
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
  const expectHint = c.opts?.account?.expect;
  const opts: ClientOpts = {
    signal: ctrl.signal,
    ...(c.opts?.timeoutMs === undefined ? {} : { timeoutMs: c.opts.timeoutMs }),
    // Its second sending is RESEND_CASES' affair; here each case is one.
    onAgain: (failure) => {
      once = failure;
      ctrl.abort();
    },
    ...(expectHint === undefined ? {} : { expect: expectHint }),
  };
  const ep = TRANSPORT_FIXTURE.endpoints[c.spec.operation];
  if (ep === undefined) {
    throw new Error(`no row ${c.spec.operation}`);
  }
  const last = await clientRequest(specOf(c), ep.decode, opts);
  const result = once ?? last;
  const { headers: _headers, ...got } = result as typeof result & { headers?: Headers };
  delete (got as { envelope?: unknown }).envelope;
  delete (got as { reason?: unknown }).reason;
  delete (got as { mayHaveRun?: unknown }).mayHaveRun;
  if (got.ok && "data" in got && got.data instanceof Blob) {
    return { got: { ...got, data: await got.data.text() }, calls, sent: served.sent };
  }
  return { got, calls, sent: served.sent };
}

/** `clientRequest` makes the key itself, so what a caller's key may be is no case of it. */
const cases = TRANSPORT_FIXTURE.cases.filter(
  (c) => !/^a (Keyed key|Keyed spec without a key|key on a spec without)/.test(c.name),
);

describe("TRANSPORT_FIXTURE", () => {
  it.each(cases)("$name", async (c) => {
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
        const want = x.request.headers[name];
        expect(req?.headers.get(name) ?? undefined, name).toEqual(
          name === "Idempotency-Key" && want !== undefined ? expect.stringMatching(/^".+"$/) : want,
        );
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
