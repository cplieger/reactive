// Keyed-list DOM reconciliation with mount/update/onRemove lifecycle.
// Identity-preserving: existing elements survive across renders.

import {
  firstChild,
  getAttribute,
  insertBefore,
  nextSibling,
  nodeType,
  parentNode,
  remove,
  setAttribute,
} from "./node-members.js";
import { focusedChild, steady } from "./order.js";

/** Attribute name used to store reconciliation keys on elements. */
export const KEY_ATTR = "data-reconcile-key";

/** Specification for keyed-list reconciliation lifecycle callbacks. */
export interface ReconcileSpec<T> {
  key: (item: T) => string;
  mount: (item: T) => HTMLElement;
  update?: (el: HTMLElement, item: T) => void;
  onRemove?: (el: HTMLElement, key: string) => void;
}

// Where each emptied list ended, so its next rows go back there instead of
// after the children without a key that followed it.
const emptyEnds = new WeakMap<ParentNode, Node | null>();

/** The child after the last row, which stays when departing rows leave. */
function afterRows(parent: ParentNode, existing: ReadonlySet<Node>): Node | null {
  let end: Node | null = null;
  for (let n = firstChild(parent); n !== null; n = nextSibling(n)) {
    if (existing.has(n)) {
      end = nextSibling(n);
    }
  }
  return end;
}

/** Where an emptied list ended, while that child is still there. */
function emptyEnd(parent: ParentNode): Node | null {
  const end = emptyEnds.get(parent) ?? null;
  return end !== null && parentNode(end) === parent ? end : null;
}

/** Reconcile a keyed list of items into a parent node, preserving existing elements by key.
 *  Throws a TypeError naming a key given twice, before the DOM changes. */
export function reconcile<T>(
  parent: ParentNode,
  items: readonly T[],
  spec: ReconcileSpec<T>,
): void {
  const existing = new Map<string, HTMLElement>();
  for (let n = firstChild(parent); n !== null; n = nextSibling(n)) {
    if (nodeType(n) !== 1) {
      continue;
    }
    const el = n as HTMLElement;
    const k = getAttribute(el, KEY_ATTR);
    if (k !== null) {
      existing.set(k, el);
    }
  }

  const pairs: [T, string][] = [];
  const at = new Map<string, number>();
  for (const item of items) {
    const k = spec.key(item);
    if (at.has(k)) {
      throw new TypeError(`reconcile: the key "${k}" is given twice`);
    }
    at.set(k, pairs.length);
    pairs.push([item, k]);
  }
  // New rows after the last survivor go before `end`, so children without a
  // key that follow the list stay after it. With no survivor, `end` is the
  // first child after the departing rows, or where an emptied list ended.
  let end = existing.size > 0 ? afterRows(parent, new Set(existing.values())) : emptyEnd(parent);

  // Departing elements leave before anything is placed, so `onRemove` gets its
  // element intact and the keep set below sees only the survivors.
  for (const [k, el] of existing) {
    if (!at.has(k)) {
      spec.onRemove?.(el, k);
      remove(el);
      existing.delete(k);
    }
  }
  // `onRemove` may have moved it.
  if (end !== null && parentNode(end) !== parent) {
    end = null;
  }
  if (pairs.length === 0) {
    emptyEnds.set(parent, end);
  } else {
    emptyEnds.delete(parent);
  }

  // `present` is the survivors' new indices in their current order.
  const focused = focusedChild(parent);
  const present: number[] = [];
  const held = new Set<number>();
  for (let n = firstChild(parent); n !== null; n = nextSibling(n)) {
    const k = nodeType(n) === 1 ? getAttribute(n as Element, KEY_ATTR) : null;
    const i = k === null ? undefined : at.get(k);
    if (k !== null && i !== undefined && existing.get(k) === n) {
      present.push(i);
      if (n === focused) {
        held.add(i);
      }
      end = nextSibling(n);
    }
  }
  const keep = steady(present, held);

  let next = end;
  for (const [i, [item, k]] of [...pairs.entries()].reverse()) {
    let el = existing.get(k);
    if (el === undefined) {
      el = spec.mount(item);
      setAttribute(el, KEY_ATTR, k);
    } else if (spec.update) {
      spec.update(el, item);
    }
    // A row in `keep` stays put; `order.ts` owns why.
    if (parentNode(el) !== parent || (!keep.has(i) && nextSibling(el) !== next)) {
      insertBefore(parent, el, next);
    }
    next = el;
  }
}
