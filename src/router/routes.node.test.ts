import { describe, expect, it } from "vitest";

import { codec, defineRoutes, query } from "./index.js";
import { localPaths } from "./test-helpers/fixtures.js";

describe("route tables outside a browser", () => {
  const routes = defineRoutes({
    item: {
      path: "/items/:id",
      params: { id: codec.int({ min: 1 }) },
      query: { tab: query(codec.oneOf(["a", "b"]), "a"), next: query(codec.localPath()) },
    },
  });

  it("round-trips a route", () => {
    const route = { name: "item", params: { id: 7 }, query: { tab: "b", next: null } } as const;
    expect(routes.href(route)).toBe("/items/7?tab=b");
    expect(routes.parse("/items/7", "?tab=b")).toEqual({ route, dropped: [] });
  });

  it.each(localPaths.taken)("takes the localPath %j without a page location", (v) => {
    expect(codec.localPath().parse(v)).toBe(v);
  });

  it.each(localPaths.refused)("refuses the localPath %j without a page location", (v) => {
    expect(codec.localPath().parse(v)).toBeUndefined();
  });

  it("reads a next= path in a route table", () => {
    expect(routes.parse("/items/7", "?next=%2Fa").route).toEqual({
      name: "item",
      params: { id: 7 },
      query: { tab: "a", next: "/a" },
    });
  });
});
