import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import {
  clientRequest,
  configureClient,
  type ClientResult,
  type ConditionalSpec,
  type EndpointSpec,
  type NotModified,
} from "./index.js";
import { _resetClientForTest } from "./client.js";

const WIRE = "0123456789abcdef";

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
    configureClient({ wireVersion: WIRE });
    expect(() => configureClient({ wireVersion: WIRE })).toThrow(Error);
  });

  it("refuses a wire version that is not 16 lowercase hex digits", () => {
    for (const wireVersion of ["0123456789ABCDEF", "0123456789abcde", "0123456789abcdef0", ""]) {
      expect(() => configureClient({ wireVersion })).toThrow(TypeError);
    }
    expect(() => configureClient({} as { wireVersion: string })).toThrow(TypeError);
    configureClient({ wireVersion: WIRE });
  });

  it("refuses a hook that is not a function and codes that are not strings", () => {
    for (const bad of [
      { onWireChanged: "x" },
      { onAuthLost: 1 },
      { fetchFn: {} },
      { authLostCodes: "session_expired" },
      { authLostCodes: ["session_expired", 1] },
    ]) {
      expect(() => configureClient({ wireVersion: WIRE, ...bad } as never)).toThrow(TypeError);
    }
    configureClient({
      wireVersion: WIRE,
      authLostCodes: ["session_expired"],
      onAuthLost: () => undefined,
    });
  });

  it("answers invalid, sending nothing, before it is configured", async () => {
    const sent = vi.spyOn(globalThis, "fetch");
    const r = await clientRequest(fileUpload, () => undefined);
    expect(r).toEqual({ ok: false, failure: "invalid", status: 0 });
    expect(sent).not.toHaveBeenCalled();
  });

  it("reads only the config's own properties, each once", () => {
    const inherited = Object.create({ wireVersion: WIRE }) as { wireVersion: string };
    expect(() => configureClient(inherited)).toThrow(TypeError);
    let reads = 0;
    configureClient({
      get wireVersion() {
        reads++;
        return WIRE;
      },
    });
    expect(reads).toBe(1);
  });

  it("can be configured again after the test reset", () => {
    configureClient({ wireVersion: WIRE });
    _resetClientForTest();
    expect(() => configureClient({ wireVersion: "fedcba9876543210" })).not.toThrow();
  });
});

describe("clientRequest's types", () => {
  it("answers NotModified only for a conditional spec", () => {
    expectTypeOf(
      clientRequest<Job, JobsStartError, 200 | 201>(jobsStart, decodeJob, { key: "k" }),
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
