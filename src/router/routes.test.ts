import { describe, expect, it } from "vitest";

import { codec, defineRoutes, query, queryAll } from "./index.js";
import { grelot, seadex } from "./test-helpers/fixtures.js";
import type { statuses } from "./test-helpers/fixtures.js";

type Releases = Extract<Parameters<typeof seadex.href>[0], { name: "releases" }>;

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
    ["/nowhere", "", { name: "not-found", path: "/nowhere", search: "" }],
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
      route: { name: "not-found", path: "/messages/42/extra", search: "" },
      dropped: [],
    });
  });

  it("is not-found for a required parameter its codec refuses", () => {
    expect(grelot.parse("/agents/Bad_Name", "").route).toEqual({
      name: "not-found",
      path: "/agents/Bad_Name",
      search: "",
    });
    expect(grelot.parse("/agents", "").route).toEqual({
      name: "not-found",
      path: "/agents",
      search: "",
    });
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
    expect(routes.parse("/items/0", "").route).toEqual({
      name: "not-found",
      path: "/items/0",
      search: "",
    });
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
    expect(seadex.parse("/library", "?q=a+b&need=upgrade,maybe&sort=-added&cursor=c1")).toEqual({
      route: {
        name: "library",
        params: {},
        query: { q: "a b", need: ["upgrade", "maybe"], arr: null, sort: "-added", cursor: "c1" },
      },
      dropped: [],
    });
    expect(seadex.parse("/library/7", "?tab=nope")).toEqual({
      route: { name: "entry", params: { id: 7 }, query: { tab: "overview", grab: null } },
      dropped: ["tab=nope"],
    });
  });
});

const releases = (status: readonly (typeof statuses)[number][]): Releases => ({
  name: "releases",
  params: {},
  query: { q: "", tracker: null, library: null, status, arr: null, seadex: null, cursor: null },
});

describe("queryAll: a repeatable key", () => {
  it("reads every occurrence, in the order of their formatted values", () => {
    const { route, dropped } = seadex.parse(
      "/releases",
      "?status=unknown&tracker=ab&status=not_grabbed",
    );
    expect(route).toEqual({
      ...releases(["not_grabbed", "unknown"]),
      query: { ...releases(["not_grabbed", "unknown"]).query, tracker: "ab" },
    });
    expect(dropped).toEqual([]);
  });

  it("reads an absent key as an empty list", () => {
    expect(seadex.parse("/releases", "")).toEqual({ route: releases([]), dropped: [] });
  });

  it("drops a refused member and a repeated one, keeping the rest", () => {
    expect(
      seadex.parse("/releases", "?status=bogus&status=grabbed&status=&status=grabbed"),
    ).toEqual({
      route: releases(["grabbed"]),
      dropped: ["status=bogus", "status=", "status=grabbed"],
    });
  });

  it("writes one key=value per member, in canonical order, and nothing for an empty list", () => {
    expect(seadex.href(releases(["unknown", "not_grabbed", "unknown"]))).toBe(
      "/releases?status=not_grabbed&status=unknown",
    );
    expect(seadex.href(releases([]))).toBe("/releases");
  });

  it("round-trips seadex-scout's S8 status filter", () => {
    const route = releases(["imported", "not_grabbed", "unknown"]);
    const href = seadex.href(route);
    const url = new URL(href, "https://app.example");
    expect(seadex.parse(url.pathname, url.search)).toEqual({ route, dropped: [] });
  });
});

describe("queryAll ordered: every occurrence in order", () => {
  const lists = defineRoutes({
    list: {
      path: "/list",
      query: { tag: queryAll(codec.text({ minBytes: 1 }), { ordered: true }) },
    },
  });
  const list = (tag: readonly string[]) => ({ name: "list" as const, params: {}, query: { tag } });

  it("reads every occurrence in the order sent, repeats included", () => {
    expect(lists.parse("/list", "?tag=b&tag=a&tag=b")).toEqual({
      route: list(["b", "a", "b"]),
      dropped: [],
    });
  });

  it("drops a refused occurrence, keeping the rest in order", () => {
    expect(lists.parse("/list", "?tag=b&tag=&tag=a")).toEqual({
      route: list(["b", "a"]),
      dropped: ["tag="],
    });
  });

  it("reads an empty list for a key that is absent or whose every occurrence is refused", () => {
    expect(lists.parse("/list", "")).toEqual({ route: list([]), dropped: [] });
    expect(lists.parse("/list", "?tag=&tag=")).toEqual({
      route: list([]),
      dropped: ["tag=", "tag="],
    });
  });

  it("writes the list in its own order, repeats included, and nothing for an empty list", () => {
    expect(lists.href(list(["b", "a", "b"]))).toBe("/list?tag=b&tag=a&tag=b");
    expect(lists.href(list([]))).toBe("/list");
  });

  it("round-trips a list with repeats", () => {
    const route = list(["z", "a", "z", "m"]);
    const url = new URL(lists.href(route), "https://app.example");
    expect(lists.parse(url.pathname, url.search)).toEqual({ route, dropped: [] });
  });

  it("keeps each ordered key's list apart, and round-trips a false", () => {
    const flags = defineRoutes({
      list: {
        path: "/list",
        query: {
          tag: queryAll(codec.text(), { ordered: true }),
          active: queryAll(codec.bool(), { ordered: true }),
          enabled: query(codec.bool()),
        },
      },
    });
    const { route, dropped } = flags.parse(
      "/list",
      "?tag=b&active=false&tag=a&active=true&tag=b&enabled=false",
    );
    expect({ route, dropped }).toEqual({
      route: {
        name: "list",
        params: {},
        query: { tag: ["b", "a", "b"], active: [false, true], enabled: false },
      },
      dropped: [],
    });
    const url = new URL(flags.href(route), "https://app.example");
    expect(url.search).toBe("?tag=b&tag=a&tag=b&active=false&active=true&enabled=false");
    expect(flags.parse(url.pathname, url.search)).toEqual({ route, dropped: [] });
  });
});

describe("an app's comma-list codec", () => {
  it("reads S7's kind=pass,grab as a set in declaration order, and writes it canonically", () => {
    const { route } = seadex.parse("/activity", "?kind=grab,pass&entry=5");
    expect(route).toEqual({
      name: "activity",
      params: {},
      query: { kind: ["pass", "grab"], entry: 5 },
    });
    expect(seadex.href(route)).toBe("/activity?kind=pass%2Cgrab&entry=5");
  });

  it("refuses a list with an unknown or empty member", () => {
    expect(seadex.parse("/activity", "?kind=pass,login").dropped).toEqual(["kind=pass,login"]);
    expect(seadex.parse("/activity", "?kind=").dropped).toEqual(["kind="]);
  });
});

describe("parse: a query the server refuses whole", () => {
  const table = defineRoutes({
    list: { path: "/list", query: { q: query(codec.text()), n: query(codec.int(), 1) } },
  });

  it.each(["?q=a&n=%zz", "?q=a&n=%", "?q=a&x=%FF", "?q=a&%E2%82=1", "?q=a;n=2", "?;", "?q=\ud800"])(
    "reads no key of %s and names the query as received",
    (search) => {
      expect(table.parse("/list", search)).toEqual({
        route: { name: "list", params: {}, query: { q: null, n: 1 } },
        dropped: [search.slice(1)],
      });
    },
  );

  it("takes the same characters escaped", () => {
    expect(table.parse("/list", "?q=%3B+%25%C3%A9&n=2")).toEqual({
      route: { name: "list", params: {}, query: { q: "; %é", n: 2 } },
      dropped: [],
    });
  });

  it("orders a set by its values' UTF-8 bytes", () => {
    const sets = defineRoutes({ s: { path: "/", query: { v: queryAll(codec.text()) } } });
    const members = ["a", "ab", "b", "\ue000", "\u{10000}"];
    const search = "?v=%F0%90%80%80&v=ab&v=%EE%80%80&v=b&v=a";
    const { route } = sets.parse("/", search);
    expect(route).toEqual({ name: "s", params: {}, query: { v: members } });
    expect(sets.href(route)).toBe("/?v=a&v=ab&v=b&v=%EE%80%80&v=%F0%90%80%80");
  });
});

describe("parse: malformed escapes", () => {
  it.each(["/messages/%", "/messages/%zz", "/agents/%E2%82", "/%C0%AF", "/%"])(
    "%s is not-found and never throws",
    (pathname) => {
      expect(grelot.parse(pathname, "")).toEqual({
        route: { name: "not-found", path: pathname, search: "" },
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

  it.each([
    [
      "literal first",
      { fixed: { path: "/a/new" }, any: { path: "/a/:id", params: { id: codec.text() } } },
    ],
    [
      "parameter first",
      { any: { path: "/a/:id", params: { id: codec.text() } }, fixed: { path: "/a/new" } },
    ],
  ])("ranks a literal segment over a parameter, %s", (_order, defs) => {
    const routes = defineRoutes(defs);
    const fixed = { name: "fixed", params: {}, query: {} } as const;
    expect(routes.parse(routes.href(fixed), "").route).toEqual(fixed);
    expect(routes.parse("/a/old", "").route).toEqual({
      name: "any",
      params: { id: "old" },
      query: {},
    });
  });

  it("ranks by the first segment where two routes differ", () => {
    const routes = defineRoutes({
      tail: { path: "/:x/b", params: { x: codec.text() } },
      head: { path: "/a/:y", params: { y: codec.text() } },
    });
    expect(routes.parse("/a/b", "").route.name).toBe("head");
    expect(routes.parse("/c/b", "").route.name).toBe("tail");
  });

  it.each([
    [
      "an optional parameter and a literal route",
      {
        all: { path: "/agents/:name?", params: { name: codec.text() } },
        list: { path: "/agents" },
      },
    ],
    [
      "two parameters in one place",
      {
        a: { path: "/x/:a", params: { a: codec.int() } },
        b: { path: "/x/:b", params: { b: codec.text() } },
      },
    ],
    [
      "the root and an optional parameter",
      { home: { path: "/" }, any: { path: "/:x?", params: { x: codec.text() } } },
    ],
  ])("refuses two routes answering the same paths, %s, naming both", (_what, defs) => {
    const [a, b] = Object.keys(defs);
    expect(() => defineRoutes(defs as never)).toThrow(
      new TypeError(`routes ${a} and ${b} answer the same paths`),
    );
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

  it("gives a not-found route's address back, its query included", () => {
    const route = { name: "not-found", path: "/reports", search: "?id=3" } as const;
    expect(grelot.parse("/reports", "?id=3")).toEqual({ route, dropped: [] });
    expect(grelot.href(route)).toBe("/reports?id=3");
  });

  it.each([
    ["id=3", "?id=3"],
    ["?", ""],
    ["?a=1#top", "?a=1"],
    ["#top", ""],
  ])("spells a not-found search %j as %j", (search, out) => {
    expect(grelot.parse("/reports", search).route).toEqual({
      name: "not-found",
      path: "/reports",
      search: out,
    });
    expect(grelot.href({ name: "not-found", path: "/reports", search })).toBe(`/reports${out}`);
  });

  it("refuses a name the table does not hold", () => {
    expect(() => grelot.href({ name: "gone" } as never)).toThrow(TypeError);
  });
});

describe("isDocument", () => {
  it("is true only for a route the table marks", () => {
    expect(grelot.isDocument({ name: "setup", params: {}, query: {} })).toBe(true);
    expect(grelot.isDocument(messages(null))).toBe(false);
    expect(grelot.isDocument({ name: "not-found", path: "/x", search: "" })).toBe(false);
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

describe("href stays on the page's origin", () => {
  it.each([
    ["//evil.example/x", "/evil.example/x"],
    ["/\\evil.example/x", "/evil.example/x"],
    ["/\t/evil.example/x", "/evil.example/x"],
    ["https://evil.example/x", "/https://evil.example/x"],
    ["", "/"],
  ])("writes the not-found path %j as the root-relative %j", (path, out) => {
    expect(grelot.href({ name: "not-found", path, search: "" })).toBe(out);
    expect(
      new URL(grelot.href({ name: "not-found", path, search: "" }), "https://app.example").origin,
    ).toBe("https://app.example");
  });

  it("keeps a double-slash not-found path as it was read", () => {
    expect(grelot.parse("//evil.example/x", "").route).toEqual({
      name: "not-found",
      path: "//evil.example/x",
      search: "",
    });
  });

  it.each(["", ".", ".."])("refuses to write a parameter that formats to %j", (value) => {
    const routes = defineRoutes({
      file: { path: "/:dir/:name", params: { dir: codec.text(), name: codec.text() } },
    });
    expect(() =>
      routes.href({ name: "file", params: { dir: value, name: "x" }, query: {} }),
    ).toThrow(TypeError);
  });

  it.each([".", ".."])("does not read a %j segment as a parameter", (segment) => {
    const routes = defineRoutes({ file: { path: "/files/:name", params: { name: codec.text() } } });
    expect(routes.parse(`/files/${segment}`, "").route.name).toBe("not-found");
  });

  it.each(["/a/./b", "/a/../b"])("refuses a %j literal in a pattern", (path) => {
    expect(() => defineRoutes({ a: { path } })).toThrow(TypeError);
  });
});

describe("a lone surrogate, which no address carries", () => {
  const lone = "a\uD800";
  const routes = defineRoutes({
    item: {
      path: "/items/:id",
      params: { id: codec.text() },
      query: {
        q: query(codec.text()),
        tags: queryAll(codec.text()),
        steps: queryAll(codec.text(), { ordered: true }),
      },
    },
    file: { path: "/files/:path*", params: { path: codec.text() } },
  });
  const item = (id: string, q: string | null, tags: string[], steps: string[]) => ({
    name: "item" as const,
    params: { id },
    query: { q, tags, steps },
  });

  it.each([
    ["a path parameter", item(lone, null, [], []), "route item: parameter id has a lone surrogate"],
    [
      "a query value",
      item("x", lone, [], []),
      "route item: a value of query key q has a lone surrogate",
    ],
    [
      "a set member",
      item("x", null, ["b", lone], []),
      "route item: a value of query key tags has a lone surrogate",
    ],
    [
      "an ordered member",
      item("x", null, [], ["b", lone]),
      "route item: a value of query key steps has a lone surrogate",
    ],
  ])("makes href throw TypeError in %s, naming it", (_where, route, message) => {
    expect(() => routes.href(route)).toThrow(new TypeError(message));
  });

  it("makes href throw TypeError in a trailing parameter", () => {
    expect(() => routes.href({ name: "file", params: { path: `dir/${lone}` }, query: {} })).toThrow(
      new TypeError("route file: parameter path has a lone surrogate"),
    );
  });

  it.each([
    ["path", { name: "not-found" as const, path: `/${lone}`, search: "" }],
    ["search", { name: "not-found" as const, path: "/x", search: `?q=${lone}` }],
  ])("makes href throw TypeError in a not-found %s", (_where, route) => {
    expect(() => routes.href(route)).toThrow(TypeError);
  });

  it.each([
    ["a literal", { a: { path: `/${lone}` } }],
    ["a query key", { a: { path: "/a", query: { [lone]: query(codec.text()) } } }],
  ])("makes defineRoutes throw TypeError in %s", (_where, defs) => {
    expect(() => defineRoutes(defs as never)).toThrow(TypeError);
  });
});

describe("a trailing parameter over several segments", () => {
  const table = () =>
    defineRoutes({
      thread: { path: "/threads/:path*", params: { path: codec.text() } },
      list: { path: "/threads" },
      one: { path: "/threads/:id", params: { id: codec.int({ min: 1 }) } },
      latest: { path: "/threads/latest" },
    });
  const thread = (path: string) => ({ name: "thread" as const, params: { path }, query: {} });

  it("reads one or more segments joined by /", () => {
    const routes = table();
    expect(routes.parse("/threads/workspace/grelot/sub", "").route).toEqual(
      thread("workspace/grelot/sub"),
    );
    expect(routes.parse("/threads/notes", "").route).toEqual(thread("notes"));
    expect(routes.parse("/threads", "").route.name).toBe("list");
  });

  it("escapes each segment alone and round-trips", () => {
    const routes = table();
    const route = thread("work space/a%b/ü");
    const href = routes.href(route);
    expect(href).toBe("/threads/work%20space/a%25b/%C3%BC");
    const url = new URL(href, "https://app.example");
    expect(routes.parse(url.pathname, url.search)).toEqual({ route, dropped: [] });
  });

  it("ranks below a literal and a parameter in its place", () => {
    const routes = table();
    expect(routes.parse("/threads/latest", "").route.name).toBe("latest");
    expect(routes.parse("/threads/7", "").route.name).toBe("one");
    expect(routes.parse("/threads/7/x", "").route).toEqual(thread("7/x"));
  });

  it.each(["/a//b", "/a/./b", "/a/../b", "a/", "/"])(
    "refuses to write a value with an empty or dot segment, %j",
    (path) => {
      expect(() => table().href(thread(path))).toThrow(TypeError);
    },
  );

  it("does not read a dot segment", () => {
    expect(table().parse("/threads/a/../b", "").route.name).toBe("not-found");
  });

  it.each([
    "/threads/a%2F%2Fb",
    "/threads/%2Fa",
    "/threads/a%2F",
    "/threads/a%2F..",
    "/threads/a/%2E%2E",
  ])("reads %s, whose value would write an empty or dot segment, as not-found", (pathname) => {
    expect(table().parse(pathname, "").route).toEqual({
      name: "not-found",
      path: pathname,
      search: "",
    });
  });

  it("refuses a trailing parameter before the last segment", () => {
    expect(() =>
      defineRoutes({ a: { path: "/a/:x*/b", params: { x: codec.text() } } } as never),
    ).toThrow(TypeError);
  });

  it("refuses two trailing parameters in the same place", () => {
    expect(() =>
      defineRoutes({
        a: { path: "/a/:x*", params: { x: codec.text() } },
        b: { path: "/a/:y*", params: { y: codec.int() } },
      }),
    ).toThrow(new TypeError("routes a and b answer the same paths"));
  });
});

describe("a codec that throws", () => {
  const throwing = {
    parse: (v: string): string => {
      if (v === "boom") {
        throw new SyntaxError("bad value");
      }
      return v;
    },
    format: (v: string) => v,
  };
  const routes = defineRoutes({
    item: {
      path: "/items/:id?",
      params: { id: throwing },
      query: { q: query(throwing, "none"), tags: queryAll(throwing) },
      invalid: "drop",
    },
    strict: { path: "/strict/:id", params: { id: throwing } },
  });

  it("reads as a refused value in a path or query position", () => {
    expect(routes.parse("/items/boom", "?q=boom&tags=a&tags=boom")).toEqual({
      route: { name: "item", params: { id: null }, query: { q: "none", tags: ["a"] } },
      dropped: ["q=boom", "tags=boom", "id boom"],
    });
    expect(routes.parse("/strict/boom", "").route.name).toBe("not-found");
  });

  it("keeps an ordered occurrence its codec takes, whatever its format does", () => {
    const unformatted = {
      parse: (v: string) => v,
      format: (): string => {
        throw new SyntaxError("not written here");
      },
    };
    const lists = defineRoutes({
      list: { path: "/list", query: { tag: queryAll(unformatted, { ordered: true }) } },
    });
    expect(lists.parse("/list", "?tag=b&tag=a")).toEqual({
      route: { name: "list", params: {}, query: { tag: ["b", "a"] } },
      dropped: [],
    });
  });
});

describe("a field named __proto__", () => {
  it("round-trips as an own value", () => {
    const routes = defineRoutes({
      odd: { path: "/odd", query: { ["__proto__"]: query(codec.text()) } },
    });
    const { route } = routes.parse("/odd", "?__proto__=a");
    if (route.name !== "odd") {
      throw new Error(`parsed ${route.name}`);
    }
    expect(Object.getPrototypeOf(route.query)).toBe(Object.prototype);
    expect(Object.hasOwn(route.query, "__proto__")).toBe(true);
    expect(routes.href(route)).toBe("/odd?__proto__=a");
  });
});
