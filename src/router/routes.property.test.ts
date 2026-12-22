import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { codec, defineRoutes } from "./index.js";
import {
  agentName,
  arrs,
  grelot,
  kinds,
  needs,
  problems,
  ranges,
  sections,
  seadex,
  shows,
  sorts,
  statuses,
  tabs,
} from "./test-helpers/fixtures.js";

const BASE = "https://app.example";

const id = fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER });
const text = (max: number) =>
  fc.string({ unit: "grapheme", maxLength: max }).filter((s) => s.length <= max);

const grelotRoute = fc.oneof(
  fc.record({
    name: fc.constant("messages" as const),
    params: fc.record({ conversation: fc.option(id) }),
    query: fc.record({ show: fc.constantFrom(...shows) }),
  }),
  fc.record({
    name: fc.constant("agent" as const),
    params: fc.record({ name: fc.stringMatching(agentName) }),
    query: fc.constant({}),
  }),
  fc.record({
    name: fc.constant("statistics" as const),
    params: fc.constant({}),
    query: fc.record({
      range: fc.constantFrom(...ranges),
      problems: fc.option(fc.constantFrom(...problems)),
    }),
  }),
  fc.record({
    name: fc.constant("settings" as const),
    params: fc.record({ section: fc.option(fc.constantFrom(...sections)) }),
    query: fc.constant({}),
  }),
  fc.record({
    name: fc.constant("sign-in" as const),
    params: fc.constant({}),
    query: fc.record({
      // An empty segment would write "//host", another origin, which localPath refuses.
      next: fc.option(
        fc.array(fc.webSegment().filter((s) => s !== "")).map((s) => `/${s.join("/")}`),
      ),
    }),
  }),
  fc.constantFrom(
    { name: "setup" as const, params: {}, query: {} },
    { name: "recover" as const, params: {}, query: {} },
  ),
);

/** A set as its codec reads it back: no repeats, in the given order. */
const subset = <T extends string>(values: readonly T[]) =>
  fc.subarray([...values]).map((picked) => values.filter((v) => picked.includes(v)));
const sortedSet = <T extends string>(values: readonly T[]) =>
  subset(values).map((s) => [...s].sort());

const seadexRoute = fc.oneof(
  fc.record({
    name: fc.constant("library" as const),
    params: fc.constant({}),
    query: fc.record({
      q: text(200),
      need: fc.option(subset(needs).filter((s) => s.length > 0)),
      arr: fc.option(subset(arrs).filter((s) => s.length > 0)),
      sort: fc.constantFrom(...sorts),
      cursor: fc.option(text(512)),
    }),
  }),
  fc.record({
    name: fc.constant("entry" as const),
    params: fc.record({ id }),
    query: fc.record({
      tab: fc.constantFrom(...tabs),
      grab: fc.option(fc.constant(true as const)),
    }),
  }),
  fc.record({
    name: fc.constant("activity" as const),
    params: fc.constant({}),
    query: fc.record({
      kind: fc.option(subset(kinds).filter((s) => s.length > 0)),
      entry: fc.option(id),
    }),
  }),
  fc.record({
    name: fc.constant("releases" as const),
    params: fc.constant({}),
    query: fc.record({
      q: text(200),
      tracker: fc.option(fc.constantFrom("nyaa", "ab")),
      library: fc.option(fc.constantFrom("in", "out", "unmonitored")),
      status: sortedSet(statuses),
      arr: fc.option(fc.constantFrom(...arrs)),
      seadex: fc.option(fc.constantFrom("best", "alt")),
      cursor: fc.option(text(512)),
    }),
  }),
);

const files = defineRoutes({
  file: { path: "/files/:dir/:name?", params: { dir: codec.text(), name: codec.text() } },
});
// A browser folds a "." or ".." segment into the path before the router reads it.
const segment = text(40).filter((s) => s !== "" && s !== "." && s !== "..");
const fileRoute = fc.record({
  name: fc.constant("file" as const),
  params: fc.record({ dir: segment, name: fc.option(segment) }),
  query: fc.constant({}),
});

/** The pathname and search a browser shows after it opens href. */
function opened(href: string): [string, string] {
  const url = new URL(href, BASE);
  return [url.pathname, url.search];
}

describe("every declared route round-trips through its canonical href", () => {
  it.each([
    ["grelot", grelot, grelotRoute],
    ["seadex", seadex, seadexRoute],
    ["files", files, fileRoute],
  ] as const)("%s", async (_name, routes, arb) => {
    await fc.assert(
      fc.property(arb as fc.Arbitrary<never>, (route) => {
        const href = routes.href(route);
        const [pathname, search] = opened(href);
        expect(pathname + search).toBe(href);
        expect(routes.parse(pathname, search)).toEqual({ route, dropped: [] });
      }),
      { numRuns: 300 },
    );
  });
});

const threads = defineRoutes({
  thread: { path: "/threads/:path*", params: { path: codec.text() } },
  list: { path: "/threads" },
});

describe("parse never throws, and the href of what it reads is canonical", () => {
  it.each([
    ["grelot", grelot, ["", "/messages", "/agents", "/statistics", "/settings", "/sign-in"]],
    ["threads", threads, ["", "/threads", "/threads/a"]],
  ] as const)("%s, for any pathname and search", async (_name, routes, prefixes) => {
    const table = routes as typeof grelot;
    await fc.assert(
      fc.property(
        fc.constantFrom(...prefixes),
        fc.string({ unit: "binary" }),
        fc.string({ unit: "binary" }),
        (a, p, s) => {
          const { route } = table.parse(...opened(`${a}/${p}?${s}`));
          const href = table.href(route);
          const again = table.parse(...opened(href));
          expect(again.dropped).toEqual([]);
          expect(again.route.name).toBe(route.name);
          expect(table.href(again.route)).toBe(href);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("never reads a trailing value that href cannot write", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom("a", "%2F", "%2E", ".", "b"), { minLength: 1, maxLength: 6 }),
        (pieces) => {
          const { route } = threads.parse(`/threads/${pieces.join("")}`, "");
          expect(() => threads.href(route)).not.toThrow();
        },
      ),
      { numRuns: 300 },
    );
  });
});
