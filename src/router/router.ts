import { signal } from "../signal/signal.js";
import type { ReadonlySignal } from "../signal/signal.js";
import type { Parsed, Routes } from "./routes.js";

/** How the current route was reached. */
export type Cause = "load" | "push" | "replace" | "pop";

/** The current route, how it was reached and what its history entry left to restore. */
export interface Located<R> extends Parsed<R> {
  readonly cause: Cause;
  /** The window's scroll when the reader left this entry; null for a new one. */
  readonly scroll: number | null;
  /** The href of the link that had focus when the reader left this entry. */
  readonly focus: string | null;
  /** The address's fragment with its `#`, or "". */
  readonly hash: string;
}

export interface Router<R> {
  readonly current: ReadonlySignal<Located<R>>;
  /**
   * Opens route at its canonical address, with `hash` as its fragment: a new
   * history entry, or the current one replaced. A move to the current address
   * does nothing. Resolves false when the move was not made.
   */
  go(route: R, opts?: { readonly replace?: boolean; readonly hash?: string }): Promise<boolean>;
}

export interface RouterOptions<R> {
  readonly routes: Routes<R>;
  /** Ends the router: its listeners go, and go resolves false. */
  readonly signal: AbortSignal;
}

/** The entry's position in this tab's history, which the router writes into history.state. */
function indexOf(state: unknown): number | null {
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, "idx")) {
    return null;
  }
  const idx: unknown = (state as Record<string, unknown>)["idx"];
  return typeof idx === "number" && Number.isSafeInteger(idx) && idx >= 0 ? idx : null;
}

function stamped(state: unknown, idx: number): Record<string, unknown> {
  const own = typeof state === "object" && state !== null ? state : {};
  return { ...own, idx };
}

const fragment = (hash: string | undefined): string =>
  hash === undefined || hash === "" || hash === "#" ? "" : hash.startsWith("#") ? hash : `#${hash}`;

/**
 * Follows the address: rewrites a non-canonical one in place on load and on
 * Back or Forward, numbers each history entry it reaches, and reads Back and
 * Forward into current until signal aborts.
 */
export function startRouter<R>(opts: RouterOptions<R>): Router<R> {
  const { routes, signal: lifetime } = opts;

  const canonicalise = (state: unknown): Parsed<R> => {
    const parsed = routes.parse(location.pathname, location.search);
    const canonical = routes.href(parsed.route);
    if (canonical !== location.pathname + location.search) {
      history.replaceState(state, "", canonical + location.hash);
    }
    return parsed;
  };

  let committed = indexOf(history.state) ?? 0;
  if (indexOf(history.state) === null) {
    history.replaceState(stamped(history.state, committed), "");
  }
  const current = signal<Located<R>>({
    ...canonicalise(history.state),
    cause: "load",
    scroll: null,
    focus: null,
    hash: location.hash,
  });

  const go = (route: R, o?: { readonly replace?: boolean; readonly hash?: string }) => {
    if (lifetime.aborted) {
      return Promise.resolve(false);
    }
    const hash = fragment(o?.hash);
    const href = routes.href(route) + hash;
    if (href === location.pathname + location.search + location.hash) {
      return Promise.resolve(true);
    }
    const replace = o?.replace === true;
    if (replace) {
      history.replaceState(stamped(history.state, committed), "", href);
    } else {
      // Read from the live entry: code outside the router may have pushed since.
      committed = (indexOf(history.state) ?? committed) + 1;
      history.pushState(stamped(null, committed), "", href);
    }
    const url = new URL(href, location.href);
    current.value = {
      ...routes.parse(url.pathname, url.search),
      cause: replace ? "replace" : "push",
      scroll: null,
      focus: null,
      hash,
    };
    return Promise.resolve(true);
  };

  window.addEventListener(
    "popstate",
    (event) => {
      committed = indexOf(event.state) ?? committed;
      current.value = {
        ...canonicalise(event.state),
        cause: "pop",
        scroll: null,
        focus: null,
        hash: location.hash,
      };
    },
    { signal: lifetime },
  );

  return { current, go };
}
