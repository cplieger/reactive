// The account channel in Node, where an open BroadcastChannel is a resource that keeps the
// process alive. The `.node.test.ts` suffix puts this file in the node project.
import { afterEach, describe, expect, it } from "vitest";

import { _resetAccountForTest, accountChanged } from "./account.js";

afterEach(() => {
  _resetAccountForTest();
});

/** The open MessagePorts keeping the process alive; a ref'd BroadcastChannel is one. */
const ports = (): number =>
  process.getActiveResourcesInfo().filter((r) => r === "MessagePort").length;

describe("the account channel in Node", () => {
  it("does not keep the process alive", () => {
    const before = ports();
    expect(accountChanged()).toMatch(/^[0-9a-f]{32}$/);
    expect(ports()).toBe(before);
  });
});
