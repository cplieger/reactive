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
   * request is held while the router asks, and a close is followed: Back if the entry was pushed
   * from close(route)'s address, else a replace with close(route). A refused or failed move
   * leaves it open, or shows it again.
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

// HTML "get an element's target": without its own, a link takes the first base element's.
const targetOf = (link: Element): string =>
  link.getAttribute("target") ??
  document.querySelector("base[target]")?.getAttribute("target") ??
  "";

// HTML "the rules for choosing a navigable": keywords in any case, then a window's own name.
// Only a top-level window is its own parent.
function inThisWindow(target: string): boolean {
  switch (target.toLowerCase()) {
    case "":
    case "_self":
      return true;
    case "_parent":
    case "_top":
      return window.parent === window;
    case "_blank":
      return false;
    default:
      return target === window.name;
  }
}

// One router follows a document's address: two would each move and ask.
let running = false;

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
  if (running) {
    throw new Error(
      "router: a router already runs on this document; abort the first router's signal before starting another",
    );
  }
  const guards = new Set<{
    readonly ask: (to: URL) => boolean | Promise<boolean>;
    readonly pending: (() => boolean) | undefined;
  }>();
  const asks = () => guards.size > 0 || confirmLeave !== undefined;
  // One decision at a time: a newer move, or a Back or Forward, makes an older answer false
  // and aborts the signal of the decision still being asked.
  let turn = 0;
  let deciding = new AbortController();
  // The newer decision is in place before the older aborts, so a move its abort listener starts is newest.
  const next = (decision = new AbortController()) => {
    const old = deciding;
    deciding = decision;
    const ours = ++turn;
    old.abort();
    return ours;
  };
  lifetime.addEventListener(
    "abort",
    () => {
      deciding.abort();
    },
    { once: true },
  );
  // A Back or Forward question is waiting; no other move is made meanwhile.
  let asking = false;
  // The turn of a load the guards approved, which the browser's prompt does not ask about again.
  let approved = -1;
  const allowed = async (to: URL): Promise<boolean> => {
    const decision = new AbortController();
    next(decision);
    const { signal } = decision;
    const dropped = new Promise<false>((resolve) => {
      signal.addEventListener(
        "abort",
        () => {
          resolve(false);
        },
        { once: true },
      );
    });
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
      if (deciding === decision) {
        deciding = new AbortController();
      }
    }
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
  const current = signal<Located<R>>({
    ...canonicalise(history.state),
    cause: "load",
    ...savedOf(history.state),
    hash: location.hash,
  });
  // Claimed after canonicalise, which can throw. An already ended router writes nothing,
  // since no abort would undo it.
  // A link guard reading this mark lets a guard's no come before leavePage discards a form.
  const marks = confirmLeave !== undefined && !root.hasAttribute("data-router-links");
  if (!lifetime.aborted) {
    running = true;
    lifetime.addEventListener("abort", () => (running = false), { once: true });
    if (marks) {
      root.setAttribute("data-router-links", "");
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
    next();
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
    if (replace) {
      location.replace(to.href);
      return;
    }
    leave();
    remember();
    location.assign(to.href);
  };

  // A clicked link's dropped values are kept, which the canonical address no longer shows.
  const reach = async (
    route: R,
    hash: string,
    replace: boolean,
    dropped: readonly string[] = [],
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
        enter(to, replace);
        return true;
      }
      return move(to, replace, parsed);
    };
    // Without a question the move is made before go returns, as a link click expects.
    if (path === page() || !asks()) {
      return make();
    }
    return (await allowed(to)) && make();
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
    next();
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

  // Pops while a question waits are not asked about, so a yes for an entry
  // the reader has since left decides again for the entry it is on.
  const decide = (state: unknown) => {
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
      if (asking) {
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
      if (!inThisWindow(targetOf(link))) {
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
      allowed(to)
        .then((yes) => {
          if (!yes) {
            return;
          }
          // Firefox follows no dispatched click on an image map, so the router loads it.
          if (to !== url) {
            enter(to, false);
            return;
          }
          leave();
          remember();
          approved = next();
          // Clicked again rather than loaded, so the link's referrer policy and ping apply.
          passing = link;
          link.dispatchEvent(
            new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }),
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
      if (marks) {
        root.removeAttribute("data-router-links");
      }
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

  // Back reaches the address the entry was pushed from only while that entry was not replaced since.
  const backTo = (path: string): boolean => {
    if (fromOf(history.state) !== path) {
      return false;
    }
    const index = navigation.currentEntry?.index ?? 0;
    const before = URL.parse(navigation.entries()[index - 1]?.url ?? "");
    return before !== null && before.pathname + before.search === path;
  };

  const bindDialog: Router<R>["bindDialog"] = (dialog, { open, close }, life) => {
    const bound = AbortSignal.any([lifetime, life]);
    if (bound.aborted) {
      return;
    }
    // The reader's close is being decided: a move, or its refusal, ends it through sync.
    let closing = false;
    // The route has the dialog open. One opened another way is its opener's to close and ask
    // about, so binding a dialog already open on another route leaves its draft alone.
    let owned = false;
    let marked = false;
    const own = (yes: boolean) => {
      owned = yes;
      if (yes && !dialog.hasAttribute("data-router-dialog")) {
        dialog.setAttribute("data-router-dialog", "");
        marked = true;
      } else if (!yes && marked) {
        dialog.removeAttribute("data-router-dialog");
        marked = false;
      }
    };
    const sync = () => {
      closing = false;
      const wanted = open(current.peek().route);
      if (wanted && !dialog.open) {
        dialog.showModal();
      } else if (!wanted && owned && dialog.open) {
        dialog.close();
      }
      own(wanted && dialog.open);
    };
    dialogs.add(sync);
    const stop = subscribe(current, sync);
    bound.addEventListener(
      "abort",
      () => {
        stop();
        dialogs.delete(sync);
        own(false);
      },
      { once: true },
    );
    // The move asks the guards and confirmLeave, and closes the dialog through sync on a yes.
    const leaveRoute = () => {
      closing = true;
      const to = close(current.peek().route);
      if (backTo(routes.href(to))) {
        history.back();
        return;
      }
      void go(to, { replace: true })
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
    // refusal leaves it and its form as they were. A request another listener took is its own.
    const request = (event: Event) => {
      if (event.defaultPrevented || !dialog.open || !owned) {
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
    // A close nothing could hold moves the same way: a form's submit, dialog.close(), and a
    // second Escape with no user activation between, whose cancel HTML makes uncancelable.
    dialog.addEventListener(
      "close",
      () => {
        if (!dialog.open && owned && !closing) {
          leaveRoute();
        }
      },
      { signal: bound },
    );
  };

  return { current, go, guard, shown, bindDialog };
}
