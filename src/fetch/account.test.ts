import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetAccountForTest, accountChanged, onAccountChanged } from "./account.js";
import { openTab, until, type Tab } from "./test-helpers/tab.js";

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

  it("stops delivering a generation a listener's own change superseded", () => {
    const first = recorder();
    const second = recorder();
    onAccountChanged((g) => {
      first.listener(g);
      if (first.heard.length === 1) {
        accountChanged();
      }
    });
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

  it("hears each generation at most once, never one it already passed", async () => {
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    raw = new BroadcastChannel(CHANNEL);
    for (const g of [GEN_A, GEN_A, GEN_B, GEN_A]) {
      raw.postMessage(g);
    }
    await until(() => heard.length > 1);
    // A marker posted last arrives after the four above.
    const marker = "c".repeat(32);
    raw.postMessage(marker);
    await until(() => heard.includes(marker));
    expect(heard).toEqual([GEN_A, GEN_B, marker]);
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

  it("does not hear a generation this tab minted come back", async () => {
    tab = await openTab();
    const { heard, listener } = recorder();
    onAccountChanged(listener);
    const echo = new tab.win.BroadcastChannel(CHANNEL);
    echo.addEventListener("message", (e: MessageEvent<unknown>) => {
      echo.postMessage(e.data);
    });
    const g = accountChanged();
    raw = new BroadcastChannel(CHANNEL);
    const echoed = new Promise((resolve) => raw?.addEventListener("message", resolve));
    await echoed;
    await new Promise((resolve) => setTimeout(resolve, 20));
    echo.close();
    expect(heard).toEqual([g]);
  });
});
