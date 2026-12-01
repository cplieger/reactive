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
  // Departing elements leave before anything is placed, so `onRemove` gets its
  // element intact and the keep set and anchor below see only the survivors.
  for (const [k, el] of existing) {
    if (!at.has(k)) {
      spec.onRemove?.(el, k);
      remove(el);
      existing.delete(k);
    }
  }

  // `present` is the survivors' new indices in their current order. New rows
  // after the last survivor go before `end`, so children without a key that
  // follow the list stay after it.
  const focused = focusedChild(parent);
  const present: number[] = [];
  let held: number | undefined;
  let end: Node | null = null;
  for (let n = firstChild(parent); n !== null; n = nextSibling(n)) {
    const k = nodeType(n) === 1 ? getAttribute(n as Element, KEY_ATTR) : null;
    const i = k === null ? undefined : at.get(k);
    if (k !== null && i !== undefined && existing.get(k) === n) {
      present.push(i);
      held = n === focused ? i : held;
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
