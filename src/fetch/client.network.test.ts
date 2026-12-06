// The cases only a browser's network stack builds, over vitest.config.ts's redirect fixture.
import { afterEach, describe, expect, it } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";

const WIRE = "0123456789abcdef";

afterEach(() => {
  _resetClientForTest();
});

interface Hits {
  from: number;
  to: number;
}

const hitsOf = async (id: string) =>
  (await fetch(`/__redirect/hits/${id}`)).json() as Promise<Hits>;

/** A read of `/__redirect/<kind>/<id>` answering a JSON 200, as a write when `method` is POST. */
function spec(kind: string, id: string, method: "GET" | "POST" = "GET"): EndpointSpec {
  return {
    method,
    path: `/__redirect/${kind}/${id}`,
    operation: "notes.read",
    route: `${method} /__redirect/${kind}/{id}`,
    answers: { 200: { body: "json" } },
    codes: [],
    noEffect: [],
    preLookup: [],
    ...(method === "POST" && { body: { kind: "json", value: { text: "x" } } }),
  };
}

const identity = (v: unknown) => v;

describe("clientRequest over the network", () => {
  it.each([
    ["an absolute URL", (origin: string) => origin],
    ["a scheme-relative path", (origin: string) => origin.replace(/^https?:/, "")],
  ])("sends nothing to a path naming another origin as %s", async (_name, form) => {
    const { origin } = (await (await fetch("/__redirect/origin")).json()) as { origin: string };
    const id = crypto.randomUUID();
    configureClient({ wireVersion: WIRE });
    const r = await clientRequest(
      { ...spec("from", id, "POST"), path: `${form(origin)}/__redirect/from/${id}` },
      identity,
    );
    expect(r).toMatchObject({ ok: false, failure: "invalid" });
    expect(await hitsOf(id)).toEqual({ from: 0, to: 0 });
  });

  it.each(["GET", "POST"] as const)(
    "answers a sign-in proxy's 302 on a %s as unexpected, status 0, with no hit on its target",
    async (method) => {
      const id = crypto.randomUUID();
      configureClient({ wireVersion: WIRE });
      const r = await clientRequest(spec("found", id, method), identity);
      expect(r).toMatchObject({ ok: false, failure: "unexpected", status: 0 });
      expect(await hitsOf(id)).toMatchObject({ from: 1, to: 0 });
    },
  );

  it.each(["GET", "POST"] as const)(
    "answers a connection closed after a %s reached the server as network, sent",
    async (method) => {
      const id = crypto.randomUUID();
      configureClient({ wireVersion: WIRE });
      const r = await clientRequest(spec("drop", id, method), identity);
      expect(r).toEqual({ ok: false, failure: "network", status: 0, sent: true });
      expect((await hitsOf(id)).from).toBeGreaterThanOrEqual(1);
    },
  );

  describe.each(["cut-sized", "cut-chunked"])("a body cut mid-way (%s)", (kind) => {
    it("is truncated with its status on a JSON row, with no data", async () => {
      configureClient({ wireVersion: WIRE });
      const r = await clientRequest(spec(kind, crypto.randomUUID()), identity);
      expect(r).toMatchObject({ ok: false, failure: "truncated", status: 200 });
      expect(r).not.toHaveProperty("data");
    });

    it("is truncated on a download, with no file", async () => {
      configureClient({ wireVersion: WIRE });
      const r = await clientRequest(
        {
          ...spec(kind, crypto.randomUUID()),
          answers: { 200: { body: "bytes", types: ["application/json"] } },
        },
        identity,
      );
      expect(r).toMatchObject({ ok: false, failure: "truncated", status: 200 });
      expect(r).not.toHaveProperty("data");
    });
  });

  it("answers a sign-in page's HTML 200 on a JSON row as decode", async () => {
    configureClient({ wireVersion: WIRE });
    const r = await clientRequest(spec("page", crypto.randomUUID()), identity);
    expect(r).toMatchObject({ ok: false, failure: "decode", status: 200 });
  });

  it("answers a sign-in page's HTML 200 on a download row without text/html as decode", async () => {
    configureClient({ wireVersion: WIRE });
    const r = await clientRequest(
      {
        ...spec("page", crypto.randomUUID()),
        answers: { 200: { body: "bytes", types: ["application/pdf"] } },
      },
      identity,
    );
    expect(r).toMatchObject({ ok: false, failure: "decode", status: 200 });
  });
});
