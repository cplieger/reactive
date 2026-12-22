import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { markEntry } from "./test-helpers/entry.js";
import { grelot } from "./test-helpers/fixtures.js";
import { catchLoads } from "./test-helpers/loads.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];

const messages = (conversation: number | null) => ({
  name: "messages" as const,
  params: { conversation },
  query: { show: "all" as const },
});

const address = () => location.pathname + location.search + location.hash;

/** A question the test answers. */
class Asker {
  readonly asked: string[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  #answers: ((yes: boolean) => void)[] = [];

  readonly ask = (to?: URL, signal?: AbortSignal): Promise<boolean> => {
    this.asked.push(to === undefined ? "" : to.pathname + to.search + to.hash);
    this.signals.push(signal);
    return new Promise((resolve) => this.#answers.push(resolve));
  };

  answer(yes: boolean): void {
    const next = this.#answers.shift();
    if (next === undefined) {
      throw new Error("no question is waiting");
    }
    next(yes);
  }
}

function popped(): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener("popstate", () => resolve(), { once: true });
  });
}

async function travel(delta: number): Promise<void> {
  const p = popped();
  history.go(delta);
  await p;
}

/** Lets the router's pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function link(href: string): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = href;
  a.textContent = href;
  document.body.append(a);
  return a;
}

/** Clicks target and cancels the click at the window, so the test page never navigates. */
function click(target: Element, init: MouseEventInit = {}): boolean {
  let taken = false;
  const stop = (e: Event) => {
    taken = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener("click", stop, { once: true });
  target.dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, ...init }),
  );
  window.removeEventListener("click", stop);
  return taken;
}

/** Lists the target of every click that reaches the window. */
function clicks(): (EventTarget | undefined)[] {
  const seen: (EventTarget | undefined)[] = [];
  window.addEventListener("click", (e) => seen.push(e.composedPath()[0]), {
    signal: lifetime.signal,
  });
  return seen;
}

/**
 * A stand-in for ui's link guard: in the window's capture phase it asks
 * leavePage, then presses the link again, unless a running router marks the
 * document as asking for its links.
 */
/** Each guard's answer, awaited after the test. */
const guarded: Promise<void>[] = [];

function uiLinkGuard(leavePage: () => Promise<boolean>): void {
  let passing: Element | null = null;
  window.addEventListener(
    "click",
    (e) => {
      const a = e.composedPath()[0];
      if (
        !(a instanceof HTMLAnchorElement) ||
        a === passing ||
        document.documentElement.hasAttribute("data-router-links")
      ) {
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();
      guarded.push(
        leavePage().then((yes) => {
          if (yes) {
            passing = a;
            a.click();
            passing = null;
          }
        }),
      );
    },
    { capture: true, signal: lifetime.signal },
  );
}

const testPage = location.href;
let lifetime: AbortController;

function start(
  at: string,
  confirmLeave?: (to?: URL, signal?: AbortSignal) => Promise<boolean>,
): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal, confirmLeave });
}

beforeEach(() => {
  lifetime = new AbortController();
});

afterEach(async () => {
  lifetime.abort();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  await Promise.all(guarded.splice(0));
});

afterAll(() => {
  history.replaceState(null, "", testPage);
});

describe("guard on go", () => {
  it("asks confirmLeave with the destination, and a refusal writes nothing", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const stayed = markEntry();

    const moved = router.go(messages(2), { hash: "m4" });
    expect(leave.asked).toEqual(["/messages/2#m4"]);
    expect(address()).toBe("/messages/1");
    leave.answer(false);

    await expect(moved).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("moves once confirmLeave says yes", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    const moved = router.go(messages(2));
    leave.answer(true);

    await expect(moved).resolves.toBe(true);
    expect(address()).toBe("/messages/2");
    expect(router.current.value.route).toEqual(messages(2));
    expect(router.current.value.cause).toBe("push");
  });

  it("asks every guard, then confirmLeave last, and stops at the first refusal", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = new Asker();
    const second = new Asker();
    router.guard(first.ask, lifetime.signal);
    router.guard(second.ask, lifetime.signal);

    const refused = router.go(messages(2));
    expect(first.asked).toEqual(["/messages/2"]);
    expect(second.asked).toEqual([]);
    first.answer(false);
    await expect(refused).resolves.toBe(false);
    expect(second.asked).toEqual([]);
    expect(leave.asked).toEqual([]);

    const moved = router.go(messages(3));
    first.answer(true);
    await settle();
    expect(second.asked).toEqual(["/messages/3"]);
    expect(leave.asked).toEqual([]);
    second.answer(true);
    await settle();
    expect(leave.asked).toEqual(["/messages/3"]);
    leave.answer(true);
    await expect(moved).resolves.toBe(true);
    expect(address()).toBe("/messages/3");
  });

  it("accepts a guard answering synchronously", async () => {
    const router = start("/messages/1");
    router.guard(() => false, lifetime.signal);

    await expect(router.go(messages(2))).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
  });

  it("drops a guard when its lifetime aborts, and ignores one already aborted", async () => {
    const router = start("/messages/1");
    const screen = new AbortController();
    const ask = vi.fn(() => false);
    router.guard(ask, screen.signal);
    screen.abort();
    router.guard(ask, AbortSignal.abort());

    await expect(router.go(messages(2))).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
    expect(address()).toBe("/messages/2");
  });

  it("rejects go with a guard's error and moves nothing", async () => {
    const router = start("/messages/1");
    const fault = new Error("guard failed");
    router.guard(() => Promise.reject(fault), lifetime.signal);

    await expect(router.go(messages(2))).rejects.toBe(fault);
    expect(address()).toBe("/messages/1");
  });

  it("resolves false when the router ends during the question", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    const moved = router.go(messages(2));
    lifetime.abort();
    leave.answer(true);

    await expect(moved).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
  });

  it("asks nothing for a fragment of the current page or for the current address", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    await expect(router.go(messages(1), { hash: "m3" })).resolves.toBe(true);
    await expect(router.go(messages(1), { hash: "m3" })).resolves.toBe(true);

    expect(leave.asked).toEqual([]);
    expect(address()).toBe("/messages/1#m3");
  });

  it("resolves an older move false once a newer one is asked, in either order of answers", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    const older = router.go(messages(2));
    const newer = router.go(messages(3));
    leave.answer(true);
    leave.answer(true);
    await expect(older).resolves.toBe(false);
    await expect(newer).resolves.toBe(true);
    expect(address()).toBe("/messages/3");

    const first = router.go(messages(4));
    const second = router.go(messages(5));
    leave.answer(false);
    await expect(first).resolves.toBe(false);
    expect(address()).toBe("/messages/3");
    leave.answer(true);
    await expect(second).resolves.toBe(true);
    expect(address()).toBe("/messages/5");
    expect(router.current.value.route).toEqual(messages(5));
  });

  it("skips a guard whose lifetime ended while an earlier guard was asked", async () => {
    const router = start("/messages/1");
    const first = new Asker();
    router.guard(first.ask, lifetime.signal);
    const screen = new AbortController();
    const second = vi.fn(() => false);
    router.guard(second, screen.signal);

    const moved = router.go(messages(2));
    screen.abort();
    first.answer(true);

    await expect(moved).resolves.toBe(true);
    expect(second).not.toHaveBeenCalled();
    expect(address()).toBe("/messages/2");
  });

  it("asks nothing more once the router ends between questions", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = new Asker();
    router.guard(first.ask, lifetime.signal);

    const moved = router.go(messages(2));
    lifetime.abort();
    first.answer(true);

    await expect(moved).resolves.toBe(false);
    expect(leave.asked).toEqual([]);
    expect(address()).toBe("/messages/1");
  });

  it("resolves false when the router ends during a question that never answers", async () => {
    const router = start("/messages/1");
    router.guard(() => new Promise<boolean>(() => undefined), lifetime.signal);

    const moved = router.go(messages(2));
    lifetime.abort();

    await expect(moved).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
  });
});

describe("guard on go to a document route", () => {
  const setup = { name: "setup" as const, params: {}, query: {} };

  it("asks with its address and loads nothing on a refusal", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const caught = catchLoads();

    const moved = router.go(setup);
    expect(leave.asked).toEqual(["/setup"]);
    leave.answer(false);
    const yes = await moved;
    caught.stop();

    expect(yes).toBe(false);
    expect(caught.loads).toEqual([]);
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("loads it in full once every guard says yes", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const caught = catchLoads();

    const moved = router.go(setup);
    leave.answer(true);
    const yes = await moved;
    caught.stop();

    expect(yes).toBe(true);
    expect(caught.loads).toEqual(["push /setup"]);
    expect(address()).toBe("/messages/1");
  });
});

describe("guard on a link", () => {
  it("takes the click, asks, and stays on a refusal", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    expect(click(link("/messages/2"))).toBe(true);
    expect(leave.asked).toEqual(["/messages/2"]);
    leave.answer(false);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("follows the link once the guard says yes", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);

    click(link("/messages/2"));
    leave.answer(true);
    await settle();

    expect(address()).toBe("/messages/2");
    expect(router.current.value.route).toEqual(messages(2));
  });
});

describe("guard on a link the router does not take", () => {
  const leaving = [
    ["another origin", "https://example.com/elsewhere?x=1", "/elsewhere?x=1"],
    ["a path no route answers", "/nowhere?x=1#a", "/nowhere?x=1#a"],
    ["a document route", "/sign-in?next=%2Fmessages", "/sign-in?next=%2Fmessages"],
  ] as const;

  it.each(leaving)(
    "asks before a link to %s, and loads nothing on a refusal",
    async (_, href, to) => {
      const leave = new Asker();
      const router = start("/messages/1", leave.ask);
      const caught = catchLoads();

      expect(click(link(href))).toBe(true);
      expect(leave.asked).toEqual([to]);
      leave.answer(false);
      await settle();
      caught.stop();

      expect(caught.loads).toEqual([]);
      expect(address()).toBe("/messages/1");
      expect(router.current.value.route).toEqual(messages(1));
    },
  );

  it.each(leaving)("follows a link to %s once every guard says yes", async (_, href, to) => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = vi.fn(() => true);
    router.guard(first, lifetime.signal);
    const caught = catchLoads();
    const a = link(href);

    click(a);
    const followed = clicks();
    await settle();
    leave.answer(true);
    await vi.waitFor(() => expect(caught.loads).toEqual([`push ${to}`]));
    caught.stop();

    expect(first).toHaveBeenCalledTimes(1);
    expect(followed).toHaveLength(1);
    expect(followed[0]).toBe(a);
    expect(address()).toBe("/messages/1");
  });

  it("loads a document route's link at its own address, keys the table does not declare included", async () => {
    const leave = new Asker();
    start("/messages/1", leave.ask);
    const caught = catchLoads();
    const href = "/sign-in?next=%2F%2Fexample.com&provider=gh";

    expect(click(link(href))).toBe(true);
    expect(leave.asked).toEqual([href]);
    leave.answer(true);
    await vi.waitFor(() => expect(caught.loads).toEqual([`push ${href}`]));
    caught.stop();
  });

  it.each([
    ["this origin", "/messages/2", "/messages/2?3,4"],
    ["another origin", "https://example.com/map", "/map?3,4"],
  ])("loads a server-side image map's link on %s with the pressed point", async (_, href, to) => {
    const leave = new Asker();
    start("/messages/1", leave.ask);
    const img = document.createElement("img");
    img.isMap = true;
    img.style.cssText = "display: block; width: 40px; height: 40px";
    link(href).append(img);
    const box = img.getBoundingClientRect();
    const caught = catchLoads();

    expect(click(img, { clientX: box.left + 3.2, clientY: box.top + 4.2 })).toBe(true);
    expect(leave.asked).toEqual([to]);
    leave.answer(true);
    await vi.waitFor(() => expect(caught.loads).toEqual([`push ${to}`]));
    caught.stop();
  });

  it("follows an image map's link with the link's referrer policy, so no-referrer sends none", async () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    await new Promise((resolve) => {
      frame.addEventListener("load", resolve, { once: true });
      frame.src = "/__nothing";
    });
    const win = frame.contentWindow as (Window & typeof globalThis & { started?: true }) | null;
    if (win === null) {
      throw new Error("the frame has no window");
    }
    const doc = win.document;
    const script = doc.createElement("script");
    script.type = "module";
    script.textContent = `
      const { startRouter } = await import(${JSON.stringify(new URL("./index.ts", import.meta.url).href)});
      const { grelot } = await import(${JSON.stringify(new URL("./test-helpers/fixtures.ts", import.meta.url).href)});
      startRouter({ routes: grelot, signal: new AbortController().signal, confirmLeave: async () => true });
      window.started = true;`;
    doc.head.append(script);
    await vi.waitFor(() => expect(win.started).toBe(true));
    const id = crypto.randomUUID();
    const a = doc.createElement("a");
    a.href = `/__referer/to/${id}`;
    a.referrerPolicy = "no-referrer";
    const img = doc.createElement("img");
    img.isMap = true;
    img.style.cssText = "display: block; width: 40px; height: 40px";
    a.append(img);
    doc.body.append(a);
    const box = img.getBoundingClientRect();

    const followed = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    img.dispatchEvent(
      new win.MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: box.left + 3.2,
        clientY: box.top + 4.2,
      }),
    );
    await followed;

    const hits: unknown = await (await fetch(`/__referer/hits/${id}`)).json();
    expect(hits).toEqual([{ search: "?3,4", referer: null }]);
  });

  it.each(leaving)("leaves a link to %s to the browser when nothing is left to ask", (_, href) => {
    const router = start("/messages/1");
    const screen = new AbortController();
    router.guard(() => false, screen.signal);
    screen.abort();

    expect(click(link(href))).toBe(false);
  });

  it("leaves a link with another scheme to the browser, asking nothing", () => {
    const leave = new Asker();
    start("/messages/1", leave.ask);

    expect(click(link("mailto:owner@example.com"))).toBe(false);
    expect(leave.asked).toEqual([]);
  });

  it("reports a guard's error and loads nothing", async () => {
    const reported = vi.spyOn(window, "reportError").mockImplementation(() => undefined);
    const router = start("/messages/1");
    const fault = new Error("guard failed");
    router.guard(() => Promise.reject(fault), lifetime.signal);
    const caught = catchLoads();

    expect(click(link("/nowhere"))).toBe(true);
    await settle();
    caught.stop();

    expect(reported).toHaveBeenCalledWith(fault);
    expect(caught.loads).toEqual([]);
  });

  it("loads nothing when the router ends during the question", async () => {
    const leave = new Asker();
    start("/messages/1", leave.ask);
    const caught = catchLoads();

    click(link("https://example.com/elsewhere"));
    lifetime.abort();
    leave.answer(true);
    await settle();
    caught.stop();

    expect(caught.loads).toEqual([]);
  });
});

describe("guard on Back and Forward", () => {
  async function twoEntries(leave?: Asker) {
    const router = start("/messages/1", leave?.ask);
    const first = markEntry();
    const going = router.go(messages(2));
    leave?.answer(true);
    await going;
    leave?.asked.splice(0);
    return { router, first, second: markEntry() };
  }

  it("restores a refused Back to the left entry, asking once and pushing nothing", async () => {
    const leave = new Asker();
    const { router, first } = await twoEntries(leave);
    const left = markEntry();

    await travel(-1);
    expect(leave.asked).toEqual(["/messages/1"]);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2");
    expect(left()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
    expect(router.current.value.cause).toBe("push");
    expect(leave.asked).toHaveLength(1);

    await travel(-1);
    expect(leave.asked).toEqual(["/messages/1", "/messages/1"]);
    leave.answer(true);
    await settle();
    expect(address()).toBe("/messages/1");
    expect(first()).toBe(true);
  });

  it("restores a refused Forward and keeps the Forward entry", async () => {
    const leave = new Asker();
    const { router, second } = await twoEntries(leave);
    await travel(-1);
    leave.answer(true);
    await settle();
    const left = markEntry();

    await travel(1);
    expect(leave.asked.at(-1)).toBe("/messages/2");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/1");
    expect(left()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));

    await travel(1);
    leave.answer(true);
    await settle();
    expect(address()).toBe("/messages/2");
    expect(second()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
  });

  it("commits the destination on a yes, with cause pop", async () => {
    const leave = new Asker();
    const { router, first } = await twoEntries(leave);

    await travel(-1);
    expect(router.current.value.route).toEqual(messages(2));
    leave.answer(true);
    await settle();

    expect(router.current.value.route).toEqual(messages(1));
    expect(router.current.value.cause).toBe("pop");
    expect(first()).toBe(true);
  });

  it("restores a refused jump of two entries with one move", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const again = router.go(messages(3));
    leave.answer(true);
    await again;
    const last = markEntry();

    await travel(-2);
    expect(leave.asked.at(-1)).toBe("/messages/1");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(last()).toBe(true);
    expect(router.current.value.route).toEqual(messages(3));
    expect(leave.asked).toHaveLength(3);
  });

  it("abandons a waiting question for the entry the reader went on to, then restores from there", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }
    const last = markEntry();

    await travel(-1);
    await travel(-1);
    expect(leave.asked.slice(2)).toEqual(["/messages/2", "/messages/1"]);
    expect(leave.signals.slice(2).map((s) => s?.aborted)).toEqual([true, false]);
    leave.answer(true);
    await settle();
    expect(router.current.value.route).toEqual(messages(3));
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(last()).toBe(true);
  });

  it("asks at once about where the reader went while a question waited, and commits there on a yes", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = markEntry();
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }

    await travel(-1);
    await travel(-1);
    expect(leave.asked.slice(2)).toEqual(["/messages/2", "/messages/1"]);
    leave.answer(false);
    await settle();
    expect(router.current.value.route).toEqual(messages(3));
    leave.answer(true);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(first()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
    expect(router.current.value.cause).toBe("pop");
  });

  it("dismisses the question when the reader returns to the shown entry, discarding nothing", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const shown = markEntry();

    await travel(-1);
    await travel(1);
    expect(leave.asked.slice(1)).toEqual(["/messages/1"]);
    expect(leave.signals[1]?.aborted).toBe(true);
    leave.answer(true);
    await settle();

    expect(address()).toBe("/messages/2");
    expect(shown()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
    const again = router.go(messages(3));
    leave.answer(true);
    await expect(again).resolves.toBe(true);
  });

  it("restores from where the reader went when the second question is refused", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }
    const last = markEntry();

    await travel(-1);
    await travel(-1);
    leave.answer(true);
    await settle();
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(last()).toBe(true);
    expect(router.current.value.route).toEqual(messages(3));
  });

  it("restores a refused Back to an entry pushed outside the router, pushing nothing", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    history.pushState(null, "", "/messages/9");
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const stayed = markEntry();

    await travel(-1);
    expect(leave.asked.at(-1)).toBe("/messages/9");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
  });

  it("restores a refused jump of two across an entry pushed outside the router", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    history.pushState(null, "", "/messages/9");
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const stayed = markEntry();

    await travel(-2);
    expect(leave.asked.at(-1)).toBe("/messages/1");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
  });

  it("restores a refused Forward to an entry pushed outside the router, returning to the entry it left", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    history.pushState(null, "", "/messages/9");
    await travel(-1);
    expect(leave.asked).toEqual([]);
    const left = markEntry();

    await travel(1);
    expect(leave.asked.at(-1)).toBe("/messages/9");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/1");
    expect(left()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("restores a refused jump across two entries pushed outside the router", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    history.pushState(null, "", "/messages/9");
    history.pushState(null, "", "/messages/8");
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const stayed = markEntry();

    await travel(-3);
    expect(leave.asked.at(-1)).toBe("/messages/1");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2");
    expect(stayed()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
    expect(leave.asked).toHaveLength(2);
  });

  it("reads Back from an entry pushed outside the router onto the entry it left as a pop with its saved place", async () => {
    const leave = new Asker();
    const { router } = await twoEntries(leave);
    const tall = document.createElement("div");
    tall.style.height = "5000px";
    document.body.append(tall);
    const scrolled = new Promise((resolve) => {
      window.addEventListener("scroll", resolve, { once: true });
    });
    window.scrollTo(0, 900);
    await scrolled;
    history.pushState({ lightbox: true }, "");

    await travel(-1);
    await settle();

    expect(leave.asked).toEqual([]);
    expect(address()).toBe("/messages/2");
    expect(router.current.value.cause).toBe("pop");
    expect(router.current.value.scroll).toEqual({ x: 0, y: 900 });
    window.scrollTo(0, 0);
  });

  it("asks about a popstate a script dispatches after pushing an entry, and restores on a refusal", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = markEntry();
    history.pushState(null, "", "/messages/9");

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(leave.asked).toEqual(["/messages/9"]);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/1");
    expect(first()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("publishes nothing for a popstate a script dispatches without a move, so a waiting go still moves", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const shown = router.current.value;

    const moved = router.go(messages(2));
    window.dispatchEvent(new PopStateEvent("popstate"));
    await settle();
    expect(router.current.value).toBe(shown);
    leave.answer(true);

    await expect(moved).resolves.toBe(true);
    expect(address()).toBe("/messages/2");
  });

  it("writes the committed address back when a popstate a script dispatches after replacing the entry is refused", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = markEntry();
    history.replaceState(history.state, "", "/messages/9");

    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(leave.asked).toEqual(["/messages/9"]);
    leave.answer(false);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(first()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("counts a fragment the browser replaced as the same entry, so a refused Back returns to it", async () => {
    const leave = new Asker();
    const { router } = await twoEntries(leave);

    const replaced = popped();
    location.replace("#m1");
    await replaced;
    await settle();
    expect(router.current.value.cause).toBe("replace");
    expect(router.current.value.scroll).toBeNull();
    const stayed = markEntry();

    await travel(-1);
    expect(leave.asked).toEqual(["/messages/1"]);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2#m1");
    expect(stayed()).toBe(true);
  });

  it("asks about the next Back when the entry a refused one would return to is gone", async () => {
    const leave = new Asker();
    const { router } = await twoEntries(leave);

    await travel(-1);
    history.pushState(null, "", "/messages/9");
    leave.answer(false);
    await settle();
    expect(address()).toBe("/messages/9");
    expect(router.current.value.route).toEqual(messages(2));

    await travel(-1);
    expect(leave.asked.at(-1)).toBe("/messages/1");
  });

  it("asks nothing for a pop between fragments of the same page", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    await router.go(messages(1), { hash: "m1" });
    await router.go(messages(1), { hash: "m2" });

    await travel(-1);
    await settle();

    expect(leave.asked).toEqual([]);
    expect(address()).toBe("/messages/1#m1");
    expect(router.current.value.cause).toBe("pop");
    expect(router.current.value.hash).toBe("#m1");
  });

  it("restores the entry and reports a guard's error", async () => {
    const reported = vi.spyOn(window, "reportError").mockImplementation(() => undefined);
    const { router } = await twoEntries();
    const fault = new Error("guard failed");
    router.guard(() => Promise.reject(fault), lifetime.signal);

    const restored = popped();
    history.back();
    await restored;
    await popped();
    await settle();

    expect(address()).toBe("/messages/2");
    expect(reported).toHaveBeenCalledWith(fault);
  });

  it("makes no move while a Back question waits, and a refusal still returns", async () => {
    const leave = new Asker();
    const { router, second } = await twoEntries(leave);

    await travel(-1);
    const moved = router.go(messages(3));
    expect(click(link("/messages/4"))).toBe(true);
    expect(leave.asked).toEqual(["/messages/1"]);
    await expect(moved).resolves.toBe(false);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/2");
    expect(second()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
    await travel(-1);
    expect(leave.asked.at(-1)).toBe("/messages/1");
  });

  it("resolves a waiting move false once Back is asked about", async () => {
    const leave = new Asker();
    const { router } = await twoEntries(leave);

    const moved = router.go(messages(3));
    await travel(-1);
    leave.answer(true);
    await expect(moved).resolves.toBe(false);
    leave.answer(true);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(router.current.value.route).toEqual(messages(1));
  });

  it("leaves the address alone when the router ends during the question", async () => {
    const leave = new Asker();
    const { router } = await twoEntries(leave);

    await travel(-1);
    lifetime.abort();
    leave.answer(false);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(router.current.value.route).toEqual(messages(2));
  });
});

describe("with ui's link guard", () => {
  it("marks the document while a router with confirmLeave runs, and only then", () => {
    const root = document.documentElement;
    start("/messages/1");
    expect(root.hasAttribute("data-router-links")).toBe(false);
    lifetime.abort();

    lifetime = new AbortController();
    start("/messages/1", () => Promise.resolve(true));
    expect(root.hasAttribute("data-router-links")).toBe(true);
    lifetime.abort();
    expect(root.hasAttribute("data-router-links")).toBe(false);
  });

  it("keeps a draft that confirmLeave would discard when a guard refuses first", async () => {
    let draft = "edited";
    const leavePage = () => {
      draft = "";
      return Promise.resolve(true);
    };
    uiLinkGuard(leavePage);
    const router = start("/messages/1", leavePage);
    router.guard(() => false, lifetime.signal);

    expect(click(link("/messages/2"))).toBe(true);
    await settle();

    expect(draft).toBe("edited");
    expect(address()).toBe("/messages/1");
  });

  it("asks once for each move", async () => {
    let waiting = true;
    let questions = 0;
    const confirmLeave = (): Promise<boolean> => {
      if (waiting) {
        questions += 1;
        waiting = false;
      }
      return Promise.resolve(true);
    };
    uiLinkGuard(confirmLeave);
    window.addEventListener("click", (e) => e.preventDefault(), { signal: lifetime.signal });
    const router = start("/messages/1", confirmLeave);

    link("/messages/2").click();
    await settle();
    expect(questions).toBe(1);
    expect(address()).toBe("/messages/2");

    waiting = true;
    await router.go(messages(3));
    expect(questions).toBe(2);
    expect(address()).toBe("/messages/3");

    waiting = true;
    await travel(-1);
    await settle();
    expect(questions).toBe(3);
    expect(address()).toBe("/messages/2");
    expect(router.current.value.route).toEqual(messages(2));
  });
});

describe("one router per document", () => {
  const root = document.documentElement;

  it("refuses a second start while one runs, and leaves the first and its mark alone", async () => {
    const router = start("/messages/1", () => Promise.resolve(true));
    const second = new AbortController();
    try {
      expect(() => startRouter({ routes: grelot, signal: second.signal })).toThrow(
        /abort the first router's signal/,
      );
    } finally {
      second.abort();
    }

    expect(root.hasAttribute("data-router-links")).toBe(true);
    await expect(router.go(messages(2))).resolves.toBe(true);
    expect(address()).toBe("/messages/2");
  });

  it("starts again once the first router is stopped", async () => {
    start("/messages/1", () => Promise.resolve(true));
    lifetime.abort();

    lifetime = new AbortController();
    const router = start("/messages/1", () => Promise.resolve(true));

    expect(root.hasAttribute("data-router-links")).toBe(true);
    await expect(router.go(messages(3))).resolves.toBe(true);
    expect(address()).toBe("/messages/3");
  });

  it("refuses a router started from the navigation its first address write makes", () => {
    history.pushState(null, "", "/messages/1?unknown=1");
    const second = new AbortController();
    let thrown: unknown;
    navigation.addEventListener(
      "navigate",
      () => {
        try {
          startRouter({ routes: grelot, signal: second.signal });
        } catch (error) {
          thrown = error;
        }
      },
      { once: true, signal: lifetime.signal },
    );
    try {
      startRouter({ routes: grelot, signal: lifetime.signal });
      expect(address()).toBe("/messages/1");
      expect(thrown).toBeInstanceOf(Error);
    } finally {
      second.abort();
    }
  });

  it("gives the document back when its first address write throws", () => {
    history.pushState(null, "", "/messages/1?unknown=1");
    const failure = new Error("refused");
    const write = vi.spyOn(history, "replaceState").mockImplementation(() => {
      throw failure;
    });
    expect(() => startRouter({ routes: grelot, signal: lifetime.signal })).toThrow(failure);
    write.mockRestore();

    const next = new AbortController();
    try {
      expect(() => startRouter({ routes: grelot, signal: next.signal })).not.toThrow();
    } finally {
      next.abort();
    }
  });

  it("refuses a second start from another copy of the router module", async () => {
    const specifier = "./router.ts?copy";
    const copy = (await import(/* @vite-ignore */ specifier)) as {
      readonly startRouter: typeof startRouter;
    };
    start("/messages/1");
    const second = new AbortController();
    try {
      expect(() => copy.startRouter({ routes: grelot, signal: second.signal })).toThrow(
        /abort the first router's signal/,
      );
    } finally {
      second.abort();
    }
  });

  it("leaves a links mark the page replaced while it ran", () => {
    start("/messages/1", () => Promise.resolve(true));
    root.setAttribute("data-router-links", "");
    try {
      lifetime.abort();

      expect(root.getAttribute("data-router-links")).toBe("");
    } finally {
      root.removeAttribute("data-router-links");
    }
  });

  it("leaves a links mark it did not write when it stops", () => {
    root.setAttribute("data-router-links", "");
    try {
      start("/messages/1", () => Promise.resolve(true));
      lifetime.abort();

      expect(root.hasAttribute("data-router-links")).toBe(true);
    } finally {
      root.removeAttribute("data-router-links");
    }
  });
});

describe("the move's signal", () => {
  it("aborts the signal confirmLeave gets when the router stops during its question", async () => {
    let asked: AbortSignal | undefined;
    const router = start("/messages/1", (_to, signal) => {
      asked = signal;
      return new Promise<boolean>(() => undefined);
    });

    const moved = router.go(messages(2));
    await settle();
    expect(asked?.aborted).toBe(false);

    lifetime.abort();
    expect(asked?.aborted).toBe(true);
    await expect(moved).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
  });

  it("aborts it when a newer move abandons the question", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const asked: (AbortSignal | undefined)[] = [];
    const router = start("/messages/1", (_to, signal) => {
      asked.push(signal);
      return new Promise<boolean>(() => undefined);
    });

    const first = router.go(messages(2));
    await settle();
    kept.push(router.go(messages(3)));
    await settle();

    expect(asked.map((s) => s?.aborted)).toEqual([true, false]);
    await expect(first).resolves.toBe(false);
    lifetime.abort();
    await Promise.all(kept);
  });

  it("keeps a decided move's signal unaborted, for a route and for another origin's link", async () => {
    const asked: (AbortSignal | undefined)[] = [];
    const router = start("/messages/1", (_to, signal) => {
      asked.push(signal);
      return Promise.resolve(true);
    });

    await expect(router.go(messages(2))).resolves.toBe(true);
    const caught = catchLoads();
    click(link("https://example.com/elsewhere"));
    await vi.waitFor(() => expect(caught.loads).toEqual(["push /elsewhere"]));
    caught.stop();

    expect(asked.map((s) => s?.aborted)).toEqual([false, false]);
  });

  it("keeps as newest a move that confirmLeave starts when its question is abandoned", async () => {
    const kept: PromiseLike<unknown>[] = [];
    const asked: (AbortSignal | undefined)[] = [];
    const router = start("/messages/1", (_to, signal) => {
      if (asked.length === 0) {
        signal?.addEventListener(
          "abort",
          () => {
            kept.push(router.go(messages(3)));
          },
          { once: true },
        );
      }
      asked.push(signal);
      return new Promise<boolean>(() => undefined);
    });

    kept.push(router.go(messages(2)));
    await settle();
    const newer = router.go(messages(4));
    await settle();

    expect(asked).toHaveLength(2);
    await expect(newer).resolves.toBe(false);
    lifetime.abort();
    expect(asked.map((s) => s?.aborted)).toEqual([true, true]);
    await Promise.all(kept);
  });
});

describe("a move made stale before its write", () => {
  it("writes nothing when the question its fragment move abandons stops the router", async () => {
    const router = start("/messages/1", (_to, signal) => {
      signal?.addEventListener("abort", () => lifetime.abort(), { once: true });
      return new Promise<boolean>(() => undefined);
    });
    const asked = router.go(messages(2));
    await settle();

    await expect(router.go(messages(1), { hash: "a" })).resolves.toBe(false);
    await expect(asked).resolves.toBe(false);
    expect(address()).toBe("/messages/1");
  });
});

describe("pending work when the document is left another way", () => {
  const unload = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it("asks for the browser's prompt while a guard reports pending work", () => {
    const router = start("/messages/1");
    let busy = true;
    router.guard(() => true, lifetime.signal, { pending: () => busy });

    expect(unload()).toBe(true);
    busy = false;
    expect(unload()).toBe(false);
  });

  it("stops asking once the guard's lifetime or the router ends", () => {
    const router = start("/messages/1");
    const screen = new AbortController();
    router.guard(() => true, screen.signal, { pending: () => true });
    screen.abort();
    expect(unload()).toBe(false);

    router.guard(() => true, lifetime.signal, { pending: () => true });
    expect(unload()).toBe(true);
    lifetime.abort();
    expect(unload()).toBe(false);
  });

  it("leaves out of the prompt the one load the guards approved", async () => {
    const router = start("/messages/1");
    router.guard(() => true, lifetime.signal, { pending: () => true });
    const caught = catchLoads();

    await expect(router.go({ name: "setup", params: {}, query: {} })).resolves.toBe(true);
    caught.stop();

    expect(caught.loads).toEqual(["push /setup"]);
    expect(unload()).toBe(false);
    expect(unload()).toBe(true);
  });
});
