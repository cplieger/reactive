import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetAccountForTest, accountChanged, onAccountChanged } from "./account.js";
import { capped, openTab, until, type Tab } from "./test-helpers/tab.js";

const CHANNEL = "@cplieger/reactive/fetch:account";
const GEN_A = "a".repeat(32);
const GEN_B = "b".repeat(32);

let tab: Tab | undefined;
let raw: BroadcastChannel | undefined;

afterEach(() => {
  _resetAccountForTest();
  tab?.close();
  tab = undefined;
  raw?.close();
  raw = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A listener recording what it hears. */
function recorder(): { readonly heard: string[]; readonly listener: (g: string) => void } {
  const heard: string[] = [];
  return { heard, listener: (g) => heard.push(g) };
}

describe("accountChanged", () => {
  it("returns 32 random lowercase hex digits, a new value on each call", () => {
    const seen = new Set(Array.from({ length: 64 }, () => accountChanged()));
    expect(seen.size).toBe(64);
    for (const g of seen) {
      expect(g).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("writes the 16 bytes crypto.getRandomValues gives as hex", () => {
    vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => {
      if (a instanceof Uint8Array) {
        a.forEach((_, i) => (a[i] = i * 17));
      }
      return a;
    });
    expect(accountChanged()).toBe("00112233445566778899aabbccddeeff");
  });

  it("calls this tab's listeners with the generation before it returns", () => {
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    const g = accountChanged();
    expect(heard).toEqual([g]);
  });

  it("logs a throwing listener and still calls the next one", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { heard, listener } = recorder();
    onAccountChanged(() => {
      throw new Error("boom");
    });
    onAccountChanged(listener);
    const g = accountChanged();
    expect(heard).toEqual([g]);
    expect(error).toHaveBeenCalledOnce();
    expect(error.mock.calls[0]?.[0]).toBe("@cplieger/reactive: onAccountChanged listener threw");
  });

  it("does not call a listener subscribed while the generation is delivered", () => {
    const late = recorder();
    onAccountChanged(
      capped(() => {
        onAccountChanged(late.listener);
      }),
    );
    accountChanged();
    expect(late.heard).toEqual([]);
    const g = accountChanged();
    expect(late.heard).toEqual([g]);
  });

  it("calls a listener that resubscribes itself during delivery once", () => {
    const { heard, listener } = recorder();
    let off = (): void => undefined;
    const again = capped((g) => {
      listener(g);
      off();
      off = onAccountChanged(again);
    });
    off = onAccountChanged(again);
    const g = accountChanged();
    expect(heard).toEqual([g]);
  });

  it("does not call a listener another listener removed during delivery", () => {
    const { heard, listener } = recorder();
    let off = (): void => undefined;
    onAccountChanged(() => {
      off();
    });
    off = onAccountChanged(listener);
    accountChanged();
    expect(heard).toEqual([]);
  });

  it("stays in this tab without BroadcastChannel", () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    const g = accountChanged();
    expect(g).toMatch(/^[0-9a-f]{32}$/);
    expect(heard).toEqual([g]);
  });

  it("stops delivering a generation a listener's own change superseded", () => {
    const first = recorder();
    const second = recorder();
    onAccountChanged(
      capped((g) => {
        first.listener(g);
        if (first.heard.length === 1) {
          accountChanged();
        }
      }),
    );
    onAccountChanged(second.listener);
    const earlier = accountChanged();
    const [, later] = first.heard;
    expect(first.heard).toEqual([earlier, later]);
    expect(second.heard).toEqual([later]);
  });
});

describe("onAccountChanged", () => {
  it("throws a TypeError for a listener that is not a function", () => {
    expect(() => onAccountChanged("x" as unknown as () => void)).toThrow(TypeError);
  });

  it("returns a function that ends that subscription only, once", () => {
    const { heard, listener } = recorder();
    const off = onAccountChanged(listener);
    onAccountChanged(listener);
    off();
    off();
    const g = accountChanged();
    expect(heard).toEqual([g]);
  });
});

describe("across tabs", () => {
  it("calls every tab's listeners with the generation the calling tab minted", async () => {
    tab = await openTab();
    const here = recorder();
    const there = recorder();
    onAccountChanged(here.listener);
    tab.fetch.onAccountChanged(there.listener);
    const g = accountChanged();
    await until(() => there.heard.length > 0);
    expect(here.heard).toEqual([g]);
    expect(there.heard).toEqual([g]);
    const h = tab.fetch.accountChanged();
    await until(() => here.heard.length > 1);
    expect(here.heard).toEqual([g, h]);
    expect(there.heard).toEqual([g, h]);
  });

  it("reaches a tab without BroadcastChannel through the stored generation", async () => {
    tab = await openTab((win) => {
      (win as { BroadcastChannel?: unknown }).BroadcastChannel = undefined;
    });
    const there = recorder();
    tab.fetch.onAccountChanged(there.listener);
    const g = accountChanged();
    await until(() => there.heard.length > 0);
    expect(there.heard).toEqual([g]);
  });

  it("takes the stored generation when a page is shown again", () => {
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    localStorage.setItem(CHANNEL, GEN_A);
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    expect(heard).toEqual([GEN_A]);
  });

  it("ignores a message that is not a generation", async () => {
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    raw = new BroadcastChannel(CHANNEL);
    for (const m of ["A".repeat(32), "a".repeat(31), "a".repeat(33), 42, { g: GEN_A }, null]) {
      raw.postMessage(m);
    }
    raw.postMessage(GEN_B);
    await until(() => heard.length > 0);
    expect(heard).toEqual([GEN_B]);
  });
});
