import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";

import { startRouter } from "./index.js";
import type { Router } from "./index.js";
import { markEntry } from "./test-helpers/entry.js";
import { grelot } from "./test-helpers/fixtures.js";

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
  readonly signals: (AbortSignal | undefined)[] = [];
  #answers: ((yes: boolean) => void)[] = [];

  readonly ask = (to?: URL, signal?: AbortSignal): Promise<boolean> => {
    this.asked.push(to === undefined ? "" : to.pathname + to.search);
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

/** Closes the dialog as the reader would and waits for its close event. */
async function closeByReader(dialog: HTMLDialogElement): Promise<void> {
  const fired = new Promise((resolve) => dialog.addEventListener("close", resolve, { once: true }));
  dialog.close();
  await fired;
}

/**
 * A stand-in for ui's dialog guard: in the document's capture phase it holds
 * a cancel and closes the dialog once leavePage says yes, unless a running
 * router marks the document and the dialog as its route's.
 */
/** Each guard's answer, awaited after the test. */
const guarded: Promise<void>[] = [];

function uiDialogGuard(leavePage: () => Promise<boolean>): void {
  document.addEventListener(
    "cancel",
    (e) => {
      const d = e.target;
      if (
        !(d instanceof HTMLDialogElement) ||
        (d.hasAttribute("data-router-dialog") &&
          document.documentElement.hasAttribute("data-router-links"))
      ) {
        return;
      }
      e.preventDefault();
      guarded.push(
        leavePage().then((yes) => {
          if (yes) {
            d.close();
          }
        }),
      );
    },
    { capture: true, signal: lifetime.signal },
  );
}

const testPage = location.href;
let lifetime: AbortController;
let dialog: HTMLDialogElement;

function start(
  at: string,
  confirmLeave?: (to?: URL, signal?: AbortSignal) => Promise<boolean>,
): Router<GrelotRoute> {
  history.pushState(null, "", at);
  return startRouter({ routes: grelot, signal: lifetime.signal, confirmLeave });
}

function bind(router: Router<GrelotRoute>, life: AbortSignal = lifetime.signal): void {
  router.bindDialog(dialog, { open: opens, close: closes }, life);
}

/** A field in the dialog the reader has typed into. */
function draft(): HTMLInputElement {
  const input = document.createElement("input");
  input.value = "edited";
  dialog.append(input);
  return input;
}

beforeEach(() => {
  lifetime = new AbortController();
  dialog = document.createElement("dialog");
  document.body.append(dialog);
});

afterEach(async () => {
  lifetime.abort();
  await Promise.all(guarded.splice(0));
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

  it("unmarks the dialog as it closes, and follows that close without claiming an opening the page made since", async () => {
    const router = start("/statistics?problems=refused");
    bind(router);
    const closed = new Promise((resolve) =>
      dialog.addEventListener("close", resolve, { once: true }),
    );

    dialog.close();
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);
    dialog.showModal();
    await closed;
    await settle();

    expect(address()).toBe("/statistics");
    expect(router.current.value.route).toEqual(statistics(null));
    expect(dialog.open).toBe(true);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);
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

describe("bindDialog and the reader's close request", () => {
  it("marks the dialog only while its route has it open", async () => {
    const marked = () => dialog.hasAttribute("data-router-dialog");
    const binding = new AbortController();
    const router = start("/statistics");
    bind(router, binding.signal);
    expect(marked()).toBe(false);

    await router.go(statistics("push"));
    expect(marked()).toBe(true);
    await router.go(statistics(null), { replace: true });
    expect(dialog.open).toBe(false);
    expect(marked()).toBe(false);

    await router.go(statistics("refused"));
    expect(marked()).toBe(true);
    binding.abort();
    expect(marked()).toBe(false);
  });

  it("leaves a dialog its opener showed, while its route does not open it, unmarked for ui to ask", async () => {
    const leave = new Asker();
    let asked = 0;
    uiDialogGuard(() => {
      asked += 1;
      return Promise.resolve(true);
    });
    const router = start("/statistics", leave.ask);
    dialog.id = "problems";
    const opener = document.createElement("button");
    opener.setAttribute("commandfor", "problems");
    opener.setAttribute("command", "show-modal");
    opener.textContent = "Problems";
    document.body.append(opener);
    bind(router);

    await userEvent.click(opener);
    expect(dialog.open).toBe(true);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);

    await userEvent.keyboard("{Escape}");
    await settle();

    expect(asked).toBe(1);
    expect(leave.asked).toEqual([]);
    expect(dialog.open).toBe(false);
    expect(address()).toBe("/statistics");
  });

  it("leaves open and unmarked a dialog already open when bound to a route that does not open it", async () => {
    const leave = new Asker();
    let asked = 0;
    uiDialogGuard(() => {
      asked += 1;
      return Promise.resolve(false);
    });
    const router = start("/statistics", leave.ask);
    const input = draft();
    dialog.showModal();

    bind(router);
    expect(dialog.open).toBe(true);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);

    await userEvent.keyboard("{Escape}");
    await settle();
    expect(asked).toBe(1);
    expect(leave.asked).toEqual([]);
    expect(dialog.open).toBe(true);
    expect(input.value).toBe("edited");
    expect(address()).toBe("/statistics");
  });

  it("takes over a dialog already open when bound to a route that opens it", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    dialog.showModal();

    bind(router);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(true);
    await userEvent.keyboard("{Escape}");
    await settle();
    expect(leave.asked).toEqual(["/statistics"]);
    expect(dialog.open).toBe(true);

    leave.answer(true);
    await settle();
    expect(address()).toBe("/statistics");
    expect(dialog.open).toBe(false);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);
  });

  it("keeps open a dialog its route did not open when a guard refuses Back", async () => {
    const leave = new Asker();
    const router = start("/messages/1", leave.ask);
    const going = router.go(statistics(null));
    leave.answer(true);
    await going;
    bind(router);
    dialog.showModal();

    await travel(-1);
    const restored = popped();
    leave.answer(false);
    await restored;
    await settle();

    expect(address()).toBe("/statistics");
    expect(dialog.open).toBe(true);
  });

  it("leaves a dialog mark it did not write when its binding ends", () => {
    dialog.setAttribute("data-router-dialog", "");
    const binding = new AbortController();
    bind(start("/statistics?problems=push"), binding.signal);
    expect(dialog.open).toBe(true);

    binding.abort();
    expect(dialog.hasAttribute("data-router-dialog")).toBe(true);
  });

  it("keeps a dialog's draft that confirmLeave would discard when a guard refuses Escape", async () => {
    let draft = "edited";
    const leavePage = () => {
      draft = "";
      return Promise.resolve(true);
    };
    uiDialogGuard(leavePage);
    const router = start("/statistics?problems=push", leavePage);
    router.guard(() => false, lifetime.signal);
    bind(router);
    dialog.append(document.createElement("input"));
    dialog.querySelector("input")?.focus();

    await userEvent.keyboard("{Escape}");
    await settle();

    expect(draft).toBe("edited");
    expect(dialog.open).toBe(true);
    expect(address()).toBe("/statistics?problems=push");
  });

  it("holds the dialog open while Escape's move is asked about, and closes it on a yes", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    bind(router);

    await userEvent.keyboard("{Escape}");
    await settle();
    expect(leave.asked).toEqual(["/statistics"]);
    expect(dialog.open).toBe(true);

    leave.answer(true);
    await settle();
    expect(address()).toBe("/statistics");
    expect(dialog.open).toBe(false);
  });

  it("holds a press outside a closedby=any dialog while it asks, and a no keeps it open", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    dialog.setAttribute("closedby", "any");
    bind(router);

    await userEvent.click(document.body, { position: { x: 2, y: 2 }, force: true });
    await settle();
    expect(leave.asked).toEqual(["/statistics"]);
    expect(dialog.open).toBe(true);

    leave.answer(false);
    await settle();
    expect(address()).toBe("/statistics?problems=push");
    expect(dialog.open).toBe(true);
  });

  it("holds a close command while it asks, and a no keeps it open", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    dialog.id = "problems";
    const button = document.createElement("button");
    button.setAttribute("commandfor", "problems");
    button.setAttribute("command", "close");
    button.textContent = "Close";
    dialog.append(button);
    bind(router);

    await userEvent.click(button);
    await settle();
    expect(leave.asked).toEqual(["/statistics"]);
    expect(dialog.open).toBe(true);

    leave.answer(false);
    await settle();
    expect(address()).toBe("/statistics?problems=push");
    expect(dialog.open).toBe(true);
  });

  it("asks with the dialog open about a close nothing could hold, and keeps it and its draft on a refusal", async () => {
    let open: boolean | undefined;
    const router = start("/statistics?problems=push", () => {
      open = dialog.open;
      return Promise.resolve(false);
    });
    const input = draft();
    bind(router);

    await closeByReader(dialog);
    await settle();

    expect(open).toBe(true);
    expect(dialog.open).toBe(true);
    expect(input.value).toBe("edited");
    expect(address()).toBe("/statistics?problems=push");
  });

  it("goes back by key past an entry an iframe added since the dialog was pushed", async () => {
    const router = start("/statistics");
    const before = markEntry();
    bind(router);
    await router.go(statistics("push"));
    const frame = document.createElement("iframe");
    document.body.append(frame);
    await new Promise((resolve) => {
      frame.addEventListener("load", resolve, { once: true });
      frame.src = "/__nothing";
    });
    frame.contentWindow?.history.pushState(null, "", "#added");

    const back = popped();
    await userEvent.keyboard("{Escape}");
    await back;
    await settle();

    expect(address()).toBe("/statistics");
    expect(before()).toBe(true);
    expect(dialog.open).toBe(false);
  });

  it("abandons its close's question and moves nowhere when its binding ends while it waits", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    const binding = new AbortController();
    bind(router, binding.signal);

    await userEvent.keyboard("{Escape}");
    expect(leave.asked).toEqual(["/statistics"]);
    binding.abort();
    expect(leave.signals[0]?.aborted).toBe(true);
    leave.answer(true);
    await settle();

    expect(address()).toBe("/statistics?problems=push");
  });

  it("leaves a close request another listener held to it", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    document.addEventListener("cancel", (e) => e.preventDefault(), {
      capture: true,
      signal: lifetime.signal,
    });
    bind(router);

    await userEvent.keyboard("{Escape}");
    await settle();

    expect(leave.asked).toEqual([]);
    expect(dialog.open).toBe(true);
  });
});

describe("bindDialog's ownership", () => {
  it("writes no mark and holds no request when showModal's focus ends the binding", async () => {
    const leave = new Asker();
    const router = start("/statistics?problems=push", leave.ask);
    const binding = new AbortController();
    const input = draft();
    input.addEventListener("focus", () => binding.abort(), { once: true });

    bind(router, binding.signal);
    expect(dialog.open).toBe(true);
    expect(dialog.hasAttribute("data-router-dialog")).toBe(false);

    await userEvent.keyboard("{Escape}");
    await settle();
    expect(leave.asked).toEqual([]);
    expect(dialog.open).toBe(false);
  });

  it("leaves a dialog mark the page replaced when its binding ends", () => {
    const binding = new AbortController();
    bind(start("/statistics?problems=push"), binding.signal);
    dialog.setAttribute("data-router-dialog", "");

    binding.abort();
    expect(dialog.getAttribute("data-router-dialog")).toBe("");
  });

  it("keeps the mark of a binding a new router makes inside the old router's abort event", () => {
    bind(start("/statistics?problems=push", () => Promise.resolve(true)));
    const next = new AbortController();
    lifetime.signal.addEventListener(
      "abort",
      () => {
        const router = startRouter({
          routes: grelot,
          signal: next.signal,
          confirmLeave: () => Promise.resolve(true),
        });
        router.bindDialog(dialog, { open: opens, close: closes }, next.signal);
      },
      { once: true },
    );
    try {
      lifetime.abort();

      expect(dialog.hasAttribute("data-router-dialog")).toBe(true);
    } finally {
      next.abort();
    }
  });

  it("refuses a second binding of the dialog while the first lives, and binds once it ends", async () => {
    const router = start("/statistics");
    const first = new AbortController();
    bind(router, first.signal);

    expect(() => bind(router)).toThrow(/abort the first binding's lifetime/);
    first.abort();
    bind(router);
    await router.go(statistics("push"));
    expect(dialog.open).toBe(true);
  });
});
