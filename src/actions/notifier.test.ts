// Unconfigured drops warn once; an explicit configure() (even empty/partial) stays silent.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { configure, notifyError, notifySuccess, _resetNotifierForTest } from "./notifier.js";
import { defineAction } from "./define.js";
import { ActionError } from "./error.js";
import { resetActionFramework } from "./test-helpers/action-test-setup.js";

beforeEach(() => {
  _resetNotifierForTest();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("notifier unconfigured-drop warning", () => {
  it("warns exactly once when notifications drop before configure()", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    notifySuccess("first");
    notifyError({ action: "t.x", error: { message: "second" } });
    notifySuccess("third");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("configure() was never called");
  });

  it("stays silent when configure({}) opted into headless mode", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    configure({});
    notifySuccess("dropped deliberately");
    notifyError({ action: "t.x", error: { message: "dropped deliberately" } });
    expect(warn).not.toHaveBeenCalled();
  });

  it("stays silent for a partially-configured notifier's missing method", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.fn();
    configure({ error });
    notifySuccess("no success handler — deliberate");
    notifyError({ action: "t.x", error: { message: "delivered" } });
    expect(warn).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith({ action: "t.x", error: { message: "delivered" } });
  });

  it("delivers to configured methods with the retry descriptor", () => {
    const success = vi.fn();
    const error = vi.fn();
    configure({ success, error });
    notifySuccess("ok");
    const retry = { onClick: (): void => undefined };
    const notice = { action: "t.x", error: { message: "bad" }, retry };
    notifyError(notice);
    expect(success).toHaveBeenCalledWith("ok");
    expect(error).toHaveBeenCalledWith(notice);
  });

  it("re-arms the warning after a test reset", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    notifySuccess("drop 1");
    _resetNotifierForTest();
    notifySuccess("drop 2");
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("a notifier whose error throws", () => {
  beforeEach(() => {
    resetActionFramework();
  });

  it("is called once, logged, and leaves the dispatch as without the throw", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broke = new Error("notifier broke");
    const error = vi.fn(() => {
      throw broke;
    });
    configure({ error });
    const calls: string[] = [];
    const action = defineAction<void, string>({
      name: "notice.throws",
      run: () => Promise.reject(new ActionError("no", { code: "refused" })),
      onError: () => calls.push("def.onError"),
      onSettled: () => calls.push("def.onSettled"),
    });
    const handle = action.dispatch(undefined, {
      onError: () => calls.push("onError"),
      onSettled: () => calls.push("onSettled"),
    });
    await expect(handle).resolves.toBeNull();
    await expect(handle.outcome).resolves.toMatchObject({
      status: "error",
      error: { message: "no", code: "refused" },
    });
    expect(error).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith("[actions] notifier error for notice.throws threw", broke);
    expect(calls).toEqual(["def.onError", "onError", "def.onSettled", "onSettled"]);
  });
});
