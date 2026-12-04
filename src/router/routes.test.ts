import { describe, expect, it } from "vitest";

import { codec, defineRoutes, query } from "./index.js";
import { grelot, seadex } from "./test-helpers/fixtures.js";

const messages = (conversation: number | null, show: "all" | "threads" | "direct" = "all") => ({
  name: "messages" as const,
  params: { conversation },
  query: { show },
});

describe("parse: grelot's eight screens", () => {
  it.each([
    ["/messages", "", messages(null)],
    ["/messages/42", "?show=threads", messages(42, "threads")],
    ["/agents/kiro-1", "", { name: "agent", params: { name: "kiro-1" }, query: {} }],
    [
      "/statistics",
      "?range=6h&problems=push",
      { name: "statistics", params: {}, query: { range: "6h", problems: "push" } },
    ],
    [
      "/statistics",
      "",
      { name: "statistics", params: {}, query: { range: "24h", problems: null } },
    ],
    ["/settings", "", { name: "settings", params: { section: null }, query: {} }],
    ["/settings/history", "", { name: "settings", params: { section: "history" }, query: {} }],
    [
      "/sign-in",
      "?next=%2Fmessages%2F3",
      { name: "sign-in", params: {}, query: { next: "/messages/3" } },
    ],
    ["/setup", "", { name: "setup", params: {}, query: {} }],
    ["/recover", "", { name: "recover", params: {}, query: {} }],
    ["/nowhere", "", { name: "not-found", path: "/nowhere" }],
  ])("%s%s", (pathname, search, route) => {
    expect(grelot.parse(pathname, search)).toEqual({ route, dropped: [] });
  });

  it("ignores empty segments, as a trailing slash makes", () => {
    expect(grelot.parse("/messages/42/", "").route).toEqual(messages(42));
    expect(grelot.parse("//settings//history", "").route).toEqual({
      name: "settings",
      params: { section: "history" },
      query: {},
    });
  });

  it("matches a literal segment after decoding it", () => {
    expect(grelot.parse("/%73etup", "").route).toEqual({ name: "setup", params: {}, query: {} });
  });

  it("is not-found for a path longer than every pattern", () => {
    expect(grelot.parse("/messages/42/extra", "")).toEqual({
      route: { name: "not-found", path: "/messages/42/extra" },
      dropped: [],
    });
  });

  it("is not-found for a required parameter its codec refuses", () => {
    expect(grelot.parse("/agents/Bad_Name", "").route).toEqual({
      name: "not-found",
      path: "/agents/Bad_Name",
    });
    expect(grelot.parse("/agents", "").route).toEqual({ name: "not-found", path: "/agents" });
  });

  it("drops an optional parameter its codec refuses when the route says drop", () => {
    expect(grelot.parse("/messages/abc", "?show=direct")).toEqual({
      route: messages(null, "direct"),
      dropped: ["conversation abc"],
    });
    expect(grelot.parse("/settings/nope", "")).toEqual({
      route: { name: "settings", params: { section: null }, query: {} },
      dropped: ["section nope"],
    });
  });

  it("is not-found for an optional parameter its codec refuses by default", () => {
    const routes = defineRoutes({
      item: { path: "/items/:id?", params: { id: codec.int({ min: 1 }) } },
    });
    expect(routes.parse("/items/0", "").route).toEqual({ name: "not-found", path: "/items/0" });
    expect(routes.parse("/items", "").route).toEqual({
      name: "item",
      params: { id: null },
      query: {},
    });
  });
});

describe("parse: the query", () => {
  it("drops an unknown key, as key=value or, with no value, key", () => {
    expect(grelot.parse("/statistics", "?range=72h&zoom=2&debug").dropped).toEqual([
      "zoom=2",
      "debug",
    ]);
  });

  it("drops a repeated key and keeps the first valid value", () => {
    expect(grelot.parse("/statistics", "?range=6h&range=72h")).toEqual({
      route: { name: "statistics", params: {}, query: { range: "6h", problems: null } },
      dropped: ["range=72h"],
    });
  });

  it("drops a value its codec refuses and reads the fallback or null", () => {
    expect(grelot.parse("/statistics", "?range=1y&problems=all")).toEqual({
      route: { name: "statistics", params: {}, query: { range: "24h", problems: null } },
      dropped: ["range=1y", "problems=all"],
    });
  });

  it("drops a bad value then reads a later good one for the same key", () => {
    expect(grelot.parse("/statistics", "?range=1y&range=6h")).toEqual({
      route: { name: "statistics", params: {}, query: { range: "6h", problems: null } },
      dropped: ["range=1y"],
    });
  });

  it("drops every key on a route that reads none", () => {
    expect(grelot.parse("/setup", "?x=1").dropped).toEqual(["x=1"]);
  });

  it("drops a key named after an inherited property", () => {
    expect(grelot.parse("/setup", "?constructor=1&toString").dropped).toEqual([
      "constructor=1",
      "toString",
    ]);
  });

  it("lists query drops before parameter drops", () => {
    expect(grelot.parse("/messages/x", "?show=bad").dropped).toEqual([
      "show=bad",
      "conversation x",
    ]);
  });

  it("refuses a next= that leaves the origin", () => {
    expect(grelot.parse("/sign-in", `?next=${encodeURIComponent("/\t/evil.example")}`)).toEqual({
      route: { name: "sign-in", params: {}, query: { next: null } },
      dropped: ["next=/\t/evil.example"],
    });
  });

  it("reads seadex's ?tab= and filters", () => {
    expect(seadex.parse("/library/7", "?tab=files&grab=1")).toEqual({
      route: { name: "entry", params: { id: 7 }, query: { tab: "files", grab: true } },
      dropped: [],
    });
    expect(seadex.parse("/library", "?q=a+b&sort=size&page=3&missing=1")).toEqual({
      route: {
        name: "library",
        params: {},
        query: { q: "a b", sort: "size", page: 3, missing: true },
      },
      dropped: [],
    });
    expect(seadex.parse("/library/7", "?tab=nope")).toEqual({
      route: { name: "entry", params: { id: 7 }, query: { tab: "overview", grab: null } },
      dropped: ["tab=nope"],
    });
  });
});

describe("parse: malformed escapes", () => {
  it.each(["/messages/%", "/messages/%zz", "/agents/%E2%82", "/%C0%AF", "/%"])(
    "%s is not-found and never throws",
    (pathname) => {
      expect(grelot.parse(pathname, "")).toEqual({
        route: { name: "not-found", path: pathname },
        dropped: [],
      });
    },
  );

  it("never throws on a malformed query escape", () => {
    expect(grelot.parse("/statistics", "?range=%zz&%").route).toEqual({
      name: "statistics",
      params: {},
      query: { range: "24h", problems: null },
    });
  });
});

describe("parse: which route answers", () => {
  it("prefers a route that matches exactly over an earlier one that drops", () => {
    const routes = defineRoutes({
      settings: {
        path: "/settings/:section?",
        params: { section: codec.oneOf(["history"]) },
        invalid: "drop",
      },
      advanced: { path: "/settings/advanced" },
    });
    expect(routes.parse("/settings/advanced", "")).toEqual({
      route: { name: "advanced", params: {}, query: {} },
      dropped: [],
    });
    expect(routes.parse("/settings/other", "").dropped).toEqual(["section other"]);
  });

  it("takes the first exact match in table order", () => {
    const routes = defineRoutes({
      fixed: { path: "/a/new" },
      any: { path: "/a/:id", params: { id: codec.text() } },
    });
    expect(routes.parse("/a/new", "").route.name).toBe("fixed");
    expect(routes.parse("/a/old", "").route.name).toBe("any");
  });

  it("answers the root path", () => {
    const routes = defineRoutes({ home: { path: "/" } });
    expect(routes.parse("/", "").route).toEqual({ name: "home", params: {}, query: {} });
    expect(routes.href({ name: "home", params: {}, query: {} })).toBe("/");
  });
});

describe("href", () => {
  it("leaves out a query value equal to its fallback, and a null one", () => {
    expect(grelot.href(messages(null))).toBe("/messages");
    expect(grelot.href(messages(42, "threads"))).toBe("/messages/42?show=threads");
    expect(
      grelot.href({ name: "statistics", params: {}, query: { range: "24h", problems: null } }),
    ).toBe("/statistics");
    expect(
      grelot.href({ name: "statistics", params: {}, query: { range: "6h", problems: "push" } }),
    ).toBe("/statistics?range=6h&problems=push");
  });

  it("leaves out an absent optional parameter", () => {
    expect(grelot.href({ name: "settings", params: { section: null }, query: {} })).toBe(
      "/settings",
    );
  });

  it("escapes a parameter and a query value", () => {
    const routes = defineRoutes({
      file: {
        path: "/files/:name",
        params: { name: codec.text() },
        query: { q: query(codec.text()) },
      },
    });
    const route = { name: "file" as const, params: { name: "a/b c?#" }, query: { q: "x&y=z" } };
    const href = routes.href(route);
    expect(href).toBe("/files/a%2Fb%20c%3F%23?q=x%26y%3Dz");
    const url = new URL(href, "https://app.example");
    expect(routes.parse(url.pathname, url.search).route).toEqual(route);
  });

  it("gives a not-found route's path back", () => {
    expect(grelot.href({ name: "not-found", path: "/nowhere" })).toBe("/nowhere");
  });

  it("refuses a name the table does not hold", () => {
    expect(() => grelot.href({ name: "gone" } as never)).toThrow(TypeError);
  });
});

describe("isDocument", () => {
  it("is true only for a route the table marks", () => {
    expect(grelot.isDocument({ name: "setup", params: {}, query: {} })).toBe(true);
    expect(grelot.isDocument(messages(null))).toBe(false);
    expect(grelot.isDocument({ name: "not-found", path: "/x" })).toBe(false);
  });
});

describe("defineRoutes refuses a table it cannot read", () => {
  it.each([
    ["a path without a leading slash", { a: { path: "a" } }],
    [
      "an optional parameter before the last segment",
      {
        a: { path: "/a/:x?/b", params: { x: codec.text() } },
      },
    ],
    ["a parameter with no codec", { a: { path: "/a/:x" } }],
    ["a codec for no parameter", { a: { path: "/a", params: { x: codec.text() } } }],
    ["a parameter named twice", { a: { path: "/a/:x/:x", params: { x: codec.text() } } }],
    ["an empty parameter name", { a: { path: "/a/:", params: {} } }],
    ["a route named not-found", { "not-found": { path: "/x" } }],
  ])("%s", (_what, defs) => {
    expect(() => defineRoutes(defs as never)).toThrow(TypeError);
  });
});
