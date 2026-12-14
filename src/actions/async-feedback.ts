import { parentNode } from "../dom/node-members.js";

const RESET_MS = 1200;

/** Whether `node` is a shadow-including ancestor of `of`, the relation the
 *  DOM checks before it lets `replaceChildren` move a node into `of`.
 *  `Node.contains` stops at a shadow root. */
function wraps(node: Node, of: Node): boolean {
  for (let at: Node | null = of; at !== null;) {
    if (at === node) {
      return true;
    }
    at = parentNode(at) ?? (at instanceof ShadowRoot ? at.host : null);
  }
  return false;
}

/** A fragment empties into the button and leaves nothing to track, so its
 *  nodes go into one wrapper that lays out as if it were not there. */
function asOneNode(node: Node): Node {
  if (node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) {
    return node;
  }
  const wrapper = document.createElement("span");
  wrapper.style.display = "contents";
  wrapper.append(node);
  return wrapper;
}

// The restore of a cycle whose outcome is still up, in its timed hold
// or persisted, so the next cycle starts from the button's own content.
const held = new WeakMap<HTMLButtonElement, () => void>();

// Keyed on this, not `data-async-status`, so a persisted outcome
// (resetMs<=0) can't permanently block re-dispatch.
const inFlight = new WeakSet<HTMLButtonElement>();

/** Options for {@link withAsyncFeedback}. The three renderers are required: the
 *  cycle draws nothing of its own. */
export interface AsyncFeedbackOptions {
  /** How long the outcome node stays, in ms, before the content reverts.
   *  Default 1200; `<= 0` keeps it indefinitely (the button still re-enables,
   *  but `data-async-status` keeps its terminal value). */
  resetMs?: number;
  /** When true, prepend the pending node before the existing content (e.g.
   *  "⟳ Cloning…") instead of replacing the content with just that node.
   *  Default false (icon-only replace). Ignored when {@link target} is set. */
  keepLabel?: boolean;
  /** Drive a single child slot via element replacement
   *  (`current.replaceWith(next)`) instead of the button's whole content;
   *  other children of `btn` are untouched. The original node is restored at
   *  the reset, or by the next call when the outcome persists. Each renderer
   *  returns one element or text node; a fragment is refused. Expected to be
   *  a descendant of `btn` (not validated). `keepLabel` is ignored when set. */
  target?: HTMLElement;
  /** Pending-state node factory. Returns a fresh node per call. */
  renderPending: () => Node;
  /** Success-outcome node factory. Returns a fresh node per call. */
  renderSuccess: () => Node;
  /** Error-outcome node factory. Returns a fresh node per call. */
  renderError: () => Node;
}

type Renderers = Pick<AsyncFeedbackOptions, "renderPending" | "renderSuccess" | "renderError">;

/** A copy of the three renderers, or a `TypeError` when any is not a function. */
function validRenderers(v: unknown): Renderers {
  const { renderPending, renderSuccess, renderError } = (v ?? {}) as {
    readonly [K in keyof Renderers]?: unknown;
  };
  if (
    typeof renderPending !== "function" ||
    typeof renderSuccess !== "function" ||
    typeof renderError !== "function"
  ) {
    throw new TypeError(
      "withAsyncFeedback: renderPending, renderSuccess and renderError must be functions",
    );
  }
  return { renderPending, renderSuccess, renderError } as Renderers;
}

/** Run `fn` through the button's busy, outcome and rest cycle, drawn by the renderers. While `fn`
 *  runs the button is disabled, `aria-busy="true"` and `data-async-status="pending"`; the outcome
 *  shows with `success` or `error` and the button's own `aria-busy`; at rest `data-async-status` is
 *  removed (kept when `resetMs <= 0`). A missing renderer rejects with a `TypeError` before the
 *  button changes; a rejection from `fn` and a renderer that throws resolve. A call made while `fn`
 *  runs is ignored; one made while the outcome is up takes it down first. The button's own nodes go
 *  back, the same nodes, unless the app wrote its own content over the outcome. */
export async function withAsyncFeedback(
  btn: HTMLButtonElement,
  fn: () => Promise<unknown>,
  opts: AsyncFeedbackOptions,
): Promise<void> {
  // Checked first: a JavaScript caller can omit them, and the button stays as it was.
  const { renderPending, renderSuccess, renderError } = validRenderers(opts);
  // `data-async-status` would deadlock the persist path, whose terminal
  // status is never cleared.
  if (inFlight.has(btn)) {
    return;
  }
  inFlight.add(btn);

  // An outcome still up from the previous cycle comes down first, so this cycle
  // reads the button's own content and state as its original.
  const prev = held.get(btn);
  if (prev !== undefined) {
    held.delete(btn);
    prev();
  }

  // `originalTarget` keeps the exact node so a non-persist reset restores it;
  // `currentSlot` tracks whichever node currently occupies the slot.
  const target = opts.target;
  const useTarget = target !== undefined;
  const originalTarget: ChildNode | null = useTarget ? target : null;
  let currentSlot: ChildNode | null = useTarget ? target : null;

  // The slot holds one node, so a fragment, which empties into the page and
  // leaves nothing to swap next, is refused before anything changes.
  const swapSlot = (next: Node): void => {
    if (currentSlot === null) {
      return;
    }
    if (next.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
      throw new TypeError("a target renderer must return an element or a text node");
    }
    currentSlot.replaceWith(next);
    currentSlot = next as ChildNode;
  };

  const origNodes = useTarget ? [] : [...btn.childNodes];
  const origDisabled = btn.disabled;
  const origAriaBusy = btn.getAttribute("aria-busy");
  // Captured before disabling: `btn.disabled = true` below blurs the button.
  const hadFocus = document.activeElement === btn;

  const restoreDisabled = (): void => {
    if (btn.disabled !== origDisabled) {
      btn.disabled = origDisabled;
    }
  };

  const restoreAriaBusy = (): void => {
    if (origAriaBusy === null) {
      btn.removeAttribute("aria-busy");
    } else if (btn.getAttribute("aria-busy") !== origAriaBusy) {
      btn.setAttribute("aria-busy", origAriaBusy);
    }
  };

  // Only restores if focus has not since moved to a competing element.
  const restoreFocus = (): void => {
    if (hadFocus && btn.isConnected && !btn.disabled) {
      const active = document.activeElement;
      if (active === null || active === document.body) {
        btn.focus();
      }
    }
  };

  // The node this cycle last put in the button, if any. The button's own
  // nodes go back only while it is still there: content the app wrote since
  // is the app's.
  let shownNode: Node | null = null;

  // Puts the button's own nodes back, as they were before the call. A former
  // child that now contains the button cannot go back inside it, so the
  // content then stays as it is.
  const restoreContent = (): void => {
    if (useTarget) {
      if (currentSlot !== null && originalTarget !== null) {
        currentSlot.replaceWith(originalTarget);
        currentSlot = originalTarget;
      }
    } else if (
      shownNode !== null &&
      shownNode.parentNode === btn &&
      !origNodes.some((n) => wraps(n, btn))
    ) {
      btn.replaceChildren(...origNodes);
    }
  };

  btn.dataset["asyncStatus"] = "pending";
  if (!btn.disabled) {
    btn.disabled = true;
  }
  if (btn.getAttribute("aria-busy") !== "true") {
    btn.setAttribute("aria-busy", "true");
  }
  try {
    const pending = useTarget ? renderPending() : asOneNode(renderPending());
    if (useTarget) {
      swapSlot(pending);
    } else if (opts.keepLabel === true) {
      btn.prepend(pending, document.createTextNode(" "));
    } else {
      btn.replaceChildren(pending);
    }
    shownNode = pending;
  } catch (e) {
    // The call still runs; the button shows its own content meanwhile.
    console.error("[actions] withAsyncFeedback renderPending threw", e);
  }

  let ok = true;
  try {
    await fn();
  } catch {
    ok = false;
  }

  // The async op may have removed btn from the DOM (e.g. a re-rendered list).
  // The new DOM already reflects the result, so no outcome shows, but the
  // button is left as it was, in case the app puts it back.
  if (!btn.isConnected) {
    inFlight.delete(btn);
    restoreContent();
    restoreDisabled();
    restoreAriaBusy();
    delete btn.dataset["asyncStatus"];
    return;
  }

  btn.dataset["asyncStatus"] = ok ? "success" : "error";
  let shown = true;
  try {
    const rendered = ok ? renderSuccess() : renderError();
    const outcome = useTarget ? rendered : asOneNode(rendered);
    if (useTarget) {
      swapSlot(outcome);
    } else {
      btn.replaceChildren(outcome);
    }
    shownNode = outcome;
  } catch (e) {
    shown = false;
    console.error(`[actions] withAsyncFeedback ${ok ? "renderSuccess" : "renderError"} threw`, e);
  }
  restoreAriaBusy();
  inFlight.delete(btn);

  // With no outcome to hold, the button goes back to its content at once.
  if (!shown) {
    restoreContent();
    restoreDisabled();
    delete btn.dataset["asyncStatus"];
    restoreFocus();
    return;
  }

  // `resetMs <= 0` persists: no revert timer, but re-enable now since no
  // later callback will.
  const reset = opts.resetMs ?? RESET_MS;
  if (reset <= 0) {
    restoreDisabled();
    held.set(btn, restoreContent);
    restoreFocus();
    return;
  }

  const finish = (): void => {
    restoreContent();
    restoreDisabled();
    delete btn.dataset["asyncStatus"];
  };
  // A button the app removed during the hold is restored too, in case it is
  // put back; restoreFocus does nothing while it is out of the document.
  const timerId = setTimeout(() => {
    held.delete(btn);
    finish();
    restoreFocus();
  }, reset);
  held.set(btn, () => {
    clearTimeout(timerId);
    finish();
    restoreFocus();
  });
}
