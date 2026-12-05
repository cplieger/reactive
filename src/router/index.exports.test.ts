import { expect, it } from "vitest";

import * as router from "./index.js";

it("exports exactly the documented runtime surface", () => {
  expect(Object.keys(router).sort()).toEqual(
    ["codec", "defineRoutes", "query", "queryAll", "startRouter"].sort(),
  );
  expect(Object.keys(router.codec).sort()).toEqual(
    ["flag", "int", "localPath", "oneOf", "text"].sort(),
  );
});
