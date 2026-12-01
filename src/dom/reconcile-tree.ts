// Structural tree-diff: reconcile a parent's children against new nodes.
//
// A child the parent HAS corresponds to a child the caller ASKED for by, in
// order: the same node; the same key (a `*-id` attribute over `data-col`,
// same-key siblings pairing in document order); the next unclaimed unkeyed
// child. Each child is claimed at most once, so the tiers cannot disagree.

import {
  attributes,
  childNodes,
  firstChild,
  getAttribute,
  hasAttribute,
  insertBefore,
  nextSibling,
  nodeName,
  nodeType,
  parentNode,
  removeAttribute,
  removeChild,
  setAttribute,
} from "./node-members.js";

const handlerKeysMap = new WeakMap<HTMLElement, Set<string>>();

/** Register an on* handler property key for reconciliation tracking. */
export function trackHandler(el: HTMLElement, key: string): void {
  let keys = handlerKeysMap.get(el);
  if (!keys) {
    keys = new Set();
    handlerKeysMap.set(el, keys);
  }
  keys.add(key);
}

/** Replace a parent's children with the given nodes or strings, reusing each
 *  existing child that corresponds to a requested one, so focus, selection,
 *  scroll and live input state survive. Strings become text nodes, a
 *  `DocumentFragment` contributes its children, `null`/`undefined` are skipped.
 *  A node already in `parent` is moved there unmodified; any other node is a
 *  template whose content may be copied into a reused child, and is never
 *  inserted itself. */
export function patch(
  parent: Node,
  ...children: (string | Node | DocumentFragment | null | undefined)[]
): void {
  const newChildren: Node[] = [];
  for (const child of children) {
    if (child == null) {
      continue;
    }
    if (typeof child === "string") {
      newChildren.push(document.createTextNode(child));
    } else if (nodeType(child) === 11) {
      newChildren.push(...Array.from(childNodes(child)));
    } else {
      newChildren.push(child);
    }
  }
  reconcileChildren(parent, newChildren);
}

/** Reconcile a parent node's children against a new set of child nodes, patching in place.
 *
 * @internal Not on the package's `exports` map. `patch(parent, ...nodes)` is
 * the same call for a `Node[]`, with string, fragment and nullish handling on
 * top.
 */
export function reconcileChildren(parent: Node, newChildren: Node[]): void {
  // A node the caller NAMED is reserved for itself. This is the one fact that
  // keeps the three tiers disjoint: a node already in this parent is seated as
  // itself (tier 1), so tiers 2 and 3 must never hand it to a different child.
  // Without the reservation a node can be claimed twice, and the second claim
  // either removes it as a tag mismatch or patches another child's content into
  // it — which also means reading out of a live sibling this loop has already
  // mutated.
  const named = new Set<Node>(newChildren);

  // Partition the current children ONCE, before any mutation, by the tier
  // allowed to claim them: a keyed child only ever through its key's FIFO queue,
  // an unkeyed one only ever through the positional cursor. Nothing is in both,
  // so tiers 2 and 3 cannot collide, and neither can yield a node twice — a
  // queue consumes by shift, the cursor only moves forward.
  const byKey = new Map<string, Node[]>();
  const positional: Node[] = [];
  for (let node = firstChild(parent); node !== null; node = nextSibling(node)) {
    const key = nodeKey(node);
    if (key) {
      const queue = byKey.get(key);
      if (queue === undefined) {
        byKey.set(key, [node]);
      } else {
        queue.push(node);
      }
    } else {
      positional.push(node);
    }
  }

  // The node currently at the index being resolved. Every branch below seats the
  // resolved child at exactly that index, so the children before it are final
  // and the next reference node is the seated child's next sibling — O(1), where
  // a childNodes.item(i) lookup per step is not. That invariant is also what
  // makes the sweep at the end of the loop exact.
  let ref: Node | null = firstChild(parent);
  let cursor = 0;

  for (const newChild of newChildren) {
    // Tier 1 — the same NODE. A child the caller handed back needs no lookup and
    // no reconciliation: it already IS the requested child, so it falls straight
    // through to being seated as itself below. Short-circuiting the other two
    // tiers is what stops a sibling being claimed as its host — with duplicate
    // keys, the key queue would otherwise skip the reserved node, reach the next
    // one, find it patchable on the shared tag, and let the sweep delete the node
    // the caller actually named.
    let matched: Node | null = null;
    if (parentNode(newChild) !== parent) {
      const key = nodeKey(newChild);
      if (key) {
        // Tier 2 — the same KEY.
        const queue = byKey.get(key);
        while (queue !== undefined && queue.length > 0) {
          const candidate = queue.shift();
          if (candidate !== undefined && !named.has(candidate)) {
            matched = candidate;
            break;
          }
        }
      } else {
        // Tier 3 — the same POSITION.
        while (cursor < positional.length) {
          const candidate = positional[cursor++];
          if (candidate !== undefined && !named.has(candidate)) {
            matched = candidate;
            break;
          }
        }
      }
    }

    if (matched !== null && canPatch(matched, newChild)) {
      // An existing child hosts this one: seat it, then patch it to match. The
      // requested node is a template and is not inserted.
      //
      // Re-inserting a node that is already in place still detaches and
      // reattaches it, which blurs a focused input, so move only when the
      // position actually differs.
      if (ref !== matched) {
        insertBefore(parent, matched, ref);
      }
      const type = nodeType(matched);
      if (type === 3) {
        if (matched.textContent !== newChild.textContent) {
          matched.textContent = newChild.textContent;
        }
      } else if (type === 1) {
        patchAttrs(matched as HTMLElement, newChild as HTMLElement);
        reconcileChildren(matched, Array.from(childNodes(newChild)));
      }
      ref = nextSibling(matched);
    } else {
      // Nothing to reconcile: either the caller handed back a node this parent
      // already has, or nothing corresponds to it, or the tags disagree. Either
      // way the requested node itself is seated here. A child that was matched
      // but not patchable is NOT removed at this point — it now sits at or after
      // `ref`, was consumed so no later index can claim it, and the sweep below
      // takes it. One removal path, not two.
      if (ref !== newChild) {
        insertBefore(parent, newChild, ref);
      }
      ref = nextSibling(newChild);
    }
  }

  // Everything from `ref` on is a child the caller did not ask for. The
  // invariant above makes that exact where comparing counts cannot be: pass one
  // node twice and the requested count exceeds what a tree can hold, leaving a
  // stale sibling behind.
  while (ref !== null) {
    const next = nextSibling(ref);
    removeChild(parent, ref);
    ref = next;
  }
}

function canPatch(oldNode: Node, newNode: Node): boolean {
  const type = nodeType(oldNode);
  if (type !== nodeType(newNode)) {
    return false;
  }
  if (type === 3) {
    return true;
  }
  if (type !== 1) {
    return false;
  }
  return nodeName(oldNode) === nodeName(newNode);
}

function nodeKey(node: Node): string {
  if (nodeType(node) !== 1) {
    return "";
  }
  // A specific entity id (`*-id`) wins over the generic `data-col` key. The
  // `data-col` scan is last-wins: `setAttributeNS` with a foreign namespace can
  // add a second attribute named "data-col", and first-wins would key the node
  // off it, recreating the node instead of reusing it.
  let colKey = "";
  for (const attr of attributes(node as Element)) {
    if (attr.name.endsWith("-id")) {
      return `${attr.name}=${attr.value}`;
    }
    if (attr.name === "data-col") {
      colKey = `${attr.name}=${attr.value}`;
    }
  }
  return colKey;
}

function patchAttrs(oldEl: HTMLElement, newEl: HTMLElement): void {
  // `open` on a details or dialog element is the person's: a summary click, Esc
  // or a `method=dialog` form toggles it, and removing it from a dialog skips
  // close(), leaving a modal one in the top layer
  // (https://html.spec.whatwg.org/multipage/interactive-elements.html#the-dialog-element).
  const name = nodeName(oldEl);
  const keepsOpen = name === "DETAILS" || name === "DIALOG";
  for (const attr of attributes(newEl)) {
    if (keepsOpen && attr.name === "open") {
      continue;
    }
    if (getAttribute(oldEl, attr.name) !== attr.value) {
      setAttribute(oldEl, attr.name, attr.value);
    }
  }
  for (const attr of Array.from(attributes(oldEl))) {
    if (keepsOpen && attr.name === "open") {
      continue;
    }
    if (!hasAttribute(newEl, attr.name)) {
      removeAttribute(oldEl, attr.name);
    }
  }

  // `checked`, `indeterminate`, `selected` and an input's or textarea's `value`
  // are IDL properties whose content attributes are only defaults or absent, so
  // the loops above never reach the live state; without this a re-patch could
  // not turn a checkbox off or replace a field's text. Writing `value` moves the
  // caret, so a consumer that re-renders mid-keystroke must drive the field from
  // an effect; docs/dom.md records the obligation. canPatch guarantees both
  // nodes share a nodeName, so one side picks the branch.
  if (name === "INPUT") {
    const oldInput = oldEl as HTMLInputElement;
    const newInput = newEl as HTMLInputElement;
    // Each `!==` guard is required: a `.value` write sets the dirty-value flag
    // for good, severing the property from its attribute, and on a raw-content
    // field (`type=date`, `number`, `time`, ...) it destroys a half-typed entry.
    // The tests pin the guards through those flags, not through the caret.
    if (oldInput.checked !== newInput.checked) {
      oldInput.checked = newInput.checked;
    }
    if (oldInput.indeterminate !== newInput.indeterminate) {
      oldInput.indeterminate = newInput.indeterminate;
    }
    // A file input's value names the person's chosen files and only accepts
    // "", which drops them
    // (https://html.spec.whatwg.org/multipage/input.html#dom-input-value-filename).
    if (oldInput.type !== "file" && oldInput.value !== newInput.value) {
      oldInput.value = newInput.value;
    }
  } else if (name === "TEXTAREA") {
    const oldArea = oldEl as HTMLTextAreaElement;
    const newArea = newEl as HTMLTextAreaElement;
    if (oldArea.value !== newArea.value) {
      oldArea.value = newArea.value;
    }
  } else if (name === "OPTION") {
    const oldOption = oldEl as HTMLOptionElement;
    const newOption = newEl as HTMLOptionElement;
    if (oldOption.selected !== newOption.selected) {
      oldOption.selected = newOption.selected;
    }
  }

  // Reconcile on* event handler properties (not reflected as attributes).
  const newKeys = handlerKeysMap.get(newEl);
  const oldKeys = handlerKeysMap.get(oldEl);
  if (oldKeys) {
    for (const key of oldKeys) {
      if (!newKeys?.has(key)) {
        (oldEl as unknown as Record<string, unknown>)[key] = null;
      }
    }
  }
  if (newKeys) {
    const oldRec = oldEl as unknown as Record<string, unknown>;
    const newRec = newEl as unknown as Record<string, unknown>;
    // A standard handler is read through its prototype getter, past a form
    // field of the same name; a custom on* key is an own property.
    const proto = Object.getPrototypeOf(newEl) as object;
    for (const key of newKeys) {
      oldRec[key] = key in proto ? Reflect.get(proto, key, newEl) : newRec[key];
    }
    handlerKeysMap.set(oldEl, new Set(newKeys));
  } else if (oldKeys) {
    handlerKeysMap.delete(oldEl);
  }
}
