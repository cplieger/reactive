import { signal, subscribe } from "../signal/signal.js";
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

/** The router startRouter returns, following the address of the routes `R`. */
export interface Router<R> {
  /** The current route, which every move, link and Back or Forward updates. */
  readonly current: ReadonlySignal<Located<R>>;
  /**
   * Opens route at its canonical address, with `hash` as its fragment: a new
   * history entry, or the current one replaced. A document route is loaded in
   * full with location.assign, or location.replace, after the same questions,
   * and current stays as it is. A move to the current address does nothing.
   * Resolves false when the move was not made.
   */
  go(route: R, opts?: { readonly replace?: boolean; readonly hash?: string }): Promise<boolean>;
  /**
   * Asks `ask` before every move to another page, a go, a link or Back and
   * Forward, until lifetime aborts. A move goes ahead only when every guard,
   * then confirmLeave, says yes; a refused Back or Forward returns to the
   * entry it left, adding none. A guard's error rejects go, and is reported
   * with reportError for a link or Back.
   */
  guard(ask: (to: URL) => boolean | Promise<boolean>, lifetime: AbortSignal): void;
  /**
   * Called by the app once it has rendered current: sets the title, marks
   * the links to this page with aria-current="page", and moves focus and
   * scroll. An entry with saved ones gets them back; otherwise focus goes to
   * the fragment's heading, or root's h1 (or root) after a move, given
   * tabindex="-1" where it takes no focus.
   */
  shown(opts: { readonly root: Element; readonly title: string }): void;
  /**
   * Makes dialog a route, until lifetime aborts: it is shown as a modal while
   * open(current) holds and closed when that stops. When the reader closes it,
   * the router goes Back if the entry was pushed from close(route)'s address,
   * and otherwise replaces the entry with close(route); a refused or failed
   * move shows it again.
   */
  bindDialog(
    dialog: HTMLDialogElement,
    opts: { readonly open: (route: R) => boolean; readonly close: (route: R) => R },
    lifetime: AbortSignal,
  ): void;
}

/** What startRouter follows and asks. */
export interface RouterOptions<R> {
  /** The table whose routes the router reads and writes. */
  readonly routes: Routes<R>;
  /** Asked last before every move to another page, with its address; ui's leavePage fits. */
  readonly confirmLeave?: ((to: URL) => Promise<boolean>) | undefined;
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

/** Where the reader was on an entry, which the router writes into history.state. */
function savedOf(state: unknown): { scroll: number | null; focus: string | null } {
  const own = typeof state === "object" && state !== null ? (state as Record<string, unknown>) : {};
  const scroll = Object.hasOwn(own, "scroll") ? own["scroll"] : null;
  const focus = Object.hasOwn(own, "focus") ? own["focus"] : null;
  return typeof scroll === "number" && Number.isFinite(scroll)
    ? { scroll, focus: typeof focus === "string" ? focus : null }
    : { scroll: null, focus: null };
}

/** The address the router pushed this entry from, which it writes into history.state. */
function fromOf(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !Object.hasOwn(state, "from")) {
    return null;
  }
  const from: unknown = (state as Record<string, unknown>)["from"];
  return typeof from === "string" ? from : null;
}

function focusedHref(): string | null {
  const active = document.activeElement;
  return active instanceof HTMLAnchorElement ? active.getAttribute("href") : null;
}

function focusable(el: Element): HTMLElement | SVGElement | null {
  if (!(el instanceof HTMLElement || el instanceof SVGElement)) {
    return null;
  }
  if (el.tabIndex < 0 && !el.hasAttribute("tabindex")) {
    el.setAttribute("tabindex", "-1");
  }
  return el;
}

const HEADING = "h1, h2, h3, h4, h5, h6";
// Matches an SVG <a> too, whose href and target are not strings, so both are read as
// attributes, and whose address may be an xlink:href (SVG 2 "Linking": href wins).
const LINK = "a[*|href], area[href]";
const XLINK = "http://www.w3.org/1999/xlink";

const hrefOf = (link: Element): URL | null =>
  URL.parse(link.getAttribute("href") ?? link.getAttributeNS(XLINK, "href") ?? "", link.baseURI);

/**
 * The link a click activates: the nearest along its composed path, so a slotted
 * icon finds its shadow root's link, unless a checkbox or radio nearer the
 * target takes the activation, as it does in every engine.
 */
function activated(event: MouseEvent): Element | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLInputElement && (node.type === "checkbox" || node.type === "radio")) {
      return null;
    }
    if (node instanceof Element && node.matches(LINK)) {
      return node;
    }
  }
  return null;
}

// HTML "get an element's target": without its own, a link takes the first base element's.
const targetOf = (link: Element): string =>
  link.getAttribute("target") ??
  document.querySelector("base[target]")?.getAttribute("target") ??
  "";

/** The fragment's element, or the first heading inside one that is not a heading. */
function fragmentTarget(hash: string): Element | null {
  let id: string;
  try {
    id = decodeURIComponent(hash.slice(1));
  } catch {
    return null;
  }
  const el = id === "" ? null : document.getElementById(id);
  return el === null || el.matches(HEADING) ? el : (el.querySelector(HEADING) ?? el);
}

function stamped(state: unknown, idx: number): Record<string, unknown> {
  const own = typeof state === "object" && state !== null ? state : {};
  return { ...own, idx };
}

const fragment = (hash: string | undefined): string =>
  hash === undefined || hash === "" || hash === "#" ? "" : hash.startsWith("#") ? hash : `#${hash}`;

/**
 * Follows the address until signal aborts: canonicalises it on load and on
 * Back or Forward, numbers each history entry, reads Back and Forward into
 * current, and takes a plain click on a same-origin link to a route as go
 * does. Another http(s) link is clicked again for the browser to follow after
 * the same questions. With confirmLeave, <html> carries data-router-links
 * while it runs, which tells ui's link guard to leave clicks to the router.
 */
export function startRouter<R extends { readonly name: string }>(
  opts: RouterOptions<R>,
): Router<R> {
  const { routes, confirmLeave, signal: lifetime } = opts;
  const guards = new Set<(to: URL) => boolean | Promise<boolean>>();
  const asks = () => guards.size > 0 || confirmLeave !== undefined;
  const allowed = async (to: URL): Promise<boolean> => {
    for (const ask of [...guards]) {
      if (!(await ask(to))) {
        return false;
      }
    }
    return confirmLeave === undefined || confirmLeave(to);
  };
  const page = () => location.pathname + location.search;
  // Every address the router writes or loads, built on the page's origin whatever <base> names.
  const at = (path: string): URL => {
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin) {
      throw new TypeError(`router: ${path} leaves this origin`);
    }
    return url;
  };

  const canonicalise = (state: unknown): Parsed<R> => {
    const parsed = routes.parse(location.pathname, location.search);
    const canonical = routes.href(parsed.route);
    // An address no route answers has no canonical form, so its query stays.
    if (parsed.route.name !== "not-found" && canonical !== page()) {
      history.replaceState(state, "", at(canonical + location.hash).href);
    }
    return parsed;
  };

  // ui's link guard reads this mark, so a guard's no comes before leavePage discards a form.
  const root = document.documentElement;
  if (confirmLeave !== undefined && !lifetime.aborted) {
    root.setAttribute("data-router-links", "");
  }

  const restoration = history.scrollRestoration;
  history.scrollRestoration = "manual";
  let committed = indexOf(history.state) ?? 0;
  if (indexOf(history.state) === null) {
    history.replaceState(stamped(history.state, committed), "");
  }
  const current = signal<Located<R>>({
    ...canonicalise(history.state),
    cause: "load",
    ...savedOf(history.state),
    hash: location.hash,
  });
  // The address's own spelling, because a not-found route's href drops its query.
  let committedPage = page();

  // Forward needs the entry Back left, whose state popstate no longer
  // reaches, so the live entry follows the reader's scroll and focus. WebKit
  // refuses more than 100 state writes in 10 s (History.cpp,
  // perStateObjectTimeSpanLimit), which a held Tab key reaches: the first
  // move, and one 250 ms after the last write, writes at once, and the moves
  // in between share one write at the window's end.
  let settle: ReturnType<typeof setTimeout> | undefined;
  let wrote = -Infinity;
  const remember = () => {
    const own: unknown = history.state;
    const kept = typeof own === "object" && own !== null ? own : {};
    history.replaceState({ ...kept, scroll: window.scrollY, focus: focusedHref() }, "");
  };
  const record = () => {
    settle = undefined;
    wrote = performance.now();
    // WebKit can fire this after a traversal moved the live entry and before its popstate.
    if (indexOf(history.state) === committed) {
      remember();
    }
  };
  const later = () => {
    if (settle !== undefined) {
      return;
    }
    const wait = wrote + 250 - performance.now();
    if (wait <= 0) {
      record();
    } else {
      settle = setTimeout(record, wait);
    }
  };
  // A pending write belongs to the entry being left, and after Back the live entry is another.
  const leave = () => {
    clearTimeout(settle);
    settle = undefined;
    wrote = -Infinity;
  };

  const move = (to: URL, replace: boolean, dropped: readonly string[] | undefined) => {
    leave();
    if (replace) {
      history.replaceState(
        { ...stamped(history.state, committed), scroll: null, focus: null },
        "",
        to.href,
      );
    } else {
      // Code outside the router may have pushed since: number its entry too,
      // or a refused Back across it travels one entry short.
      if (indexOf(history.state) === null) {
        history.replaceState(stamped(history.state, committed + 1), "");
      }
      remember();
      committed = (indexOf(history.state) ?? committed) + 1;
      history.pushState({ ...stamped(null, committed), from: page() }, "", to.href);
    }
    committedPage = page();
    const parsed = routes.parse(to.pathname, to.search);
    current.value = {
      ...parsed,
      dropped: dropped ?? parsed.dropped,
      cause: replace ? "replace" : "push",
      scroll: null,
      focus: null,
      hash: to.hash,
    };
  };

  // The document that loads replaces this one, so only the left entry's place is kept.
  const enter = (to: URL, replace: boolean) => {
    if (replace) {
      location.replace(to.href);
      return;
    }
    leave();
    remember();
    location.assign(to.href);
  };

  // A clicked link's dropped values are kept, which the canonical address no longer shows.
  const reach = async (route: R, hash: string, replace: boolean, dropped?: readonly string[]) => {
    const to = at(routes.href(route) + hash);
    const path = to.pathname + to.search;
    if (path + to.hash === page() + location.hash) {
      return true;
    }
    const full = path !== page() && routes.isDocument(route);
    const make = () => {
      if (full) {
        enter(to, replace);
      } else {
        move(to, replace, dropped);
      }
    };
    // Without a question the move is made before go returns, as a link click expects.
    if (path === page() || !asks()) {
      make();
      return true;
    }
    if (!(await allowed(to)) || lifetime.aborted) {
      return false;
    }
    make();
    return true;
  };

  const go = (route: R, o?: { readonly replace?: boolean; readonly hash?: string }) =>
    lifetime.aborted
      ? Promise.resolve(false)
      : reach(route, fragment(o?.hash), o?.replace === true);

  const guard = (ask: (to: URL) => boolean | Promise<boolean>, life: AbortSignal) => {
    if (life.aborted) {
      return;
    }
    guards.add(ask);
    life.addEventListener("abort", () => guards.delete(ask), { once: true });
  };

  const arrive = (state: unknown, cause: Cause) => {
    committed = indexOf(state) ?? committed;
    const parsed = canonicalise(state);
    committedPage = page();
    current.value = {
      ...parsed,
      cause,
      ...savedOf(state),
      hash: location.hash,
    };
  };

  // A same-page fragment link makes an entry with null state and fires popstate:
  // number it as the next one, or a later Back or Forward cannot tell how far it moved.
  const stampFragment = () => {
    if (indexOf(history.state) !== null || page() !== committedPage) {
      return false;
    }
    history.replaceState(stamped(history.state, committed + 1), "");
    arrive(history.state, "push");
    return true;
  };

  // The browser has already moved when popstate fires, so a refusal travels
  // back by the index difference, and that travel's own popstate is swallowed.
  let restoring = false;
  let asking = false;
  const dialogs = new Set<() => void>();
  const restore = () => {
    const left = indexOf(history.state);
    if (left === null) {
      // An entry pushed outside the router carries no index to travel back by.
      committed += 1;
      const { route, hash } = current.peek();
      history.pushState(stamped(null, committed), "", at(routes.href(route) + hash).href);
    } else if (left !== committed) {
      restoring = true;
      history.go(committed - left);
    }
  };

  // Pops while a question waits are not asked about, so a yes for an entry
  // the reader has since left decides again for the entry it is on.
  const decide = (state: unknown) => {
    if (stampFragment()) {
      return;
    }
    const { route } = routes.parse(location.pathname, location.search);
    if (!asks() || routes.href(route) === routes.href(current.peek().route)) {
      arrive(state, "pop");
      return;
    }
    const asked = location.href;
    asking = true;
    void allowed(new URL(asked))
      .catch((error: unknown) => {
        reportError(error);
        return false;
      })
      .then((yes) => {
        asking = false;
        if (lifetime.aborted) {
          return;
        }
        if (yes && location.href !== asked) {
          decide(history.state);
        } else if (yes) {
          arrive(history.state, "pop");
        } else {
          restore();
          // current did not change, so a dialog whose close made this Back is shown again here.
          for (const sync of dialogs) {
            sync();
          }
        }
      });
  };

  window.addEventListener(
    "popstate",
    (event) => {
      leave();
      if (restoring) {
        restoring = false;
        return;
      }
      if (!asking) {
        decide(event.state);
      }
    },
    { signal: lifetime },
  );

  let passing: Element | null = null;
  document.addEventListener(
    "click",
    (event) => {
      if (event.defaultPrevented || event.button !== 0) {
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
        return;
      }
      const link = activated(event);
      if (link === null || link === passing || link.hasAttribute("download")) {
        return;
      }
      const target = targetOf(link).toLowerCase();
      if (target !== "" && target !== "_self") {
        return;
      }
      const url = hrefOf(link);
      if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
        return;
      }
      const own = url.origin === location.origin;
      // url.href keeps an empty fragment's "#", which url.hash drops.
      if (own && url.pathname + url.search === page() && url.href.includes("#")) {
        return;
      }
      const parsed = own ? routes.parse(url.pathname, url.search) : null;
      // composedPath, not target: target is retargeted to the shadow host at the document.
      const start = event.composedPath()[0];
      // Only the browser's own following sends a ping and an image map's point.
      const native =
        link.hasAttribute("ping") || (start instanceof HTMLImageElement && start.isMap);
      if (
        parsed !== null &&
        parsed.route.name !== "not-found" &&
        !routes.isDocument(parsed.route) &&
        !native
      ) {
        event.preventDefault();
        reach(parsed.route, url.hash, false, parsed.dropped).catch(reportError);
        return;
      }
      if (!asks()) {
        return;
      }
      event.preventDefault();
      allowed(url)
        .then((yes) => {
          if (!yes || lifetime.aborted) {
            return;
          }
          leave();
          remember();
          // Clicked again rather than loaded, so the link's referrer policy, ping and point apply.
          passing = link;
          const again = start instanceof Node && start.isConnected ? start : link;
          again.dispatchEvent(
            new MouseEvent("click", {
              bubbles: true,
              cancelable: true,
              composed: true,
              clientX: event.clientX,
              clientY: event.clientY,
              screenX: event.screenX,
              screenY: event.screenY,
            }),
          );
          passing = null;
        })
        .catch(reportError);
    },
    { signal: lifetime },
  );

  window.addEventListener("scroll", later, { signal: lifetime, passive: true });
  document.addEventListener("focusin", later, { signal: lifetime });
  lifetime.addEventListener(
    "abort",
    () => {
      clearTimeout(settle);
      history.scrollRestoration = restoration;
      root.removeAttribute("data-router-links");
    },
    { once: true },
  );

  const pageOf = (url: URL) => routes.href(routes.parse(url.pathname, url.search).route);
  const markCurrent = () => {
    const here = routes.href(current.peek().route);
    for (const a of document.querySelectorAll(LINK)) {
      const url = hrefOf(a);
      if (url !== null && url.origin === location.origin && pageOf(url) === here) {
        a.setAttribute("aria-current", "page");
      } else if (a.getAttribute("aria-current") === "page") {
        a.removeAttribute("aria-current");
      }
    }
  };

  const shown = ({ root, title }: { readonly root: Element; readonly title: string }) => {
    document.title = title;
    markCurrent();
    const { cause, scroll, focus, hash } = current.peek();
    const link =
      focus === null
        ? undefined
        : [...document.querySelectorAll("a[href]")].find((a) => a.getAttribute("href") === focus);
    if (scroll !== null) {
      const to = link ?? (cause === "load" ? null : (root.querySelector("h1") ?? root));
      if (to !== null) {
        focusable(to)?.focus({ preventScroll: true });
      }
      window.scrollTo(0, scroll);
      return;
    }
    const target = hash === "" ? null : fragmentTarget(hash);
    if (target !== null) {
      focusable(target)?.focus({ preventScroll: true });
      target.scrollIntoView();
      return;
    }
    if (cause !== "load") {
      focusable(root.querySelector("h1") ?? root)?.focus({ preventScroll: true });
    }
    window.scrollTo(0, 0);
  };

  const bindDialog: Router<R>["bindDialog"] = (dialog, { open, close }, life) => {
    const bound = AbortSignal.any([lifetime, life]);
    if (bound.aborted) {
      return;
    }
    const sync = () => {
      const wanted = open(current.peek().route);
      if (wanted && !dialog.open) {
        dialog.showModal();
      } else if (!wanted && dialog.open) {
        dialog.close();
      }
    };
    dialogs.add(sync);
    const stop = subscribe(current, sync);
    bound.addEventListener(
      "abort",
      () => {
        stop();
        dialogs.delete(sync);
      },
      { once: true },
    );
    dialog.addEventListener(
      "close",
      () => {
        const { route } = current.peek();
        if (!open(route)) {
          return;
        }
        const to = close(route);
        if (fromOf(history.state) === routes.href(to)) {
          history.back();
          return;
        }
        void go(to, { replace: true })
          .catch((error: unknown) => {
            reportError(error);
            return false;
          })
          .then((yes) => {
            if (!yes && !bound.aborted) {
              sync();
            }
          });
      },
      { signal: bound },
    );
  };

  return { current, go, guard, shown, bindDialog };
}
