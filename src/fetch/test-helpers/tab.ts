import type * as Fetch from "../index.js";

/** A second tab of this origin: its own realm and its own copy of `/fetch`. */
export interface Tab {
  readonly fetch: typeof Fetch;
  readonly win: Window & typeof globalThis;
  close(): void;
}

/**
 * Open a frame on vitest.config.ts's same-origin `/__redirect/page/<id>`, whose `location` an
 * `EndpointSpec` path resolves against, and import `/fetch` there after `before` ran on its window.
 */
export async function openTab(before?: (win: Window & typeof globalThis) => void): Promise<Tab> {
  const frame = document.createElement("iframe");
  frame.src = `/__redirect/page/${crypto.randomUUID()}`;
  const loaded = new Promise((resolve) => {
    frame.addEventListener("load", resolve, { once: true });
  });
  document.body.append(frame);
  await loaded;
  const win = frame.contentWindow as Window & typeof globalThis;
  before?.(win);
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

/**
 * Hold the account announcements `win` hears, its channel's messages and its storage events,
 * until `deliver()`: a tab whose announcement is still in flight. Call it before `win` imports
 * `/fetch`, through {@link openTab}'s `before`.
 */
export function holdAnnouncements(win: Window & typeof globalThis): { deliver(): void } {
  const held: (() => void)[] = [];
  let holding = true;
  const hold =
    (listener: EventListener): EventListener =>
    (e) => {
      if (holding) {
        held.push(() => {
          listener(e);
        });
      } else {
        listener(e);
      }
    };
  const Channel = win.BroadcastChannel;
  win.BroadcastChannel = class extends Channel {
    override addEventListener(
      type: string,
      listener: EventListener,
      opts?: AddEventListenerOptions,
    ): void {
      super.addEventListener(type, hold(listener), opts);
    }
  };
  const add = win.addEventListener.bind(win);
  win.addEventListener = ((
    type: string,
    listener: EventListener,
    opts?: AddEventListenerOptions,
  ) => {
    add(type, type === "storage" ? hold(listener) : listener, opts);
  }) as typeof win.addEventListener;
  return {
    deliver: () => {
      holding = false;
      for (const run of held.splice(0)) {
        run();
      }
    },
  };
}
