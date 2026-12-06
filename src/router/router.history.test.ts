import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { codec, defineRoutes, query, startRouter } from "./index.js";
import type { Router } from "./index.js";
import { markEntry } from "./test-helpers/entry.js";
import { grelot, seadex } from "./test-helpers/fixtures.js";
import { catchLoads } from "./test-helpers/loads.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];

const messages = (conversation: number | null, show: "all" | "threads" | "direct" = "all") => ({
  name: "messages" as const,
  params: { conversation },
  query: { show },
});

const entry = (id: number, tab: "overview" | "releases" | "files" = "overview") => ({
  name: "entry" as const,
  params: { id },
  query: { tab, grab: null },
});

const address = () => location.pathname + location.search + location.hash;
const idx = (): unknown => (history.state as { idx?: unknown } | null)?.idx;

/** Resolves after the next popstate, once the router's own listener has run. */
function popped(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
}

async function back(): Promise<void> {
  const p = popped();
  history.back();
  await p;
}

async function forward(): Promise<void> {
  const p = popped();
  history.forward();
  await p;
}

const testPage = location.href;
let lifetime: AbortController;

function start(at: string): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal });
}

beforeEach(() => {
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
});

afterAll(() => {
  history.replaceState(null, "", testPage);
});

describe("startRouter on load", () => {
  it("reads the address into current, with cause load and its fragment", () => {
    const router = start("/messages/42?show=threads#m7");

    expect(router.current.value).toEqual({
      route: messages(42, "threads"),
      dropped: [],
      cause: "load",
      scroll: null,
      focus: null,
      hash: "#m7",
    });
    expect(address()).toBe("/messages/42?show=threads#m7");
  });

  it("replaces an address with an invalid query by the canonical one, in the same entry", () => {
    history.pushState(null, "", "/library/7?tab=bogus&x=1#files");
    const stayed = markEntry();

    const router = startRouter({ routes: seadex, signal: lifetime.signal });

    expect(address()).toBe("/library/7#files");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(entry(7));
    expect(router.current.value.dropped).toEqual(["tab=bogus", "x=1"]);
  });

  it("keeps the query of an address no route answers", () => {
    history.pushState(null, "", "/nowhere?x=1#top");
    const stayed = markEntry();

    const router = startRouter({ routes: grelot, signal: lifetime.signal });

    expect(address()).toBe("/nowhere?x=1#top");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual({
      name: "not-found",
      path: "/nowhere",
      search: "?x=1",
    });
  });

  it("replaces an address that spells out a fallback", () => {
    history.pushState(null, "", "/messages?show=all");
    const stayed = markEntry();

    startRouter({ routes: grelot, signal: lifetime.signal });

    expect(address()).toBe("/messages");
    expect(stayed()).toBe(true);
  });

  it("stamps a new entry with index 0, and a later start on the same entry keeps its index", async () => {
    start("/messages");
    expect(idx()).toBe(0);

    const first = startRouter({ routes: grelot, signal: lifetime.signal });
    await first.go(messages(1));
    await first.go(messages(2));
    expect(idx()).toBe(2);
    lifetime.abort();

    lifetime = new AbortController();
    const reloaded = startRouter({ routes: grelot, signal: lifetime.signal });
    expect(idx()).toBe(2);
    await reloaded.go(messages(3));
    expect(idx()).toBe(3);

    await back();
    expect(idx()).toBe(2);
    expect(reloaded.current.value.route).toEqual(messages(2));
  });
});

describe("go", () => {
  it("pushes the route's canonical address as a new entry", async () => {
    const router = start("/messages");

    await expect(router.go(messages(3, "all"))).resolves.toBe(true);

    expect(address()).toBe("/messages/3");
    expect(idx()).toBe(1);
    expect(router.current.value).toEqual({
      route: messages(3),
      dropped: [],
      cause: "push",
      scroll: null,
      focus: null,
      hash: "",
    });
    await back();
    expect(address()).toBe("/messages");
  });

  it("carries a fragment given with or without its #", async () => {
    const router = start("/messages");

    await router.go(messages(3), { hash: "m7" });
    expect(address()).toBe("/messages/3#m7");
    expect(router.current.value.hash).toBe("#m7");

    await router.go(messages(4), { hash: "#m8" });
    expect(address()).toBe("/messages/4#m8");
    expect(router.current.value.hash).toBe("#m8");
  });

  it("does nothing for a push to the current address", async () => {
    const router = start("/messages/3?show=direct#m7");
    const before = router.current.value;
    const stayed = markEntry();

    await expect(router.go(messages(3, "direct"), { hash: "m7" })).resolves.toBe(true);

    expect(stayed()).toBe(true);
    expect(router.current.value).toBe(before);
    expect(idx()).toBe(0);
  });

  it("pushes the same route when the fragment differs", async () => {
    const router = start("/messages/3#m7");
    const left = markEntry();

    await router.go(messages(3));

    expect(address()).toBe("/messages/3");
    expect(left()).toBe(false);
    await back();
    expect(left()).toBe(true);
  });

  it("does nothing for a replace with the current address", async () => {
    const router = start("/messages/3");
    const before = router.current.value;

    await expect(router.go(messages(3), { replace: true })).resolves.toBe(true);

    expect(router.current.value).toBe(before);
  });

  it("replaces the current entry, keeping its index", async () => {
    const router = start("/messages");
    await router.go(messages(3));
    const stayed = markEntry();

    await expect(router.go(messages(3, "threads"), { replace: true })).resolves.toBe(true);

    expect(address()).toBe("/messages/3?show=threads");
    expect(stayed()).toBe(true);
    expect(idx()).toBe(1);
    expect(router.current.value.cause).toBe("replace");
    expect(router.current.value.route).toEqual(messages(3, "threads"));
  });
});

describe("the addresses go writes", () => {
  it("writes on this origin under a base element that names another", async () => {
    const router = start("/messages/1");
    const base = document.createElement("base");
    base.href = "https://example.com/assets/";
    document.head.append(base);
    try {
      await expect(router.go(messages(2))).resolves.toBe(true);
    } finally {
      base.remove();
    }

    expect(address()).toBe("/messages/2");
  });

  it("rejects a route whose href names another origin, writing nothing", async () => {
    history.pushState(null, "", "/messages/1");
    const routes = {
      ...grelot,
      href: (r: GrelotRoute) => (r.name === "agent" ? "//example.com/x" : grelot.href(r)),
    };
    const router = startRouter({ routes, signal: lifetime.signal });
    const stayed = markEntry();

    await expect(router.go({ name: "agent", params: { name: "ops" }, query: {} })).rejects.toThrow(
      TypeError,
    );
    expect(stayed()).toBe(true);
    expect(address()).toBe("/messages/1");
  });

  it("reads a fragment as the browser spells it, so the same move twice writes once", async () => {
    const router = start("/messages/1");
    await router.go(messages(2), { hash: "a b" });
    const stayed = markEntry();

    await router.go(messages(2), { hash: "a b" });

    expect(stayed()).toBe(true);
    expect(router.current.value.hash).toBe(location.hash);
  });
});

describe("go to a document route", () => {
  const signIn = (next: string | null) => ({
    name: "sign-in" as const,
    params: {},
    query: { next },
  });

  it("loads it in full, adding no entry and leaving current alone", async () => {
    const router = start("/messages/1");
    const stayed = markEntry();
    const caught = catchLoads();
    window.scrollTo(0, 0);

    const moved = router.go(signIn("/messages/1"), { hash: "form" });
    caught.stop();

    await expect(moved).resolves.toBe(true);
    expect(caught.loads).toEqual(["push /sign-in?next=%2Fmessages%2F1#form"]);
    expect(address()).toBe("/messages/1");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
    expect(router.current.value.cause).toBe("load");
    expect((history.state as { scroll?: unknown }).scroll).toEqual({ x: 0, y: 0 });
  });

  it("replaces the page in full with replace", async () => {
    const router = start("/messages/1");
    const caught = catchLoads();

    const moved = router.go({ name: "setup", params: {}, query: {} }, { replace: true });
    caught.stop();

    await expect(moved).resolves.toBe(true);
    expect(caught.loads).toEqual(["replace /setup"]);
    expect(router.current.value.route).toEqual(messages(1));
  });
});

describe("Back and Forward", () => {
  it("restore each entry's route, with cause pop and its fragment", async () => {
    const router = start("/messages");
    await router.go(messages(3), { hash: "m7" });
    await router.go({ name: "settings", params: { section: "history" }, query: {} });

    await back();
    expect(router.current.value).toEqual({
      route: messages(3),
      dropped: [],
      cause: "pop",
      scroll: { x: 0, y: 0 },
      focus: null,
      hash: "#m7",
    });
    expect(idx()).toBe(1);

    await back();
    expect(router.current.value.route).toEqual(messages(null));
    expect(idx()).toBe(0);

    await forward();
    await forward();
    expect(router.current.value.route).toEqual({
      name: "settings",
      params: { section: "history" },
      query: {},
    });
    expect(router.current.value.cause).toBe("pop");
    expect(idx()).toBe(2);
  });

  it("replace an entry holding an invalid query with the canonical address", async () => {
    history.pushState(null, "", "/library/7");
    const router = startRouter({ routes: seadex, signal: lifetime.signal });
    history.pushState({ idx: 1 }, "", "/library/7?tab=bogus");
    await router.go({ name: "activity", params: {}, query: { kind: null, entry: null } });
    const ahead = markEntry();

    await back();

    expect(address()).toBe("/library/7");
    expect(idx()).toBe(1);
    expect(router.current.value.route).toEqual(entry(7));
    expect(router.current.value.dropped).toEqual(["tab=bogus"]);
    await forward();
    expect(ahead()).toBe(true);
  });
});

describe("a fragment on an address no route answers", () => {
  it("numbers the browser's fragment entry as the next one, with cause push", async () => {
    const router = start("/nowhere?x=1");
    const changed = new Promise<void>((resolve) => {
      window.addEventListener("hashchange", () => resolve(), { once: true });
    });

    location.hash = "m1";
    await changed;

    expect(address()).toBe("/nowhere?x=1#m1");
    expect(idx()).toBe(1);
    expect(router.current.value.cause).toBe("push");
    expect(router.current.value.hash).toBe("#m1");
  });
});

describe("a write the page cancels or that fails", () => {
  it("resolves false and publishes nothing when a navigate listener cancels the push", async () => {
    const router = start("/messages");
    const first = idx() as number;
    const nav = (globalThis as unknown as { readonly navigation: EventTarget }).navigation;
    const cancel = (e: Event) => e.preventDefault();
    nav.addEventListener("navigate", cancel);

    const moved = router.go(messages(3));
    const replaced = router.go(messages(4), { replace: true });
    nav.removeEventListener("navigate", cancel);

    await expect(moved).resolves.toBe(false);
    await expect(replaced).resolves.toBe(false);
    expect(address()).toBe("/messages");
    expect(router.current.value.route).toEqual(messages(null));
    await router.go(messages(3));
    expect(idx()).toBe(first + 1);
  });

  it("rejects go when the push throws, and numbers the next push from the entry it left", async () => {
    const router = start("/messages");
    const first = idx() as number;
    const fault = new DOMException("too many writes", "SecurityError");
    const push = vi.spyOn(history, "pushState").mockImplementation(() => {
      throw fault;
    });

    await expect(router.go(messages(3))).rejects.toBe(fault);
    push.mockRestore();
    expect(router.current.value.route).toEqual(messages(null));

    await router.go(messages(3));
    expect(idx()).toBe(first + 1);
  });
});

describe("a canonical address another route answers", () => {
  const shadowed = defineRoutes({
    settings: { path: "/settings" },
    login: { path: "/login", document: true },
    item: {
      path: "/:group/:id?",
      params: { group: codec.text(), id: codec.int() },
      query: { q: query(codec.text()) },
      invalid: "drop",
    },
  });
  const settings = { name: "settings", params: {}, query: {} };

  it("shows the route the canonical address reads as on load, keeping what was dropped", () => {
    history.pushState(null, "", "/settings/bad?q=1");
    const router = startRouter({ routes: shadowed, signal: lifetime.signal });

    expect(address()).toBe("/settings");
    expect(router.current.value.route).toEqual(settings);
    expect(router.current.value.dropped).toEqual(["id bad", "q=1"]);
  });

  it("shows it on Back and on a click too", async () => {
    history.pushState(null, "", "/settings");
    const router = startRouter({ routes: shadowed, signal: lifetime.signal });
    history.pushState({ idx: 1 }, "", "/settings/bad?q=1");
    await router.go({ name: "item", params: { group: "a", id: 1 }, query: { q: null } });

    await back();
    expect(address()).toBe("/settings");
    expect(router.current.value.route).toEqual(settings);
    expect(router.current.value.dropped).toEqual(["id bad", "q=1"]);

    const a = document.createElement("a");
    a.href = "/settings/worse?q=1";
    document.body.append(a);
    await router.go({ name: "item", params: { group: "a", id: 1 }, query: { q: null } });
    a.click();
    a.remove();
    expect(address()).toBe("/settings");
    expect(router.current.value.route).toEqual(settings);
    expect(router.current.value.dropped).toEqual(["id worse", "q=1"]);
  });

  it("writes the address of the route shown when go names a shadowed one", async () => {
    history.pushState(null, "", "/settings");
    const router = startRouter({ routes: shadowed, signal: lifetime.signal });
    await router.go({ name: "item", params: { group: "a", id: 1 }, query: { q: null } });

    await router.go({ name: "item", params: { group: "settings", id: null }, query: { q: "1" } });
    expect(address()).toBe("/settings");
    expect(router.current.value.route).toEqual(settings);
    expect(router.current.value.dropped).toEqual(["q=1"]);
  });

  it("loads a document route in full when the canonical address is one", () => {
    history.pushState(null, "", "/login/bad");
    const caught = catchLoads();
    startRouter({ routes: shadowed, signal: lifetime.signal });
    caught.stop();

    expect(caught.loads).toEqual(["replace /login"]);
  });
});

describe("lifetime", () => {
  it("writes nothing when started with a signal already aborted", () => {
    history.pushState(null, "", "/messages?show=all");
    history.scrollRestoration = "auto";

    startRouter({ routes: grelot, signal: AbortSignal.abort() });

    expect(address()).toBe("/messages?show=all");
    expect(history.state).toBeNull();
    expect(history.scrollRestoration).toBe("auto");
  });

  it("gives scroll restoration back to the browser once aborted", () => {
    history.scrollRestoration = "auto";
    start("/messages");
    expect(history.scrollRestoration).toBe("manual");

    lifetime.abort();
    expect(history.scrollRestoration).toBe("auto");
  });

  it("stops reading Back once aborted, and go then writes nothing", async () => {
    const router = start("/messages");
    await router.go(messages(3));
    lifetime.abort();
    const before = router.current.value;

    await back();
    expect(router.current.value).toBe(before);

    const stayed = markEntry();
    await expect(router.go(messages(9))).resolves.toBe(false);
    expect(stayed()).toBe(true);
    expect(address()).toBe("/messages");
  });
});
