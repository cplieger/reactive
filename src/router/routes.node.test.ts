import { describe, expect, it } from "vitest";

import { codec, defineRoutes, query } from "./index.js";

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

  it("refuses every localPath value with no page location", () => {
    expect(codec.localPath().parse("/a")).toBeUndefined();
    expect(routes.parse("/items/7", "?next=%2Fa").dropped).toEqual(["next=/a"]);
  });
});
