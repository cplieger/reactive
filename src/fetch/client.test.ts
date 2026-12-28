import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  clientRequest,
  configureClient,
  type ClientConfig,
  type ClientResult,
  type ConditionalSpec,
  type EndpointSpec,
  type NotModified,
} from "./index.js";
import { _resetClientForTest } from "./client.js";

const WIRE = "3.4";

afterEach(() => {
  _resetClientForTest();
  vi.restoreAllMocks();
});

// The descriptors a generated client hands the transport, written by hand from the contract.
interface Job {
  readonly id: string;
}
type JobsStartError = "bad_body" | "idempotency_in_flight";
const jobsStart: EndpointSpec = {
  method: "POST",
  wire: WIRE,
  path: "/api/jobs",
  operation: "jobs.start",
  route: "POST /api/jobs",
  body: { kind: "json", value: { name: "n" } },
  answers: { 201: { body: "json" }, 200: { body: "json" } },
  codes: ["bad_body", "idempotency_in_flight"],
  noEffect: ["bad_body", "idempotency_in_flight"],
  preLookup: ["idempotency_in_flight"],
  replay: { windowMs: 86_400_000 },
};
const coverGet: ConditionalSpec = {
  method: "GET",
  wire: WIRE,
  path: "/api/covers/1",
  operation: "covers.get",
  route: "GET /api/covers/{id}",
  answers: { 200: { body: "bytes", types: ["image/png", "image/jpeg"] } },
  ifNoneMatch: '"v1"',
  codes: ["not_found"],
  noEffect: [],
  preLookup: [],
};
const fileUpload: EndpointSpec = {
  method: "PUT",
  wire: WIRE,
  path: "/api/files/a.txt",
  operation: "files.put",
  route: "PUT /api/files/{name}",
  body: { kind: "bytes", value: new Blob(["x"]), type: "text/plain" },
  answers: { 204: { body: "none" } },
  codes: [],
  noEffect: [],
  preLookup: [],
};
const decodeJob = (v: unknown): Job => v as Job;
const decodeBlob = (v: unknown): Blob => v as Blob;

describe("configureClient", () => {
  it("takes one configuration per realm", () => {
    configureClient({});
    expect(() => configureClient({})).toThrow(Error);
  });

  it("refuses a hook that is not a function and codes that are not strings", () => {
    for (const bad of [
      { onWireChanged: "x" },
      { onAuthLost: 1 },
      { fetchFn: {} },
      { authLostCodes: "session_expired" },
      { authLostCodes: ["session_expired", 1] },
    ]) {
      expect(() => configureClient(bad as never)).toThrow(TypeError);
    }
    configureClient({ authLostCodes: ["session_expired"], onAuthLost: () => undefined });
  });

  it("is not needed to send: without it the global fetch sends and no hook is called", async () => {
    const sent = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 204, headers: { "Wire-Version": WIRE } }));
    const r = await clientRequest(fileUpload, () => undefined);
    expect(r).toMatchObject({ ok: true, status: 204 });
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("reads only the config's own properties, each once", async () => {
    const seen = vi.fn();
    configureClient(Object.create({ onAuthLost: seen }) as ClientConfig);
    _resetClientForTest();
    let reads = 0;
    configureClient({
      get authLostCodes() {
        reads++;
        return ["session_expired"];
      },
    });
    expect(reads).toBe(1);
    expect(seen).not.toHaveBeenCalled();
  });

  it("can be configured again after the test reset", () => {
    configureClient({});
    _resetClientForTest();
    expect(() => configureClient({})).not.toThrow();
  });
});

describe("clientRequest and an undefined spec", () => {
  it("answers invalid, sending nothing", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    configureClient({ fetchFn });
    expect(await clientRequest(undefined, () => undefined)).toEqual({
      ok: false,
      failure: "invalid",
      status: 0,
      mayHaveRun: false,
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("clientRequest and a row header the transport sets", () => {
  it.each(["Wire-Passive", "idempotency-key", "ACCOUNT-EXPECT"])(
    "answers invalid for %s, sending nothing",
    async (name) => {
      const fetchFn = vi.fn<typeof fetch>();
      configureClient({ fetchFn });
      const spec: EndpointSpec = { ...fileUpload, headers: { [name]: "x" } };
      expect(await clientRequest(spec, () => undefined)).toEqual({
        ok: false,
        failure: "invalid",
        status: 0,
        mayHaveRun: false,
      });
      expect(fetchFn).not.toHaveBeenCalled();
    },
  );
});

describe("clientRequest's types", () => {
  it("carries a spec's status and method literals, and takes what a generated builder returns", () => {
    const literal: EndpointSpec<200, "GET"> = { ...coverGet, ifNoneMatch: undefined };
    expectTypeOf(literal.method).toEqualTypeOf<"GET">();
    const conditional: ConditionalSpec<200> = coverGet;
    const built = (etag?: string): ConditionalSpec<200> | EndpointSpec<200, "GET"> | undefined =>
      etag === undefined ? literal : { ...conditional, ifNoneMatch: etag };
    expectTypeOf(
      clientRequest<Blob, "not_found", 200>(built("e"), decodeBlob),
    ).resolves.toEqualTypeOf<ClientResult<Blob, "not_found", 200> | NotModified>();
    // A stored spec whose type lost ifNoneMatch still answers NotModified.
    const stored: EndpointSpec<200> | ConditionalSpec<200> = conditional;
    expectTypeOf(clientRequest<Blob, never, 200>(stored, decodeBlob)).resolves.toEqualTypeOf<
      ClientResult<Blob, never, 200> | NotModified
    >();
    expectTypeOf(clientRequest(undefined, decodeBlob)).resolves.toEqualTypeOf<
      ClientResult<Blob, string>
    >();
  });

  it("answers NotModified only for a conditional spec", () => {
    expectTypeOf(
      clientRequest<Job, JobsStartError, 200 | 201>(jobsStart, decodeJob),
    ).resolves.toEqualTypeOf<ClientResult<Job, JobsStartError, 200 | 201>>();
    expectTypeOf(
      clientRequest<Blob, "not_found", 200>(coverGet, decodeBlob),
    ).resolves.toEqualTypeOf<ClientResult<Blob, "not_found", 200> | NotModified>();
    expectTypeOf(
      clientRequest<undefined, never, 204>(fileUpload, () => undefined),
    ).resolves.toEqualTypeOf<ClientResult<undefined, never, 204>>();
    const unconditional: EndpointSpec = { ...coverGet, ifNoneMatch: undefined };
    expectTypeOf(clientRequest(unconditional, decodeBlob)).resolves.toEqualTypeOf<
      ClientResult<Blob, string>
    >();
  });

  it("keeps a validator off an unconditional spec", () => {
    // @ts-expect-error only a ConditionalSpec carries ifNoneMatch
    const spec: EndpointSpec = coverGet;
    expect(spec.ifNoneMatch).toBe('"v1"');
  });

  it("narrows each arm to its own members", () => {
    expectTypeOf<Extract<ClientResult<Job, JobsStartError, 201>, { ok: true }>>().toEqualTypeOf<{
      readonly ok: true;
      readonly status: 201;
      readonly data: Job;
      readonly headers: Headers;
    }>();
    type Http = Extract<ClientResult<Job, JobsStartError>, { failure: "http" }>;
    expectTypeOf<Http["code"]>().toEqualTypeOf<JobsStartError>();
    expectTypeOf<Http["noEffect"]>().toEqualTypeOf<boolean>();
    type Refused = Extract<ClientResult<Job, JobsStartError>, { failure: "refused" }>;
    expectTypeOf<Refused["code"]>().toEqualTypeOf<string>();
    type Lost = Extract<ClientResult<Job, JobsStartError>, { sent: boolean }>;
    expectTypeOf<Lost["sent"]>().toEqualTypeOf<boolean>();
    expectTypeOf<Lost["status"]>().toEqualTypeOf<0>();
  });

  it("refuses a conditional spec on another method", () => {
    // @ts-expect-error a conditional spec is a GET
    const post: ConditionalSpec = { ...coverGet, method: "POST" };
    expect(post.method).toBe("POST");
  });
});
