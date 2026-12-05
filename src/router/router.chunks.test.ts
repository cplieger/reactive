import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { grelot } from "./test-helpers/fixtures.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];

const MARKER = "@cplieger/reactive/router:reloaded:";

const testPage = location.href;
let lifetime: AbortController;

function start(at: string, confirmLeave?: (to?: URL) => Promise<boolean>): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal, confirmLeave });
}

/** Gives this page the build id `id`. */
function build(id: string): void {
  const meta = document.createElement("meta");
  meta.name = "build-id";
  meta.content = id;
  document.head.append(meta);
}

/** Answers every fetch with a shell naming build `id`, or none for null. */
function server(id: string | null) {
  const head = id === null ? "" : `<meta name="build-id" content="${id}">`;
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(() =>
      Promise.resolve(
        new Response(`<!doctype html><html><head>${head}</head><body></body></html>`),
      ),
    );
}

/** A fetch that settles only when its signal aborts. */
function stalled() {
  return vi.spyOn(globalThis, "fetch").mockImplementation(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => {
          reject(signal.reason);
        });
      }),
  );
}

const failing = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));

/** A session storage the browser blocks: every write throws, and every read too when `read`. */
function blocked({ read }: { read: boolean }): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const deny = () => {
    throw new DOMException("denied", "SecurityError");
  };
  return { getItem: read ? deny : () => null, setItem: deny, removeItem: deny };
}

function reloads() {
  return vi.spyOn(history, "go").mockImplementation(() => undefined);
}

beforeEach(() => {
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const meta of document.head.querySelectorAll('meta[name="build-id"]')) {
    meta.remove();
  }
  for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith(MARKER))) {
    sessionStorage.removeItem(key);
  }
});

afterAll(() => {
  history.replaceState(null, "", testPage);
});

describe("loadScreen", () => {
  it("returns the loaded value and leaves the address and current alone while it waits", async () => {
    const router = start("/statistics?range=6h");
    const before = router.current.peek();
    const state: unknown = history.state;
    let resolve!: (v: string) => void;
    const loading = router.loadScreen(() => new Promise<string>((r) => (resolve = r)));
    await Promise.resolve();
    expect(router.current.peek()).toBe(before);
    resolve("screen");
    await expect(loading).resolves.toEqual({ ok: true, value: "screen" });
    expect(router.current.peek()).toBe(before);
    expect(history.state).toEqual(state);
    expect(location.pathname + location.search).toBe("/statistics?range=6h");
  });

  it("returns a failure with its error and no reload when the build has not changed", async () => {
    build("aaaa");
    const fetch = server("aaaa");
    const router = start("/statistics?range=6h");
    const error = new TypeError("chunk");
    await expect(router.loadScreen(() => Promise.reject(error))).resolves.toEqual({
      ok: false,
      error,
      reload: null,
    });
    expect(fetch).toHaveBeenCalledWith("/statistics?range=6h", {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
  });

  it("catches a load that throws before it returns a promise", async () => {
    const router = start("/statistics");
    const error = new Error("sync");
    const result = await router.loadScreen((): Promise<never> => {
      throw error;
    });
    expect(result).toEqual({ ok: false, error, reload: null });
  });

  it("offers no reload, and fetches nothing, when this page names no build", async () => {
    const fetch = server("bbbb");
    const router = start("/statistics");
    const result = await router.loadScreen(failing);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reload).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("offers no reload when the server's shell names no build", async () => {
    build("aaaa");
    server(null);
    const router = start("/statistics");
    const result = await router.loadScreen(failing);
    expect(!result.ok && result.reload).toBeNull();
  });

  it("offers no reload when the shell cannot be fetched", async () => {
    build("aaaa");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    const router = start("/statistics");
    const result = await router.loadScreen(failing);
    expect(!result.ok && result.reload).toBeNull();
  });

  it("offers no reload when the shell fetch outlasts its 30 s timeout", async () => {
    build("aaaa");
    stalled();
    const timeout = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const router = start("/statistics");
    const loading = router.loadScreen(failing);
    await Promise.resolve();
    expect(timer).toHaveBeenCalledExactlyOnceWith(30_000);
    timeout.abort(new DOMException("timed out", "TimeoutError"));
    const result = await loading;
    expect(!result.ok && result.reload).toBeNull();
  });

  it("offers no reload when the router ends during the shell fetch", async () => {
    build("aaaa");
    stalled();
    const router = start("/statistics");
    const loading = router.loadScreen(failing);
    await Promise.resolve();
    lifetime.abort();
    const result = await loading;
    expect(!result.ok && result.reload).toBeNull();
  });

  it("offers one reload when the shell names another build, and pressing it reloads", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    const router = start("/agents/ops?x=1");
    const result = await router.loadScreen(failing);
    expect(result.ok).toBe(false);
    const reload = result.ok ? null : result.reload;
    expect(reload).toBeTypeOf("function");
    expect(go).not.toHaveBeenCalled();
    await expect(reload?.()).resolves.toBe(true);
    expect(go).toHaveBeenCalledExactlyOnceWith(0);
    expect(sessionStorage.getItem(`${MARKER}/agents/ops`)).not.toBeNull();
  });

  it("offers no second reload at the same address, so a load that still fails cannot loop", async () => {
    build("aaaa");
    const fetch = server("bbbb");
    reloads();
    const router = start("/statistics?range=6h");
    const first = await router.loadScreen(failing);
    await (first.ok ? null : first.reload)?.();
    fetch.mockClear();
    const again = await router.loadScreen(failing);
    expect(!again.ok && again.reload).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps the offer at another address after a reload at this one", async () => {
    build("aaaa");
    server("bbbb");
    reloads();
    const router = start("/statistics?range=6h");
    const first = await router.loadScreen(failing);
    await (first.ok ? null : first.reload)?.();
    await router.go({ name: "agent", params: { name: "ops" }, query: {} });
    const other = await router.loadScreen(failing);
    expect(!other.ok && other.reload).toBeTypeOf("function");
  });

  it("forgets the reload after a load succeeds at that address", async () => {
    build("aaaa");
    server("bbbb");
    reloads();
    const router = start("/statistics?range=6h");
    const first = await router.loadScreen(failing);
    await (first.ok ? null : first.reload)?.();
    await router.loadScreen(() => Promise.resolve("screen"));
    expect(sessionStorage.getItem(`${MARKER}/statistics?range=6h`)).toBeNull();
    const later = await router.loadScreen(failing);
    expect(!later.ok && later.reload).toBeTypeOf("function");
  });

  it("offers no reload when session storage cannot be read", async () => {
    build("aaaa");
    server("bbbb");
    const router = start("/statistics");
    vi.stubGlobal("sessionStorage", blocked({ read: true }));
    const result = await router.loadScreen(failing);
    expect(!result.ok && result.reload).toBeNull();
  });

  it("reloads nothing when the reload cannot be marked, so it cannot loop", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    const router = start("/statistics");
    vi.stubGlobal("sessionStorage", blocked({ read: false }));
    const result = await router.loadScreen(failing);
    const reload = result.ok ? null : result.reload;
    expect(reload).toBeTypeOf("function");
    await expect(reload?.()).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });

  it("saves the reader's place in the entry before it reloads", async () => {
    build("aaaa");
    server("bbbb");
    reloads();
    const router = start("/statistics");
    expect(history.state).not.toHaveProperty("scroll");
    const result = await router.loadScreen(failing);
    await (result.ok ? null : result.reload)?.();
    expect(history.state).toMatchObject({ scroll: window.scrollY, focus: null });
  });

  it("asks the guards with this address, then confirmLeave with none, before it reloads", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    const asked: string[] = [];
    const router = start("/statistics?range=6h#top", (to) => {
      asked.push(`leave ${to === undefined ? "anywhere" : to.href}`);
      return Promise.resolve(true);
    });
    router.guard((to) => {
      asked.push(`guard ${to.pathname}${to.search}`);
      return true;
    }, lifetime.signal);
    const result = await router.loadScreen(failing);
    await expect((result.ok ? null : result.reload)?.()).resolves.toBe(true);
    expect(asked).toEqual(["guard /statistics?range=6h", "leave anywhere"]);
    expect(go).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("reloads nothing when confirmLeave stays for this address but refuses to leave the page", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    // ui's leavePage skips a form whose within holds `to`, and asks every form with no `to`.
    const router = start("/statistics", (to) => Promise.resolve(to?.pathname === "/statistics"));
    const result = await router.loadScreen(failing);
    await expect((result.ok ? null : result.reload)?.()).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });

  it("stays, keeping the offer, when a guard refuses the reload", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    const router = start("/statistics", () => Promise.resolve(false));
    const result = await router.loadScreen(failing);
    const reload = result.ok ? null : result.reload;
    await expect(reload?.()).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(`${MARKER}/statistics`)).toBeNull();
    const again = await router.loadScreen(failing);
    expect(!again.ok && again.reload).toBeTypeOf("function");
  });

  it("rejects the reload with a guard's error and reloads nothing", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    const router = start("/statistics");
    const error = new Error("guard broke");
    router.guard(() => {
      throw error;
    }, lifetime.signal);
    const result = await router.loadScreen(failing);
    await expect((result.ok ? null : result.reload)?.()).rejects.toBe(error);
    expect(go).not.toHaveBeenCalled();
  });

  it("reloads nothing once the router has ended, nor when it ends during the question", async () => {
    build("aaaa");
    server("bbbb");
    const go = reloads();
    let answer!: (yes: boolean) => void;
    const router = start("/statistics", () => new Promise((r) => (answer = r)));
    const result = await router.loadScreen(failing);
    const reload = result.ok ? null : result.reload;
    const pending = reload?.();
    lifetime.abort();
    answer(true);
    await expect(pending).resolves.toBe(false);
    await expect(reload?.()).resolves.toBe(false);
    expect(go).not.toHaveBeenCalled();
  });
});
