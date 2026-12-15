import { signal, subscribe } from "../signal/signal.js";
import type { ReadonlySignal } from "../signal/signal.js";
import type { Parsed, Routes } from "./routes.js";

/** How the current route was reached. */
export type Cause = "load" | "push" | "replace" | "pop";

/** The current route, how it was reached and what its history entry left to restore. */
export interface Located<R> extends Parsed<R> {
  readonly cause: Cause;
  /** The window's scroll when the reader left this entry; null for a new one. */
  readonly scroll: { readonly x: number; readonly y: number } | null;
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
   * Resolves false when the move was not made (docs/router.md names when);
   * rejects with a guard's error or a history write that throws.
   */
  go(route: R, opts?: { readonly replace?: boolean; readonly hash?: string }): Promise<boolean>;
  /**
   * Asks `ask` before every move to another page, a go, a link or Back and
   * Forward, until lifetime aborts. A move goes ahead only when every guard,
   * then confirmLeave, says yes; a refused Back or Forward returns to the
   * entry it left, adding none. A guard's error rejects go, and is reported
   * with reportError for a link or Back. While pending() is true, the browser's
   * own leave prompt covers leaving the document another way.
   */
  guard(
    ask: (to: URL) => boolean | Promise<boolean>,
    lifetime: AbortSignal,
    opts?: { readonly pending?: () => boolean },
  ): void;
  /**
   * Called by the app once it has rendered current: sets the title, marks
   * the links to this page with aria-current="page", and moves focus and
   * scroll. An entry with saved ones gets them back; otherwise focus goes to
   * the fragment's heading, or root's h1 (or root) after a move, given
   * tabindex="-1" where it takes no focus. With inPlace, for a screen updated
   * where it stands, only a saved place comes back and focus moves nowhere else.
   */
  shown(opts: { readonly root: Element; readonly title: string; readonly inPlace?: boolean }): void;
  /**
   * Makes dialog a route, until lifetime aborts: shown as a modal while open(current) holds,
   * closed when that stops, and marked data-router-dialog while the route has it open (a mark
   * the page wrote stays); one opened another way is left to its opener. The reader's close
   * request is held while the router asks, and a close is followed with the dialog shown again:
   * Back if the entry was pushed from close(route)'s address, else a replace with close(route).
   * A refused or failed move leaves it open. Throws while another binding of dialog lives.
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
  /**
   * Asked last before every move to another page, with its address and a
   * signal that aborts if the move is abandoned or the router ends before the
   * answer; ui's leavePage fits.
   */
  readonly confirmLeave?: ((to: URL, signal: AbortSignal) => Promise<boolean>) | undefined;
  /** Ends the router: its listeners go, and go resolves false. */
  readonly signal: AbortSignal;
}

/** Where the reader was on an entry, which the router writes into history.state. */
function savedOf(state: unknown): Pick<Located<unknown>, "scroll" | "focus"> {
  const own = typeof state === "object" && state !== null ? (state as Record<string, unknown>) : {};
  const scroll = Object.hasOwn(own, "scroll") ? own["scroll"] : null;
  const focus = Object.hasOwn(own, "focus") ? own["focus"] : null;
  const at =
    typeof scroll === "object" && scroll !== null ? (scroll as Record<string, unknown>) : {};
  const x = Object.hasOwn(at, "x") ? at["x"] : null;
  const y = Object.hasOwn(at, "y") ? at["y"] : null;
  return typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)
    ? { scroll: { x, y }, focus: typeof focus === "string" ? focus : null }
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

// HTML "the rules for choosing a navigable": keywords in any case, then a window's own name,
// which noopener may pass over for a new window. Only a top-level window is its own parent.
function chosen(target: string, link: Element): boolean {
  // HTML "get an element's target" reads a tab or newline with a "<" as _blank.
  const name = /[\t\n\r]/.test(target) && target.includes("<") ? "_blank" : target;
  switch (name.toLowerCase()) {
    case "":
    case "_self":
      return true;
    case "_parent":
    case "_top":
      return window.parent === window;
    case "_blank":
      return false;
    default:
      return (
        name === window.name &&
        !/(?:^|\s)no(?:opener|referrer)(?:\s|$)/i.test(link.getAttribute("rel") ?? "")
      );
  }
}

// HTML "get an element's target": without its own, a link takes the first base element's. Where
// engines differ it is not this window, so the browser decides: Gecko reads an empty target as
// absent, and SVG links differ on xlink:show and on the base element's target.
function inThisWindow(link: Element): boolean {
  const svg = link instanceof SVGAElement;
  if (svg && link.hasAttributeNS(XLINK, "show")) {
    return false;
  }
  const base = document.querySelector("base[target]")?.getAttribute("target") ?? null;
  const own = svg ? link.target.animVal : link.getAttribute("target");
  if (own === "" && base !== null && !chosen(base, link)) {
    return false;
  }
  return chosen(own ?? base ?? "", link);
}

// A runtime mark holds its writer's token, so only that writer removes it and a later writer
// replaces one whose writer is ending. A mark the page wrote is left alone.
const TOKEN = "router-";
function mark(el: Element, name: string): () => void {
  const had = el.getAttribute(name);
  if (had !== null && !had.startsWith(TOKEN)) {
    return () => undefined;
  }
  const token = TOKEN + Math.random().toString(36).slice(2);
  el.setAttribute(name, token);
  return () => {
    if (el.getAttribute(name) === token) {
      el.removeAttribute(name);
    }
  };
}

// The lifetime of the document's router and of each bound dialog's binding, kept on the node
// so every copy of this module sees them: two would each move and ask.
const RUNNING = Symbol.for("@cplieger/reactive/router");
const BOUND = Symbol.for("@cplieger/reactive/router/dialog");
type Held<K extends symbol> = Partial<Record<K, AbortSignal | undefined>>;
const live = (held: AbortSignal | undefined) => held !== undefined && !held.aborted;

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

const ownState = (): object => {
  const own: unknown = history.state;
  return typeof own === "object" && own !== null ? own : {};
};

// HTML's image map coordinate: whole CSS pixels, never negative.
const point = (offset: number): number => Math.max(0, Math.trunc(offset));

/** A hidden link to `to` beside link, with the attributes that decide how it is followed. */
function copyAt(link: Element, to: URL): HTMLAnchorElement {
  const a = document.createElement("a");
  for (const name of ["rel", "referrerpolicy", "target", "ping"]) {
    const value = link.getAttribute(name);
    if (value !== null) {
      a.setAttribute(name, value);
    }
  }
  a.href = to.href;
  a.hidden = true;
  link.after(a);
  return a;
}

const fragment = (hash: string | undefined): string =>
  hash === undefined || hash === "" || hash === "#" ? "" : hash.startsWith("#") ? hash : `#${hash}`;

/**
 * Follows the address until signal aborts: canonicalises it on load and on
 * Back or Forward, reads Back and Forward into current, and takes a plain click on a same-origin link to a route as go
 * does. Another http(s) link is followed after the same questions. With
 * confirmLeave, <html> carries data-router-links while it runs, for a link
 * guard to leave clicks to the router. Throws while another router runs on
 * the document.
 */
export function startRouter<R extends { readonly name: string }>(
  opts: RouterOptions<R>,
): Router<R> {
  const { routes, confirmLeave, signal: lifetime } = opts;
  const claim = document as Document & Held<typeof RUNNING>;
  if (live(claim[RUNNING])) {
    throw new Error(
      "router: a router already runs on this document; abort the first router's signal before starting another",
    );
  }
  const release = () => {
    if (claim[RUNNING] === lifetime) {
      claim[RUNNING] = undefined;
    }
  };
  const guards = new Set<{
    readonly ask: (to: URL) => boolean | Promise<boolean>;
    readonly pending: (() => boolean) | undefined;
  }>();
  const asks = () => guards.size > 0 || confirmLeave !== undefined;
  // One decision at a time: each move takes the next turn, which aborts the question still being
  // asked and makes stale its answer and any history write it has not reached.
  let turn = 0;
  let pending: AbortController | null = null;
  // The newer decision is in place before the older aborts, so a move its abort listener starts is newest.
  const next = (decision: AbortController | null = null) => {
    const old = pending;
    pending = decision;
    const ours = ++turn;
    old?.abort();
    return ours;
  };
  // Checked after next, whose abort listeners can start a move or end the router, and before a write.
  const newest = (ours: number) => ours === turn && !lifetime.aborted;
  lifetime.addEventListener(
    "abort",
    () => {
      pending?.abort();
    },
    { once: true },
  );
  // A Back or Forward question is waiting, about the entry askedAt; no other move is made meanwhile.
  let asking = false;
  let askedAt: string | undefined;
  // The turn of a load the guards approved, which the browser's prompt does not ask about again.
  let approved = -1;
  // The question's turn, which its commit checks is still newest; scope abandons it as it aborts.
  const allowed = (to: URL, scope?: AbortSignal) => {
    const decision = new AbortController();
    const ours = next(decision);
    const { signal } = decision;
    const drop = () => {
      decision.abort();
    };
    scope?.addEventListener("abort", drop, { once: true });
    const dropped = new Promise<false>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          resolve(false);
        },
        { once: true },
      );
    });
    const ask = async (): Promise<boolean> => {
      try {
        for (const g of [...guards]) {
          if (signal.aborted) {
            return false;
          }
          if (guards.has(g) && !(await Promise.race([g.ask(to), dropped]))) {
            return false;
          }
        }
        if (
          !signal.aborted &&
          confirmLeave !== undefined &&
          !(await Promise.race([confirmLeave(to, signal), dropped]))
        ) {
          return false;
        }
        return !signal.aborted;
      } finally {
        // A decided move's signal never aborts.
        scope?.removeEventListener("abort", drop);
        if (pending === decision) {
          pending = null;
        }
      }
    };
    return { ours, yes: ask() };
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

  // A route's canonical address may belong to a more specific route, which is the one
  // shown, so the address written is that route's own, without what it refuses.
  const settled = (route: R, hash: string): { to: URL; parsed: Parsed<R> } => {
    const first = at(routes.href(route));
    const parsed = routes.parse(first.pathname, first.search);
    return { to: at(routes.href(parsed.route) + hash), parsed };
  };

  const canonicalise = (state: unknown): Parsed<R> => {
    const read = routes.parse(location.pathname, location.search);
    if (routes.href(read.route) === page() || lifetime.aborted) {
      return read;
    }
    const { to, parsed } = settled(read.route, location.hash);
    if (routes.isDocument(parsed.route) && !routes.isDocument(read.route)) {
      location.replace(to.href);
    } else {
      history.replaceState(state, "", to.href);
    }
    return { route: parsed.route, dropped: [...read.dropped, ...parsed.dropped] };
  };

  const root = document.documentElement;
  const restoration = history.scrollRestoration;
  // An entry's key survives a replace, so a refused Back or Forward returns to it by key.
  let key = navigation.currentEntry?.key;
  // Claimed before canonicalise, whose history write can start a router from a navigation
  // event, and given back if it throws. An already ended router writes nothing.
  if (!lifetime.aborted) {
    claim[RUNNING] = lifetime;
  }
  let loaded: Parsed<R>;
  try {
    loaded = canonicalise(history.state);
  } catch (error) {
    release();
    throw error;
  }
  const current = signal<Located<R>>({
    ...loaded,
    cause: "load",
    ...savedOf(history.state),
    hash: location.hash,
  });
  // A link guard reading this mark lets a guard's no come before leavePage discards a form.
  let unmark: () => void = () => undefined;
  if (!lifetime.aborted) {
    if (confirmLeave !== undefined) {
      unmark = mark(root, "data-router-links");
    }
    history.scrollRestoration = "manual";
  }

  // Forward needs the entry Back left, whose state popstate no longer
  // reaches, so the live entry follows the reader's scroll and focus. WebKit
  // refuses more than 100 state writes in 10 s (History.cpp,
  // perStateObjectTimeSpanLimit), which a held Tab key reaches: the first
  // move, and one 250 ms after the last write, writes at once, and the moves
  // in between share one write at the window's end.
  let settle: ReturnType<typeof setTimeout> | undefined;
  let wrote = -Infinity;
  const remember = () => {
    history.replaceState(
      { ...ownState(), scroll: { x: window.scrollX, y: window.scrollY }, focus: focusedHref() },
      "",
    );
  };
  const record = () => {
    settle = undefined;
    wrote = performance.now();
    // WebKit can fire this after a traversal moved the live entry and before its popstate.
    if (navigation.currentEntry?.key === key) {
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

  const move = (to: URL, replace: boolean, parsed: Parsed<R>) => {
    leave();
    if (!newest(next())) {
      return false;
    }
    if (replace) {
      history.replaceState({ ...ownState(), scroll: null, focus: null }, "", to.href);
    } else {
      remember();
      history.pushState({ from: page() }, "", to.href);
    }
    // A navigate listener can cancel the write without an error.
    if (location.href !== to.href) {
      return false;
    }
    key = navigation.currentEntry?.key;
    current.value = {
      ...parsed,
      cause: replace ? "replace" : "push",
      scroll: null,
      focus: null,
      hash: to.hash,
    };
    return true;
  };

  // The document that loads replaces this one, so only the left entry's place is kept.
  const enter = (to: URL, replace: boolean) => {
    approved = next();
    if (!newest(approved)) {
      return false;
    }
    if (replace) {
      location.replace(to.href);
      return true;
    }
    leave();
    remember();
    location.assign(to.href);
    return true;
  };

  // A clicked link's dropped values are kept, which the canonical address no longer shows.
  const reach = async (
    route: R,
    hash: string,
    replace: boolean,
    dropped: readonly string[] = [],
    scope?: AbortSignal,
  ) => {
    if (asking) {
      return false;
    }
    const { to, parsed: shown } = settled(route, hash);
    const path = to.pathname + to.search;
    if (path + to.hash === page() + location.hash) {
      return true;
    }
    const parsed = { route: shown.route, dropped: [...dropped, ...shown.dropped] };
    const make = () => {
      if (path !== page() && routes.isDocument(parsed.route)) {
        return enter(to, replace);
      }
      return move(to, replace, parsed);
    };
    // Without a question the move is made before go returns, as a link click expects.
    if (path === page() || !asks()) {
      return make();
    }
    const { ours, yes } = allowed(to, scope);
    return (await yes) && newest(ours) && scope?.aborted !== true && make();
  };

  const go = (route: R, o?: { readonly replace?: boolean; readonly hash?: string }) =>
    lifetime.aborted
      ? Promise.resolve(false)
      : reach(route, fragment(o?.hash), o?.replace === true);

  const guard: Router<R>["guard"] = (ask, life, o) => {
    const bound = AbortSignal.any([lifetime, life]);
    if (bound.aborted) {
      return;
    }
    const g = { ask, pending: o?.pending };
    guards.add(g);
    bound.addEventListener("abort", () => guards.delete(g), { once: true });
  };

  window.addEventListener(
    "beforeunload",
    (event) => {
      if (approved === turn) {
        approved = -1;
      } else if ([...guards].some((g) => g.pending?.() === true)) {
        event.preventDefault();
      }
    },
    { signal: lifetime },
  );

  const arrive = (state: unknown, cause: Cause) => {
    if (!newest(next())) {
      return;
    }
    key = navigation.currentEntry?.key;
    const parsed = canonicalise(state);
    current.value = {
      ...parsed,
      cause,
      ...savedOf(state),
      hash: location.hash,
    };
  };

  // The browser has already moved when popstate fires, so a refusal travels
  // back, and the popstate of that travel landing on the committed entry is swallowed.
  let restoring = false;
  const dialogs = new Set<() => void>();
  const resync = () => {
    for (const sync of dialogs) {
      sync();
    }
  };
  const shownAt = () => routes.href(current.peek().route) + current.peek().hash;
  const restore = () => {
    if (key !== undefined && navigation.currentEntry?.key !== key) {
      restoring = true;
      const back = navigation.traverseTo(key);
      Promise.all([back.committed, back.finished]).catch(() => {
        restoring = false;
      });
    } else if (page() + location.hash !== shownAt()) {
      // A script replaced the committed entry's address, which keeps its key.
      history.replaceState(history.state, "", at(shownAt()).href);
    }
  };

  // A yes for an address a script has since written decides again for the address it is on.
  const decide = (state: unknown) => {
    asking = false;
    const { route } = routes.parse(location.pathname, location.search);
    if (!asks() || routes.href(route) === routes.href(current.peek().route)) {
      arrive(state, "pop");
      return;
    }
    const asked = location.href;
    asking = true;
    askedAt = navigation.currentEntry?.key;
    const { ours, yes } = allowed(new URL(asked));
    void yes
      .catch((error: unknown) => {
        reportError(error);
        return false;
      })
      .then((yes) => {
        if (!newest(ours)) {
          return;
        }
        asking = false;
        if (yes && location.href !== asked) {
          decide(history.state);
        } else if (yes) {
          arrive(history.state, "pop");
        } else {
          restore();
          // current did not change, so a dialog whose close made this Back is shown again here.
          resync();
        }
      });
  };

  // currententrychange fires before popstate, so this names how the popped entry was reached.
  let reached: NavigationType | null = null;
  navigation.addEventListener(
    "currententrychange",
    (event) => {
      reached = event.navigationType;
    },
    { signal: lifetime },
  );

  window.addEventListener(
    "popstate",
    (event) => {
      // A popstate a script dispatches has no currententrychange of its own, so reached is stale.
      const how = event.isTrusted ? reached : null;
      leave();
      if (restoring) {
        restoring = false;
        if (navigation.currentEntry?.key === key) {
          return;
        }
      }
      // A newer entry replaces the question, and the shown one dismisses it.
      if (asking) {
        const at = navigation.currentEntry?.key;
        if (at === key) {
          asking = false;
          next();
          resync();
        } else if (at !== askedAt) {
          decide(event.state);
        }
        return;
      }
      // A script's popstate that moved nothing leaves the shown screen, its place and a waiting go alone.
      if (
        !event.isTrusted &&
        navigation.currentEntry?.key === key &&
        page() + location.hash === shownAt()
      ) {
        return;
      }
      // Besides Back and Forward, only the browser's fragment navigation on this page fires
      // popstate. WebKit keeps a replaced entry's state, whose saved place is from before it.
      if (how === "replace") {
        history.replaceState({ ...ownState(), scroll: null, focus: null }, "");
        arrive(history.state, "replace");
      } else if (how === "push") {
        arrive(event.state, "push");
      } else {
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
      if (!inThisWindow(link)) {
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
      // HTML's "follow the hyperlink" adds the pressed point to an image map's link.
      const to =
        start instanceof HTMLImageElement && start.isMap
          ? new URL(`${url.href}?${point(event.offsetX)},${point(event.offsetY)}`)
          : url;
      if (
        parsed !== null &&
        parsed.route.name !== "not-found" &&
        !routes.isDocument(parsed.route) &&
        // Only the browser's own following sends a ping.
        !link.hasAttribute("ping") &&
        to === url
      ) {
        event.preventDefault();
        reach(parsed.route, url.hash, false, parsed.dropped).catch(reportError);
        return;
      }
      if (!asks()) {
        return;
      }
      event.preventDefault();
      if (asking) {
        return;
      }
      const { ours, yes } = allowed(to);
      yes
        .then((yes) => {
          if (!yes || !newest(ours)) {
            return;
          }
          approved = next();
          leave();
          remember();
          // Clicked again rather than loaded, so the link's rel, referrer policy, target and ping
          // apply. Firefox follows no dispatched click on an image map, so a copy of the link
          // follows its pressed point.
          const follow = to === url ? link : copyAt(link, to);
          passing = follow;
          follow.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }),
          );
          passing = null;
          if (follow !== link) {
            follow.remove();
          }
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
      unmark();
      release();
    },
    { once: true },
  );

  const pageOf = (url: URL) => routes.href(routes.parse(url.pathname, url.search).route);
  const markCurrent = () => {
    const here = routes.href(current.peek().route);
    for (const a of document.querySelectorAll(LINK)) {
      const url = hrefOf(a);
      if (url !== null && url.origin === location.origin && pageOf(url) === here) {
        if (a.getAttribute("aria-current") !== "page") {
          a.setAttribute("aria-current", "page");
        }
      } else if (a.getAttribute("aria-current") === "page") {
        a.removeAttribute("aria-current");
      }
    }
  };

  const shown: Router<R>["shown"] = ({ root, title, inPlace }) => {
    document.title = title;
    markCurrent();
    const { cause, scroll, focus, hash } = current.peek();
    const link =
      focus === null
        ? undefined
        : [...document.querySelectorAll("a[href]")].find((a) => a.getAttribute("href") === focus);
    if (scroll !== null) {
      const to =
        link ?? (cause === "load" || inPlace === true ? null : (root.querySelector("h1") ?? root));
      if (to !== null) {
        focusable(to)?.focus({ preventScroll: true });
      }
      window.scrollTo(scroll.x, scroll.y);
      return;
    }
    if (inPlace === true) {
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

  // The entry Back reaches, by key, while it holds the address this entry was pushed from and
  // this entry was not replaced since.
  const backTo = (path: string): string | null => {
    if (fromOf(history.state) !== path) {
      return null;
    }
    const before = navigation.entries()[(navigation.currentEntry?.index ?? 0) - 1];
    const url = URL.parse(before?.url ?? "");
    return url !== null && url.pathname + url.search === path ? (before?.key ?? null) : null;
  };

  const bindDialog: Router<R>["bindDialog"] = (dialog, { open, close }, life) => {
    const bound = AbortSignal.any([lifetime, life]);
    if (bound.aborted) {
      return;
    }
    const binding = dialog as HTMLDialogElement & Held<typeof BOUND>;
    if (live(binding[BOUND])) {
      throw new Error(
        "router: this dialog is already bound; abort the first binding's lifetime before binding it again",
      );
    }
    binding[BOUND] = bound;
    const ended = () => bound.aborted;
    // The reader's close is being decided: a move, or its refusal, ends it through sync.
    let closing = false;
    // The route has this opening of the dialog: it showed it, or found it open on a matching
    // route at binding. One opened another way is its opener's to close and ask about.
    let owned = false;
    // The router's own showModal or close is running, so its toggle is not another opener's.
    let ours = false;
    // Another opener closed the route's opening, whose close event the router follows.
    let follow = false;
    let unmark: (() => void) | null = null;
    const own = (yes: boolean) => {
      owned = yes;
      if (yes) {
        unmark ??= mark(dialog, "data-router-dialog");
      } else {
        unmark?.();
        unmark = null;
      }
    };
    const show = () => {
      ours = true;
      try {
        dialog.showModal();
      } finally {
        ours = false;
      }
      // A handler showModal runs can end the binding.
      if (!bound.aborted) {
        own(dialog.open);
      }
    };
    const sync = () => {
      closing = false;
      const wanted = open(current.peek().route);
      if (wanted && !dialog.open) {
        show();
      } else if (!wanted && owned) {
        ours = true;
        try {
          dialog.close();
        } finally {
          ours = false;
        }
        own(false);
      }
    };
    dialogs.add(sync);
    bound.addEventListener(
      "abort",
      () => {
        dialogs.delete(sync);
        own(false);
        if (binding[BOUND] === bound) {
          binding[BOUND] = undefined;
        }
      },
      { once: true },
    );
    // The move asks the guards and confirmLeave, and closes the dialog through sync on a yes. Back
    // goes by key, past entries an iframe added; one that does not commit leaves it to retry.
    const leaveRoute = () => {
      closing = true;
      const to = close(current.peek().route);
      const back = backTo(routes.href(to));
      if (back !== null) {
        const travel = navigation.traverseTo(back);
        Promise.all([travel.committed, travel.finished]).catch(() => {
          if (!bound.aborted) {
            sync();
          }
        });
        return;
      }
      void reach(to, "", true, [], bound)
        .catch((error: unknown) => {
          reportError(error);
        })
        .then(() => {
          if (!bound.aborted) {
            sync();
          }
        });
    };
    // Escape, light dismiss and a close command are held while the route has it open, so a
    // refusal leaves it and its form as they were. A request another listener took is its own,
    // and one HTML makes uncancelable closes the dialog, which the close listener follows.
    const request = (event: Event) => {
      if (event.defaultPrevented || !owned || !event.cancelable) {
        return;
      }
      event.preventDefault();
      if (!closing) {
        leaveRoute();
      }
    };
    dialog.addEventListener("cancel", request, { signal: bound });
    dialog.addEventListener(
      "command",
      (event) => {
        if ((event as Event & { readonly command?: string }).command === "close") {
          request(event);
        }
      },
      { signal: bound },
    );
    dialog.addEventListener(
      "beforetoggle",
      (event) => {
        if (ours) {
          return;
        }
        if (event.newState === "closed" && owned) {
          follow = true;
        }
        own(false);
      },
      { signal: bound },
    );
    // A close nothing could hold (a form's submit, dialog.close(), a second Escape with no user
    // activation between) moves the same way, with the dialog shown again so its draft is asked
    // about while open. A later opening by another opener stays its own.
    dialog.addEventListener(
      "close",
      () => {
        if (!follow) {
          return;
        }
        follow = false;
        if (closing) {
          return;
        }
        if (!dialog.open) {
          show();
        }
        if (!bound.aborted) {
          leaveRoute();
        }
      },
      { signal: bound },
    );
    own(dialog.open && open(current.peek().route));
    const stop = subscribe(current, sync);
    // The first sync's showModal can end the binding before subscribe returns.
    if (ended()) {
      stop();
    } else {
      bound.addEventListener("abort", stop, { once: true });
    }
  };

  return { current, go, guard, shown, bindDialog };
}
