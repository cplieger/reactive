import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { markEntry } from "./test-helpers/entry.js";
import { grelot } from "./test-helpers/fixtures.js";
import { hideNavigation } from "./test-helpers/navigation.js";

type GrelotRoute = Parameters<typeof grelot.href>[0];
type Problem = "refused" | "push" | "nudges";

const statistics = (problems: Problem | null, range: "6h" | "24h" | "72h" = "24h") => ({
  name: "statistics" as const,
  params: {},
  query: { range, problems },
});

const opens = (r: GrelotRoute) => r.name === "statistics" && r.query.problems !== null;
const closes = (r: GrelotRoute): GrelotRoute =>
  r.name === "statistics" ? { ...r, query: { ...r.query, problems: null } } : r;

const address = () => location.pathname + location.search + location.hash;

/** A question the test answers. */
class Asker {
  readonly asked: string[] = [];
  #answers: ((yes: boolean) => void)[] = [];

  readonly ask = (to?: URL): Promise<boolean> => {
    this.asked.push(to === undefined ? "" : to.pathname + to.search);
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

/** Closes the dialog as the reader would and waits for its close event. */
async function closeByReader(dialog: HTMLDialogElement): Promise<void> {
  const fired = new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  dialog.close();
  await fired;
}

const testPage = location.href;
let lifetime: AbortController;
let dialog: HTMLDialogElement;

function start(at: string, confirmLeave?: (to?: URL) => Promise<boolean>): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal, confirmLeave });
}

function bind(router: Router<GrelotRoute>, life: AbortSignal = lifetime.signal): void {
  router.bindDialog(dialog, { open: opens, close: closes }, life);
}

beforeEach(() => {
  lifetime = new AbortController();
  dialog = document.createElement("dialog");
  document.body.append(dialog);
});

afterEach(() => {
  lifetime.abort();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

afterAll(() => {
  history.replaceState(null, "", testPage);
});

describe("bindDialog", () => {
  it("opens the dialog as a modal on a deep link", () => {
    const router = start("/statistics?problems=refused");

    bind(router);

    expect(dialog.open).toBe(true);
    expect(dialog.matches(":modal")).toBe(true);
  });

  it("leaves the dialog closed when the route does not open it", () => {
    bind(start("/statistics"));

    expect(dialog.open).toBe(false);
  });

  it("opens the dialog on a push, and closing it goes back to the entry it left", async () => {
    const router = start("/statistics?range=6h");
    const before = markEntry();
    bind(router);

    await router.go(statistics("push", "6h"));
    expect(dialog.open).toBe(true);

    const back = popped();
    await closeByReader(dialog);
    await back;

    expect(address()).toBe("/statistics?range=6h");
    expect(before()).toBe(true);
    expect(router.current.value.cause).toBe("pop");
    expect(dialog.open).toBe(false);

    await travel(1);
    expect(dialog.open).toBe(true);
  });

  it("replaces the entry when the dialog closes after a deep link", async () => {
    const router = start("/statistics?problems=nudges");
    const same = markEntry();
    bind(router);

    await closeByReader(dialog);
    await settle();

    expect(address()).toBe("/statistics");
    expect(same()).toBe(true);
    expect(router.current.value.cause).toBe("replace");
    expect(dialog.open).toBe(false);
  });

  it("replaces when the entry no longer returns to the page Back would reach", async () => {
    const router = start("/statistics");
    bind(router);
    await router.go(statistics("push"));
    await router.go(statistics("push", "72h"), { replace: true });
    const same = markEntry();

    await closeByReader(dialog);
    await settle();

    expect(address()).toBe("/statistics?range=72h");
    expect(same()).toBe(true);
  });

  it("replaces after the pushed entry was overwritten by a later push", async () => {
    const router = start("/statistics");
    bind(router);
    await router.go(statistics("push"));
    await travel(-1);
    await router.go(statistics("refused", "6h"), { replace: true });
    expect(dialog.open).toBe(true);
    const same = markEntry();

    await closeByReader(dialog);
    await settle();

    expect(address()).toBe("/statistics?range=6h");
    expect(same()).toBe(true);
  });

  it("replaces when the entry Back reaches was replaced by another view since the dialog opened", async () => {
    const router = start("/statistics?range=6h");
    bind(router);
    await router.go(statistics("push", "6h"));
    await travel(-1);
    await router.go(statistics(null, "72h"), { replace: true });
    await travel(1);
    expect(dialog.open).toBe(true);
    const same = markEntry();

    await closeByReader(dialog);
    await settle();

    expect(address()).toBe("/statistics?range=6h");
    expect(same()).toBe(true);
    expect(router.current.value.cause).toBe("replace");
  });

  it("goes back on close without the Navigation API when the entry was pushed from close's address", async () => {
    const restoreNavigation = hideNavigation();
    try {
      const router = start("/statistics?range=6h");
      const before = markEntry();
      bind(router);
      await router.go(statistics("push", "6h"));

      const back = popped();
      await closeByReader(dialog);
      await back;

      expect(address()).toBe("/statistics?range=6h");
      expect(before()).toBe(true);
    } finally {
      restoreNavigation();
    }
  });

  it("closes the dialog when Back leaves the route, and moves nowhere on its close event", async () => {
    const router = start("/statistics");
    bind(router);
    await router.go(statistics("refused"));
    const fired = new Promise((resolve) =>
      dialog.addEventListener("close", resolve, { once: true }),
    );

    await travel(-1);
    expect(dialog.open).toBe(false);
    const here = markEntry();
    await fired;
    await settle();

    expect(address()).toBe("/statistics");
    expect(here()).toBe(true);
  });

  it("keeps the dialog open when a guard refuses Back", async () => {
    const leave = new Asker();
    const router = start("/statistics", leave.ask);
    bind(router);
    const going = router.go(statistics("refused"));
    leave.answer(true);
    await going;
    expect(dialog.open).toBe(true);

    await travel(-1);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/statistics?problems=refused");
    expect(dialog.open).toBe(true);
  });

  it("reopens the dialog when a guard refuses the Back its close makes", async () => {
    const leave = new Asker();
    const router = start("/statistics", leave.ask);
    bind(router);
    const going = router.go(statistics("refused"));
    leave.answer(true);
    await going;

    const back = popped();
    await closeByReader(dialog);
    await back;
    expect(leave.asked).toEqual(["/statistics?problems=refused", "/statistics"]);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/statistics?problems=refused");
    expect(dialog.open).toBe(true);
  });

  it("reopens the dialog when a guard refuses the replace its close makes", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    bind(router);

    await closeByReader(dialog);
    expect(leave.asked).toEqual(["/statistics"]);
    leave.answer(false);
    await settle();

    expect(address()).toBe("/statistics?problems=push");
    expect(dialog.open).toBe(true);
  });

  it("reopens the dialog and reports a guard's error on its close", async () => {
    const router = start("/statistics?problems=push");
    const failure = new Error("guard failed");
    router.guard(() => {
      throw failure;
    }, lifetime.signal);
    bind(router);
    const reported = vi.spyOn(window, "reportError").mockImplementation(() => undefined);

    await closeByReader(dialog);
    await settle();

    expect(reported).toHaveBeenCalledWith(failure);
    expect(address()).toBe("/statistics?problems=push");
    expect(dialog.open).toBe(true);
  });

  it("ignores a close event that arrives once the dialog is open again", async () => {
    const router = start("/statistics?problems=refused");
    bind(router);

    dialog.close();
    dialog.showModal();
    await settle();
    await settle();

    expect(address()).toBe("/statistics?problems=refused");
    expect(router.current.value.route).toEqual(statistics("refused"));
    expect(dialog.open).toBe(true);
  });

  it("stops following the route once its lifetime aborts", async () => {
    const router = start("/statistics");
    const binding = new AbortController();
    bind(router, binding.signal);
    binding.abort();

    await router.go(statistics("refused"));
    expect(dialog.open).toBe(false);

    dialog.showModal();
    const same = markEntry();
    await closeByReader(dialog);
    await settle();
    expect(address()).toBe("/statistics?problems=refused");
    expect(same()).toBe(true);
  });

  it("binds nothing when its lifetime has already aborted", () => {
    const router = start("/statistics?problems=refused");

    bind(router, AbortSignal.abort());

    expect(dialog.open).toBe(false);
  });

  it("moves nowhere on a close after the router has stopped", async () => {
    const router = start("/statistics?problems=refused");
    bind(router);
    const same = markEntry();
    lifetime.abort();

    await closeByReader(dialog);
    await settle();

    expect(address()).toBe("/statistics?problems=refused");
    expect(same()).toBe(true);
  });
});
