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
const idx = (): unknown => (history.state as { idx?: unknown } | null)?.idx;

/** A question the test answers. */
class Asker {
  readonly asked: string[] = [];
  #answers: ((yes: boolean) => void)[] = [];

  readonly ask = (to?: URL): Promise<boolean> => {
    this.asked.push(to === undefined ? "" : to.pathname + to.search + to.hash);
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
function click(target: HTMLElement): boolean {
  let taken = false;
  const stop = (e: Event) => {
    taken = e.defaultPrevented;
    e.preventDefault();
  };
  window.addEventListener("click", stop, { once: true });
  target.click();
  window.removeEventListener("click", stop);
  return taken;
}

const testPage = location.href;
let lifetime: AbortController;

function start(at: string, confirmLeave?: (to?: URL) => Promise<boolean>): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal, confirmLeave });
}

beforeEach(() => {
  lifetime = new AbortController();
});

afterEach(() => {
  lifetime.abort();
  document.body.replaceChildren();
  vi.restoreAllMocks();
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

  it.each(leaving)("loads a link to %s once every guard says yes", async (_, href, to) => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = vi.fn(() => true);
    router.guard(first, lifetime.signal);
    const caught = catchLoads();

    click(link(href));
    await settle();
    leave.answer(true);
    await settle();
    caught.stop();

    expect(first).toHaveBeenCalledTimes(1);
    expect(caught.loads).toEqual([`push ${to}`]);
    expect(address()).toBe("/messages/1");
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
    const first = idx() as number;
    const going = router.go(messages(2));
    leave?.answer(true);
    await going;
    leave?.asked.splice(0);
    return { router, first };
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
    expect(idx()).toBe(first + 1);
    expect(left()).toBe(true);
    expect(router.current.value.route).toEqual(messages(2));
    expect(router.current.value.cause).toBe("push");
    expect(leave.asked).toHaveLength(1);

    await travel(-1);
    expect(leave.asked).toEqual(["/messages/1", "/messages/1"]);
    leave.answer(true);
    await settle();
    expect(address()).toBe("/messages/1");
    expect(idx()).toBe(first);
  });

  it("restores a refused Forward and keeps the Forward entry", async () => {
    const leave = new Asker();
    const { router, first } = await twoEntries(leave);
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
    expect(idx()).toBe(first);
    expect(left()).toBe(true);
    expect(router.current.value.route).toEqual(messages(1));

    await travel(1);
    leave.answer(true);
    await settle();
    expect(address()).toBe("/messages/2");
    expect(idx()).toBe(first + 1);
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
    expect(idx()).toBe(first);
  });

  it("restores a refused jump of two entries with one move", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = idx() as number;
    const going = router.go(messages(2));
    leave.answer(true);
    await going;
    const again = router.go(messages(3));
    leave.answer(true);
    await again;

    await travel(-2);
    expect(leave.asked.at(-1)).toBe("/messages/1");
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(idx()).toBe(first + 2);
    expect(router.current.value.route).toEqual(messages(3));
    expect(leave.asked).toHaveLength(3);
  });

  it("asks once while a question waits, then restores from wherever the reader went", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = idx() as number;
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }

    await travel(-1);
    await travel(-1);
    expect(leave.asked.slice(2)).toEqual(["/messages/2"]);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(idx()).toBe(first + 2);
  });

  it("asks again about where the reader went while a question waited, and commits there on a yes", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = idx() as number;
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }

    await travel(-1);
    await travel(-1);
    leave.answer(true);
    await settle();
    expect(leave.asked.slice(2)).toEqual(["/messages/2", "/messages/1"]);
    expect(router.current.value.route).toEqual(messages(3));
    leave.answer(true);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(idx()).toBe(first);
    expect(router.current.value.route).toEqual(messages(1));
    expect(router.current.value.cause).toBe("pop");
  });

  it("restores from where the reader went when the second question is refused", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = idx() as number;
    for (const n of [2, 3]) {
      const going = router.go(messages(n));
      leave.answer(true);
      await going;
    }

    await travel(-1);
    await travel(-1);
    leave.answer(true);
    await settle();
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/messages/3");
    expect(idx()).toBe(first + 2);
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

  it("restores a refused Forward to an entry pushed outside the router by pushing the left address", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const first = idx() as number;
    history.pushState(null, "", "/messages/9");
    await travel(-1);
    expect(leave.asked).toEqual([]);

    await travel(1);
    expect(leave.asked.at(-1)).toBe("/messages/9");
    leave.answer(false);
    await settle();

    expect(address()).toBe("/messages/1");
    expect(idx()).toBe(first + 1);
    expect(router.current.value.route).toEqual(messages(1));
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

describe("with a link guard that re-clicks, as ui's leavePage does", () => {
  it("asks once for each move", async () => {
    let waiting = true;
    let questions = 0;
    const question = () => {
      questions += 1;
      waiting = false;
      return Promise.resolve(true);
    };
    const confirmLeave = (): Promise<boolean> => (waiting ? question() : Promise.resolve(true));
    let passing: Element | null = null;
    window.addEventListener(
      "click",
      (e) => {
        const a = e.composedPath()[0];
        if (!(a instanceof HTMLAnchorElement) || a === passing || !waiting) {
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        void question().then(() => {
          passing = a;
          a.click();
          passing = null;
        });
      },
      { capture: true, signal: lifetime.signal },
    );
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
