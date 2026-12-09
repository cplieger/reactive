import type * as Fetch from "../index.js";

/** A second tab of this origin: its own realm and its own copy of `/fetch`. */
export interface Tab {
  readonly fetch: typeof Fetch;
  readonly win: Window & typeof globalThis;
  close(): void;
}

/**
 * Open a frame on vitest.config.ts's same-origin `/__redirect/page/<id>`, whose `location` an
 * `EndpointSpec` path resolves against, and import `/fetch` there.
 */
export async function openTab(): Promise<Tab> {
  const frame = document.createElement("iframe");
  frame.src = `/__redirect/page/${crypto.randomUUID()}`;
  const loaded = new Promise((resolve) => {
    frame.addEventListener("load", resolve, { once: true });
  });
  document.body.append(frame);
  await loaded;
  const win = frame.contentWindow as Window & typeof globalThis;
  // A Function of the frame's realm imports into the frame's own module map.
  const load = new win.Function("url", "return import(url)") as (url: string) => Promise<unknown>;
  const fetch = (await load(new URL("../index.ts", import.meta.url).href)) as typeof Fetch;
  return {
    fetch,
    win,
    close: () => {
      frame.remove();
    },
  };
}

/** Resolve once `done()` holds, checking at each task. */
export async function until(done: () => boolean): Promise<void> {
  for (let i = 0; !done(); i++) {
    if (i > 500) {
      throw new Error("until: the condition never held");
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * `listener`, throwing past its third call: a listener that resubscribes or reloads stops there,
 * so a delivery or a reload that loops fails on an assertion instead of growing without bound.
 */
export function capped(listener: (generation: string) => void): (generation: string) => void {
  let calls = 0;
  return (generation) => {
    calls++;
    if (calls > 3) {
      throw new Error("capped: called a fourth time");
    }
    listener(generation);
  };
}
