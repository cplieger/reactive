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
 * Back or Forward, numbers each history entry it reaches, reads Back and
 * Forward into current, and opens a plain click on a same-origin link to one
 * of its routes with go, until signal aborts. A link to a document route, to
 * a path no route answers or to a fragment of the current page is left to the
 * browser.
 */
export function startRouter<R extends { readonly name: string }>(
  opts: RouterOptions<R>,
): Router<R> {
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

  const arrive = (state: unknown, cause: Cause) => {
    committed = indexOf(state) ?? committed;
    current.value = {
      ...canonicalise(state),
      cause,
      scroll: null,
      focus: null,
      hash: location.hash,
    };
  };

  // A same-page fragment link makes an entry with null state and fires popstate:
  // number it as the next one, or a later Back or Forward cannot tell how far it moved.
  const stampFragment = () => {
    if (indexOf(history.state) !== null) {
      return false;
    }
    history.replaceState(stamped(history.state, committed + 1), "");
    arrive(history.state, "push");
    return true;
  };

  window.addEventListener(
    "popstate",
    (event) => {
      if (!stampFragment()) {
        arrive(event.state, "pop");
      }
    },
    { signal: lifetime },
  );

  document.addEventListener(
    "click",
    (event) => {
      if (event.defaultPrevented || event.button !== 0) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      // composedPath, not target: target is retargeted to the shadow host at the document.
      const start = event.composedPath()[0];
      const link = start instanceof Element ? start.closest("a[href]") : null;
      if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) {
        return;
      }
      if (link.target !== "" && link.target !== "_self") {
        return;
      }
      const url = new URL(link.href);
      if (url.origin !== location.origin) {
        return;
      }
      // url.href keeps an empty fragment's "#", which url.hash drops.
      const samePage = url.pathname === location.pathname && url.search === location.search;
      if (samePage && url.href.includes("#")) {
        return;
      }
      const { route } = routes.parse(url.pathname, url.search);
      if (route.name === "not-found" || routes.isDocument(route)) {
        return;
      }
      event.preventDefault();
      void go(route, { hash: url.hash });
    },
    { signal: lifetime },
  );

  return { current, go };
}
