import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { markEntry } from "./test-helpers/entry.js";
import { grelot, seadex } from "./test-helpers/fixtures.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];

const messages = (conversation: number | null) => ({
  name: "messages" as const,
  params: { conversation },
  query: { show: "all" as const },
});

const address = () => location.pathname + location.search + location.hash;

const testPage = location.href;
let lifetime: AbortController;

function start(at: string): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal });
}

function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = href;
  for (const [k, v] of Object.entries(attrs)) {
    a.setAttribute(k, v);
  }
  document.body.append(a);
  return a;
}

interface Clicked {
  /** Whether the router called preventDefault. */
  readonly taken: boolean;
  /** Whether the click bubbled past the router to the window. */
  readonly reached: boolean;
}

/**
 * Dispatches a click and cancels it at the window, after the router's
 * document listener has decided, so a click the router leaves alone does not
 * navigate the test page.
 */
function click(target: Element, init: MouseEventInit = {}): Clicked {
  let seen: boolean | null = null;
  const stop = (e: Event) => {
    seen = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener("click", stop, { once: true });
  target.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, ...init }),
  );
  window.removeEventListener("click", stop);
  return { taken: seen === true, reached: seen !== null };
}

/**
 * Runs run as on a top-level page, whose parent is itself. The tests run in a
 * frame, and window.parent is replaceable where window.top is not.
 */
function atTop<T>(run: () => T): T {
  const parent = Object.getOwnPropertyDescriptor(window, "parent");
  Object.defineProperty(window, "parent", { configurable: true, get: () => window });
  try {
    return run();
  } finally {
    if (parent === undefined) {
      Reflect.deleteProperty(window, "parent");
    } else {
      Object.defineProperty(window, "parent", parent);
    }
  }
}

function hashchanged(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("hashchange", () => resolve(), { once: true });
  });
}

async function back(): Promise<void> {
  const p = new Promise<void>((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
  history.back();
  await p;
}

beforeEach(() => {
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  document.body.replaceChildren();
});

afterAll(() => {
  history.replaceState(null, "", testPage);
});

describe("link capture", () => {
  it("takes a same-origin link to a route, pushes it, and lets the click bubble on", async () => {
    const router = start("/messages");
    const left = markEntry();

    expect(click(link("/messages/5"))).toEqual({ taken: true, reached: true });

    expect(address()).toBe("/messages/5");
    expect(left()).toBe(false);
    expect(router.current.value.route).toEqual(messages(5));
    expect(router.current.value.cause).toBe("push");
    await back();
    expect(left()).toBe(true);
  });

  it("finds the link from a nested icon", () => {
    start("/messages");
    const a = link("/messages/6");
    a.innerHTML = '<svg viewBox="0 0 1 1"><path d="M0 0h1v1z"></path></svg>';

    expect(click(a.querySelector("path") ?? a).taken).toBe(true);
    expect(address()).toBe("/messages/6");
  });

  it("takes an area of an image map", () => {
    start("/messages");
    const map = document.createElement("map");
    map.name = "m";
    const area = document.createElement("area");
    area.href = "/messages/9";
    area.shape = "default";
    map.append(area);
    document.body.append(map);

    expect(click(area).taken).toBe(true);
    expect(address()).toBe("/messages/9");
  });

  it("takes an SVG link to a route", () => {
    start("/messages");
    const holder = document.createElement("div");
    holder.innerHTML =
      '<svg viewBox="0 0 1 1"><a href="/messages/10"><rect width="1" height="1"></rect></a></svg>';
    document.body.append(holder);

    expect(click(holder.querySelector("rect") ?? holder).taken).toBe(true);
    expect(address()).toBe("/messages/10");
  });

  it("leaves a link to the browser when the page's base element names another target", () => {
    start("/messages");
    const base = document.createElement("base");
    base.target = "_blank";
    document.head.append(base);
    try {
      expect(click(link("/messages/5")).taken).toBe(false);
      expect(click(link("/messages/5", { target: "_self" })).taken).toBe(true);
    } finally {
      base.remove();
    }
  });

  it.each(["_top", "_TOP", "_parent"])(
    "takes a link the base element targets at %s on a top-level page",
    (target) => {
      start("/messages");
      const base = document.createElement("base");
      base.target = target;
      document.head.append(base);
      try {
        expect(atTop(() => click(link("/messages/5")).taken)).toBe(true);
        expect(address()).toBe("/messages/5");
      } finally {
        base.remove();
      }
    },
  );

  it("leaves a link the base element targets at _top to the browser inside a frame", () => {
    start("/messages");
    const base = document.createElement("base");
    base.target = "_top";
    document.head.append(base);
    try {
      expect(click(link("/messages/5")).taken).toBe(false);
    } finally {
      base.remove();
    }
  });

  it("leaves a link whose own target overrides the base element's _top", () => {
    start("/messages");
    const base = document.createElement("base");
    base.target = "_top";
    document.head.append(base);
    try {
      expect(atTop(() => click(link("/messages/5", { target: "_blank" })).taken)).toBe(false);
      expect(address()).toBe("/messages");
    } finally {
      base.remove();
    }
  });

  it("takes a link targeting this window by its name, matched case for case", () => {
    start("/messages");
    expect(window.name).not.toBe("");

    expect(click(link("/messages/5", { target: window.name.toUpperCase() })).taken).toBe(false);
    expect(click(link("/messages/5", { target: window.name })).taken).toBe(true);
    expect(address()).toBe("/messages/5");
  });

  it("leaves to the browser an empty target engines read differently under the base element's _blank", () => {
    start("/messages");
    const base = document.createElement("base");
    base.target = "_blank";
    document.head.append(base);
    try {
      expect(click(link("/messages/5", { target: "" })).taken).toBe(false);
      expect(address()).toBe("/messages");
    } finally {
      base.remove();
    }
  });

  it.each(["new", "replace"])("leaves to the browser an SVG link with xlink:show=%s", (show) => {
    start("/messages");
    const holder = document.createElement("div");
    holder.innerHTML =
      '<svg viewBox="0 0 1 1"><a href="/messages/10"><rect width="1" height="1"></rect></a></svg>';
    holder.querySelector("a")?.setAttributeNS("http://www.w3.org/1999/xlink", "xlink:show", show);
    document.body.append(holder);

    expect(click(holder.querySelector("rect") ?? holder).taken).toBe(false);
    expect(address()).toBe("/messages");
  });

  it.each(["noopener", "NoReferrer"])(
    "leaves to the browser a link naming this window with rel=%s",
    (rel) => {
      start("/messages");

      expect(click(link("/messages/5", { target: window.name, rel })).taken).toBe(false);
      expect(address()).toBe("/messages");
    },
  );

  it("reads a target with a newline and a < as _blank, as HTML does", () => {
    start("/messages");
    const name = window.name;
    window.name = "a\n<b";
    try {
      expect(click(link("/messages/5", { target: "a\n<b" })).taken).toBe(false);
      expect(address()).toBe("/messages");
    } finally {
      window.name = name;
    }
  });

  it("finds a link inside an open shadow root", () => {
    start("/messages");
    const host = document.createElement("div");
    document.body.append(host);
    const a = document.createElement("a");
    a.href = "/messages/8";
    host.attachShadow({ mode: "open" }).append(a);

    expect(click(a).taken).toBe(true);
    expect(address()).toBe("/messages/8");
  });

  it.each(["_self", "_SELF"])("takes a link with target %s", (target) => {
    start("/messages");

    expect(click(link("/messages/7", { target })).taken).toBe(true);
    expect(address()).toBe("/messages/7");
  });

  it("finds the link around an icon slotted into a shadow root's link", () => {
    start("/messages");
    const host = document.createElement("div");
    const icon = document.createElement("span");
    icon.textContent = "icon";
    host.append(icon);
    document.body.append(host);
    const a = document.createElement("a");
    a.href = "/messages/11";
    a.append(document.createElement("slot"));
    host.attachShadow({ mode: "open" }).append(a);

    expect(click(icon).taken).toBe(true);
    expect(address()).toBe("/messages/11");
  });

  it("takes an SVG link that names its address with xlink:href", () => {
    start("/messages");
    const holder = document.createElement("div");
    holder.innerHTML =
      '<svg viewBox="0 0 1 1"><a xlink:href="/messages/12"><rect width="1" height="1"></rect></a></svg>';
    document.body.append(holder);

    expect(click(holder.querySelector("rect") ?? holder).taken).toBe(true);
    expect(address()).toBe("/messages/12");
  });

  it("leaves a checkbox inside a link to the browser", () => {
    start("/messages");
    const box = document.createElement("input");
    box.type = "checkbox";
    link("/messages/5").append(box);

    expect(click(box).taken).toBe(false);
    expect(address()).toBe("/messages");
  });

  it("leaves a press on a server-side image map to the browser", () => {
    start("/messages");
    const img = document.createElement("img");
    img.isMap = true;
    link("/messages/5").append(img);

    expect(click(img).taken).toBe(false);
    expect(address()).toBe("/messages");
  });

  it("pushes the canonical address of a link with an invalid query", () => {
    history.pushState(null, "", "/releases");
    const router = startRouter({ routes: seadex, signal: lifetime.signal });

    expect(click(link("/library/7?tab=bogus&grab=1")).taken).toBe(true);

    expect(address()).toBe("/library/7?grab=1");
    expect(router.current.value.route).toEqual({
      name: "entry",
      params: { id: 7 },
      query: { tab: "overview", grab: true },
    });
    expect(router.current.value.dropped).toEqual(["tab=bogus"]);
  });

  it("takes a link to the current address and pushes nothing", () => {
    start("/messages/5");
    const stayed = markEntry();

    expect(click(link("/messages/5")).taken).toBe(true);
    expect(stayed()).toBe(true);
    expect(address()).toBe("/messages/5");
  });

  it("leaves a click another listener cancelled", () => {
    const router = start("/messages");
    const before = router.current.value;
    const a = link("/messages/5");
    a.addEventListener("click", (e) => e.preventDefault(), { once: true });

    expect(click(a).reached).toBe(true);
    expect(address()).toBe("/messages");
    expect(router.current.value).toBe(before);
  });

  it.each([
    ["the middle button", {}, { button: 1 }],
    ["the meta key", {}, { metaKey: true }],
    ["the control key", {}, { ctrlKey: true }],
    ["the shift key", {}, { shiftKey: true }],
    ["the alt key", {}, { altKey: true }],
    ["a download link", { download: "" }, {}],
    ["another target", { target: "_blank" }, {}],
    ["a link with ping", { ping: "/audit" }, {}],
  ] as const)("leaves %s to the browser", (_, attrs, init) => {
    start("/messages");

    expect(click(link("/messages/5", attrs), init)).toEqual({ taken: false, reached: true });
    expect(address()).toBe("/messages");
  });

  it.each([
    ["another origin", "https://example.com/messages/5"],
    ["a document route", "/sign-in?next=%2Fmessages"],
    ["a path no route answers", "/nowhere"],
  ])("leaves a link to %s to load in full", (_, href) => {
    const router = start("/messages");
    const before = router.current.value;

    expect(click(link(href))).toEqual({ taken: false, reached: true });
    expect(address()).toBe("/messages");
    expect(router.current.value).toBe(before);
  });

  it("ignores an anchor with no href", () => {
    start("/messages");
    const a = document.createElement("a");
    a.textContent = "none";
    document.body.append(a);

    expect(click(a).taken).toBe(false);
  });

  it("leaves an href the URL parser refuses to the browser", () => {
    start("/messages");
    const a = document.createElement("a");
    a.setAttribute("href", "http://[");
    a.textContent = "broken";
    document.body.append(a);

    expect(click(a).taken).toBe(false);
  });

  it("stops taking links once aborted", () => {
    start("/messages");
    lifetime.abort();

    expect(click(link("/messages/5")).taken).toBe(false);
    expect(address()).toBe("/messages");
  });
});

describe("fragments", () => {
  it("pushes a link to a fragment on another page with its hash", () => {
    const router = start("/messages");

    expect(click(link("/messages/4#m8")).taken).toBe(true);

    expect(address()).toBe("/messages/4#m8");
    expect(router.current.value.route).toEqual(messages(4));
    expect(router.current.value.hash).toBe("#m8");
    expect(router.current.value.cause).toBe("push");
  });

  it.each(["#m7", "/messages/3#m7", "#"])(
    "leaves a link to %s on the same page to the browser",
    (href) => {
      start("/messages/3");

      expect(click(link(href)).taken).toBe(false);
      expect(address()).toBe("/messages/3");
    },
  );

  it("reads the entries the browser makes for same-page fragments as pushes, and Back reads them", async () => {
    const router = start("/messages/3");

    let changed = hashchanged();
    link("#m7").click();
    await changed;
    expect(address()).toBe("/messages/3#m7");
    expect(router.current.value.cause).toBe("push");
    expect(router.current.value.hash).toBe("#m7");
    expect(router.current.value.route).toEqual(messages(3));
    const m7 = markEntry();

    changed = hashchanged();
    link("#m8").click();
    await changed;
    expect(m7()).toBe(false);
    expect(router.current.value.cause).toBe("push");
    expect(router.current.value.hash).toBe("#m8");

    changed = hashchanged();
    await back();
    await changed;
    expect(m7()).toBe(true);
    expect(router.current.value.hash).toBe("#m7");
    expect(router.current.value.cause).toBe("pop");

    await router.go(messages(4));
    expect(m7()).toBe(false);
    await back();
    expect(m7()).toBe(true);
  });
});
