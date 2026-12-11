// The warning fires once per process; existing tests always drop success first,
// leaving the error channel's own drop-warning call unasserted.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { notifyError, notifySuccess, _resetNotifierForTest } from "./notifier.js";

beforeEach(() => {
  _resetNotifierForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetNotifierForTest();
});

describe("notifier — the error channel raises the unconfigured-drop warning itself", () => {
  it("warns when an error notification is the first thing dropped before configure()", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    notifyError({ action: "t.x", error: { message: "something failed" } });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("error notification dropped");
    expect(warn.mock.calls[0]?.[0]).toContain("configure() was never called");
  });

  it("does not warn a second time when a success notification drops afterwards", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    notifyError({ action: "t.x", error: { message: "something failed" } });
    notifySuccess("something worked");

    expect(warn).toHaveBeenCalledTimes(1);
  });
});
