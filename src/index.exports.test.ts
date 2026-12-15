import { expect, it } from "vitest";

import * as reactive from "./index.js";

it("exports exactly the documented runtime surface, with no getOwner", () => {
  expect(Object.keys(reactive).sort()).toEqual(
    [
      "ASYNC_TIMING",
      "KEY_ATTR",
      "SignalMap",
      "batch",
      "bindList",
      "computed",
      "createBus",
      "createCollection",
      "createRoot",
      "createStore",
      "effect",
      "el",
      "focusedChild",
      "isComputed",
      "isSignal",
      "on",
      "patch",
      "reconcile",
      "resource",
      "runWithOwner",
      "setEffectErrorHandler",
      "signal",
      "steady",
      "subscribe",
      "touch",
      "trackHandler",
      "untracked",
      "withAsyncFeedback",
    ].sort(),
  );
});
