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

  // DEPARTING ELEMENTS GO FIRST, before anything is placed. The walk below runs
  // backwards and skips an element already sitting before the last one it placed; a
  // departing element still in the tree makes every PREDECESSOR's `nextSibling` point at
  // a node about to vanish, so the guard sees a mismatch and re-seats a row nothing
  // changed — which restarts its animations and drops `:hover` and focus. So `onRemove`
  // fires before the survivors are placed, holding its own intact element; only the
  // siblings' positions are not yet final. `key` is still called exactly once per item,
  // and the pairs carry it into the walk so neither loop indexes an array.
  const pairs: [T, string][] = [];
  const wanted = new Set<string>();
  for (const item of items) {
    const k = spec.key(item);
    if (wanted.has(k)) {
      throw new TypeError(`reconcile: the key "${k}" is given twice`);
    }
    pairs.push([item, k]);
    wanted.add(k);
  }
  for (const [k, el] of existing) {
    if (!wanted.has(k)) {
      spec.onRemove?.(el, k);
      remove(el);
      existing.delete(k);
    }
  }

  let target: Node | null = null;
  for (const [item, k] of pairs.reverse()) {
    let el = existing.get(k);
    if (el === undefined) {
      el = spec.mount(item);
      setAttribute(el, KEY_ATTR, k);
    } else {
      existing.delete(k);
      if (spec.update) {
        spec.update(el, item);
      }
    }
    // Skip the move when el is already at its target position: re-inserting a node
    // that is already correctly placed still detaches+reattaches it in the DOM,
    // which blurs a focused input / drops a text selection inside that row.
    if (parentNode(el) !== parent || nextSibling(el) !== target) {
      insertBefore(parent, el, target);
    }
    target = el;
  }
}
