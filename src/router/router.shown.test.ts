import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { grelot } from "./test-helpers/fixtures.js";
import { attributeWrites } from "../test-helpers/writes.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];

const messages = (conversation: number | null) => ({
  name: "messages" as const,
  params: { conversation },
  query: { show: "all" as const },
});

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const state = () => history.state as { scroll?: unknown; focus?: unknown } | null;

async function back(): Promise<void> {
  const p = new Promise<void>((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
  history.back();
  await p;
}

function screen(html: string): HTMLElement {
  const root = document.createElement("main");
  root.innerHTML = html;
  document.body.append(root);
  return root;
}

function link(href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.setAttribute("href", href);
  a.textContent = href;
  document.body.append(a);
  return a;
}

const testPage = location.href;
const testTitle = document.title;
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
  window.scrollTo(0, 0);
});

afterAll(() => {
  history.replaceState(null, "", testPage);
  document.title = testTitle;
});

describe("shown", () => {
  it("marks a link to an address no route answers only when its query matches too", () => {
    const router = start("/old?a=1");
    const same = link("/old?a=1");
    const other = link("/old?b=2");

    router.shown({ root: screen("<h1>Gone</h1>"), title: "Gone" });

    expect(same.getAttribute("aria-current")).toBe("page");
    expect(other.hasAttribute("aria-current")).toBe(false);
  });

  it("sets the title and marks every link to this page, canonical or not", async () => {
    const router = start("/messages/1");
    const own = link("/messages/1");
    const spelled = link("/messages/1?show=all");
    const other = link("/messages/2");
    other.setAttribute("aria-current", "page");
    const outside = link("https://example.org/messages/1");
    const root = screen("<h1>One</h1>");

    router.shown({ root, title: "One" });

    expect(document.title).toBe("One");
    expect(own.getAttribute("aria-current")).toBe("page");
    expect(spelled.getAttribute("aria-current")).toBe("page");
    expect(other.hasAttribute("aria-current")).toBe(false);
    expect(outside.hasAttribute("aria-current")).toBe(false);

    await router.go(messages(2));
    router.shown({ root, title: "Two" });
    expect(own.hasAttribute("aria-current")).toBe(false);
    expect(other.getAttribute("aria-current")).toBe("page");
  });

  it("rewrites no link's aria-current when the page shows again", async () => {
    const router = start("/messages/1");
    const own = link("/messages/1");
    const spelled = link("/messages/1?show=all");
    const other = link("/messages/2");
    const root = screen("<h1>One</h1>");
    router.shown({ root, title: "One" });

    expect(
      await attributeWrites(document.body, () => router.shown({ root, title: "One" })),
    ).toEqual([]);
    const moved = await attributeWrites(document.body, async () => {
      await router.go(messages(2));
      router.shown({ root, title: "Two" });
    });
    expect(moved.filter((w) => w.startsWith("a "))).toEqual([
      'a aria-current: "page"',
      'a aria-current: "page"',
      "a aria-current: null",
    ]);
    expect([own, spelled, other].map((a) => a.getAttribute("aria-current"))).toEqual([
      null,
      null,
      "page",
    ]);
  });

  it("marks an image map's area to this page too", async () => {
    const router = start("/messages/1");
    const map = document.createElement("map");
    const own = document.createElement("area");
    own.setAttribute("href", "/messages/1");
    const other = document.createElement("area");
    other.setAttribute("href", "/messages/2");
    map.append(own, other);
    document.body.append(map);

    router.shown({ root: screen("<h1>One</h1>"), title: "One" });
    expect(own.getAttribute("aria-current")).toBe("page");
    expect(other.hasAttribute("aria-current")).toBe(false);

    await router.go(messages(2));
    router.shown({ root: screen("<h1>Two</h1>"), title: "Two" });
    expect(own.hasAttribute("aria-current")).toBe(false);
    expect(other.getAttribute("aria-current")).toBe("page");
  });

  it("marks an SVG link to this page too", async () => {
    const router = start("/messages/1");
    const holder = document.createElement("div");
    holder.innerHTML = '<svg><a href="/messages/1"></a><a href="/messages/2"></a></svg>';
    document.body.append(holder);
    const [own, other] = holder.querySelectorAll("a");

    router.shown({ root: screen("<h1>One</h1>"), title: "One" });
    expect(own?.getAttribute("aria-current")).toBe("page");
    expect(other?.hasAttribute("aria-current")).toBe(false);

    await router.go(messages(2));
    router.shown({ root: screen("<h1>Two</h1>"), title: "Two" });
    expect(own?.hasAttribute("aria-current")).toBe(false);
    expect(other?.getAttribute("aria-current")).toBe("page");
  });

  it("leaves focus alone on load and moves it to root's h1 after a move", async () => {
    const router = start("/messages");
    const root = screen("<h1>Messages</h1>");
    const h1 = root.querySelector("h1");

    router.shown({ root, title: "Messages" });
    expect(document.activeElement).toBe(document.body);

    await router.go(messages(4));
    router.shown({ root, title: "Four" });
    expect(document.activeElement).toBe(h1);
    expect(h1?.getAttribute("tabindex")).toBe("-1");
  });

  it("focuses root itself when it holds no h1, and keeps a tabindex already set", async () => {
    const router = start("/messages");
    const root = screen("<p>empty</p>");
    root.setAttribute("tabindex", "0");

    await router.go(messages(5));
    router.shown({ root, title: "Five" });

    expect(document.activeElement).toBe(root);
    expect(root.getAttribute("tabindex")).toBe("0");
  });

  it("moves focus to the fragment's heading, or the first heading inside it", async () => {
    const router = start("/messages");
    const root = screen(
      '<h1>Thread</h1><section id="m7"><p>x</p><h2>Seven</h2></section><h3 id="m8">Eight</h3>',
    );

    await router.go(messages(3), { hash: "m7" });
    router.shown({ root, title: "Three" });
    expect(document.activeElement).toBe(root.querySelector("h2"));
    expect(root.querySelector("h2")?.getAttribute("tabindex")).toBe("-1");

    await router.go(messages(9), { hash: "m8" });
    router.shown({ root, title: "Nine" });
    expect(document.activeElement).toBe(root.querySelector("#m8"));
  });

  it("falls back to the h1 for a fragment the page does not hold or cannot decode", async () => {
    const router = start("/messages");
    const root = screen("<h1>Thread</h1>");

    await router.go(messages(3), { hash: "gone" });
    router.shown({ root, title: "Three" });
    expect(document.activeElement).toBe(root.querySelector("h1"));

    (document.activeElement as HTMLElement).blur();
    await router.go(messages(4), { hash: "%zz" });
    router.shown({ root, title: "Four" });
    expect(document.activeElement).toBe(root.querySelector("h1"));
  });

  it("scrolls a new entry to the top", async () => {
    const router = start("/messages");
    const root = screen('<h1>Tall</h1><div style="height: 5000px"></div>');
    window.scrollTo(0, 900);

    await router.go(messages(6));
    router.shown({ root, title: "Six" });

    expect(window.scrollY).toBe(0);
  });
});

describe("saved scroll and focus", () => {
  it("restores the focused link and the scroll of the entry Back returns to", async () => {
    const router = start("/messages");
    const root = screen('<h1>List</h1><div style="height: 5000px"></div>');
    const agent = link("/agents/bob");
    agent.focus();
    window.scrollTo(0, 1200);

    await router.go(messages(2));
    expect(router.current.value.scroll).toBeNull();
    agent.blur();
    window.scrollTo(0, 0);
    await frame();
    await frame();

    await back();
    expect(router.current.value.scroll).toEqual({ x: 0, y: 1200 });
    expect(router.current.value.focus).toBe("/agents/bob");

    router.shown({ root, title: "List" });
    expect(document.activeElement).toBe(agent);
    expect(window.scrollY).toBe(1200);
  });

  it("restores both scroll coordinates of the entry Back returns to", async () => {
    const router = start("/messages");
    const root = screen('<h1>Wide</h1><div style="width: 5000px; height: 5000px"></div>');
    window.scrollTo(600, 1200);

    await router.go(messages(2));
    window.scrollTo(0, 0);
    await frame();
    await frame();
    await back();

    expect(router.current.value.scroll).toEqual({ x: 600, y: 1200 });
    router.shown({ root, title: "Wide" });
    expect(window.scrollX).toBe(600);
    expect(window.scrollY).toBe(1200);
  });

  it("reads the saved scroll on a reload of the entry", async () => {
    const router = start("/messages");
    screen('<div style="height: 5000px"></div>');
    window.scrollTo(0, 700);
    await router.go(messages(2));
    await back();
    lifetime.abort();

    lifetime = new AbortController();
    const reloaded = startRouter({ routes: grelot, signal: lifetime.signal });

    expect(reloaded.current.value.cause).toBe("load");
    expect(reloaded.current.value.scroll).toEqual({ x: 0, y: 700 });
  });

  it("forgets the saved place when the entry is replaced by another page", async () => {
    const router = start("/messages");
    screen('<div style="height: 5000px"></div>');
    window.scrollTo(0, 800);
    await router.go(messages(2));
    await back();

    await router.go(messages(3), { replace: true });

    expect(state()?.scroll).toBeNull();
    expect(router.current.value.scroll).toBeNull();
  });
});

const threads = {
  name: "messages" as const,
  params: { conversation: null },
  query: { show: "threads" as const },
};

describe("shown in place", () => {
  it.each([
    ["replace", true],
    ["push", false],
  ])("keeps focus on the pressed control and the scroll after a %s", async (_, replace) => {
    const router = start("/messages");
    const root = screen(
      '<h1>Messages</h1><button>Threads</button><div style="height: 5000px"></div>',
    );
    const filter = root.querySelector("button");
    window.scrollTo(0, 900);
    filter?.focus({ preventScroll: true });

    await router.go(threads, { replace });
    router.shown({ root, title: "Threads", inPlace: true });

    expect(document.title).toBe("Threads");
    expect(document.activeElement).toBe(filter);
    expect(window.scrollY).toBe(900);
  });

  it("gives back a saved scroll on Back and moves focus nowhere else", async () => {
    const router = start("/messages");
    const root = screen(
      '<h1>Messages</h1><button>Threads</button><div style="height: 5000px"></div>',
    );
    const filter = root.querySelector("button");
    window.scrollTo(0, 800);
    await router.go(threads);
    window.scrollTo(0, 0);
    filter?.focus();
    await frame();
    await frame();

    await back();
    router.shown({ root, title: "Messages", inPlace: true });

    expect(document.activeElement).toBe(filter);
    expect(window.scrollY).toBe(800);
  });

  it("gives back the saved focused link on Back", async () => {
    const router = start("/messages");
    const root = screen('<h1>Messages</h1><div style="height: 5000px"></div>');
    const agent = link("/agents/bob");
    agent.focus();
    await router.go(threads);
    agent.blur();
    await frame();
    await frame();

    await back();
    router.shown({ root, title: "Messages", inPlace: true });

    expect(document.activeElement).toBe(agent);
  });
});

describe("the write throttle", () => {
  it("writes the first move at once, and moves within 250 ms share one write at its end", () => {
    start("/messages");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const writes = vi.spyOn(history, "replaceState");
    const a = link("/agents/ann");
    const b = link("/agents/bob");

    a.focus();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(state()?.focus).toBe("/agents/ann");

    vi.advanceTimersByTime(100);
    b.focus();
    a.focus();
    b.focus();
    expect(writes).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(149);
    expect(writes).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(state()?.focus).toBe("/agents/bob");

    vi.advanceTimersByTime(250);
    a.focus();
    expect(writes).toHaveBeenCalledTimes(3);
    expect(state()?.focus).toBe("/agents/ann");
  });

  it("writes nothing into an entry the browser reached before popstate did", async () => {
    const router = start("/messages");
    await router.go(messages(2));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const a = link("/agents/ann");
    const b = link("/agents/bob");
    a.focus();
    b.focus();

    // WebKit can run the pending write after a traversal changed the live entry and before its popstate.
    history.pushState({ outside: true }, "", "/agents/ann");
    vi.advanceTimersByTime(300);

    expect(history.state).toEqual({ outside: true });
  });

  it("drops a pending write when Back leaves the entry", async () => {
    const router = start("/messages");
    await router.go(messages(2));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const a = link("/agents/ann");
    const b = link("/agents/bob");
    a.focus();
    b.focus();
    expect(vi.getTimerCount()).toBe(1);

    await back();

    expect(vi.getTimerCount()).toBe(0);
    expect(router.current.value.route).toEqual(messages(null));
    vi.advanceTimersByTime(300);
    a.blur();
    const p = new Promise<void>((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
    history.forward();
    await p;
    expect(router.current.value.focus).toBe("/agents/ann");
  });

  it("keeps a held Tab key under WebKit's 100 state writes in 10 s", () => {
    start("/messages");
    const links = Array.from({ length: 150 }, (_, i) => link(`/agents/a${String(i)}`));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const writes = vi.spyOn(history, "replaceState");

    for (const a of links) {
      a.focus();
      vi.advanceTimersByTime(2);
    }
    vi.advanceTimersByTime(300);

    expect(writes.mock.calls.length).toBeLessThan(10);
    expect(state()?.focus).toBe("/agents/a149");
  });
});
