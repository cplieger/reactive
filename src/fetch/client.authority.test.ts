import { afterEach, describe, expect, it, vi } from "vitest";

import {
  _resetClientForTest,
  clientRequest,
  configureClient,
  type EndpointSpec,
} from "./client.js";

const WIRE = "0123456789abcdef";
const OTHER = "fedcba9876543210";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

const read: EndpointSpec = {
  method: "GET",
  path: "/api/notes/n1",
  operation: "notes.read",
  route: "GET /api/notes/{id}",
  answers: { 200: { body: "json" } },
  codes: [],
  noEffect: [],
  preLookup: [],
};
const save: EndpointSpec = {
  ...read,
  method: "PUT",
  operation: "notes.save",
  route: "PUT /api/notes/{id}",
  body: { kind: "json", value: { text: "x" } },
};

/** A fetchFn answering a fresh JSON 200 carrying `wire` as its Wire-Version (none when undefined). */
function answering(wire?: string): typeof fetch {
  return () => {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (wire !== undefined) {
      headers.set("Wire-Version", wire);
    }
    return Promise.resolve(new Response('{"text":"x"}', { status: 200, headers }));
  };
}

const unexpected = (status: number) => ({ ok: false, failure: "unexpected", status });

describe("clientRequest and a redirect", () => {
  // vitest.config.ts's redirect fixture answers /__redirect/from/<id> with a 307 to to/<id>.
  async function redirected(method: "GET" | "POST") {
    const id = crypto.randomUUID();
    const hits = async () => (await fetch(`/__redirect/hits/${id}`)).json() as Promise<object>;
    configureClient({ wireVersion: WIRE });
    const r = await clientRequest(
      {
        ...read,
        method,
        path: `/__redirect/from/${id}`,
        route: `${method} /__redirect/from/{id}`,
        ...(method === "POST" && { body: { kind: "json", value: { text: "x" } } }),
      },
      () => undefined,
    );
    return { r, hits: await hits() };
  }

  it("is unexpected, status 0, on a read, and nothing reaches its target", async () => {
    const { r, hits } = await redirected("GET");
    expect(r).toMatchObject(unexpected(0));
    expect(hits).toMatchObject({ from: 1, to: 0 });
  });

  it("is unexpected, status 0, on a write, and nothing reaches its target", async () => {
    const { r, hits } = await redirected("POST");
    expect(r).toMatchObject(unexpected(0));
    expect(hits).toMatchObject({ from: 1, to: 0 });
  });

  it("is unexpected, status 0, for a 3xx a runtime hands back unfiltered", async () => {
    const res = new Response(null, {
      status: 302,
      headers: { Location: "/login", "Wire-Version": WIRE },
    });
    configureClient({ wireVersion: WIRE, fetchFn: () => Promise.resolve(res) });
    expect(await clientRequest(read, () => undefined)).toMatchObject(unexpected(0));
  });
});

describe("clientRequest and Wire-Version", () => {
  it.each([
    ["absent", undefined],
    ["malformed", "0123456789ABCDEF"],
    ["too short", "0123456789abcde"],
    ["doubled", `${WIRE}, ${WIRE}`],
  ])("answers unexpected with its status when the header is %s", async (_name, wire) => {
    const onWireChanged = vi.fn();
    configureClient({ wireVersion: WIRE, fetchFn: answering(wire), onWireChanged });
    expect(await clientRequest(read, () => undefined)).toMatchObject(unexpected(200));
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("reads an answer under the bundle's version, without calling onWireChanged", async () => {
    const onWireChanged = vi.fn();
    configureClient({ wireVersion: WIRE, fetchFn: answering(WIRE), onWireChanged });
    expect(await clientRequest(save, () => undefined)).not.toMatchObject({
      failure: "unexpected",
    });
    expect(onWireChanged).not.toHaveBeenCalled();
  });

  it("reads a read's answer under another version", async () => {
    configureClient({ wireVersion: WIRE, fetchFn: answering(OTHER), onWireChanged: () => {} });
    expect(await clientRequest(read, () => undefined)).not.toMatchObject({
      failure: "unexpected",
    });
  });

  it("answers unexpected to a write's answer under another version", async () => {
    configureClient({ wireVersion: WIRE, fetchFn: answering(OTHER) });
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
  });

  it("calls onWireChanged once per new version, on reads and writes", async () => {
    const third = "00000000ffffffff";
    let wire = OTHER;
    const onWireChanged = vi.fn();
    configureClient({ wireVersion: WIRE, fetchFn: (...a) => answering(wire)(...a), onWireChanged });
    await clientRequest(read, () => undefined);
    await clientRequest(save, () => undefined);
    wire = third;
    await clientRequest(save, () => undefined);
    wire = OTHER;
    await clientRequest(read, () => undefined);
    expect(onWireChanged.mock.calls).toEqual([[OTHER], [third]]);
  });

  it("reports a throwing onWireChanged with console.error and keeps the result", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error("boom");
    configureClient({
      wireVersion: WIRE,
      fetchFn: answering(OTHER),
      onWireChanged: () => {
        throw boom;
      },
    });
    expect(await clientRequest(save, () => undefined)).toMatchObject(unexpected(200));
    expect(error).toHaveBeenCalledWith(expect.any(String), boom);
  });
});
