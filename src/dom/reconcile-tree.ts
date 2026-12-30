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
import { focusedChild, steady } from "./order.js";

const handlerKeysMap = new WeakMap<HTMLElement, Set<string>>();

// The `open` each kept details or dialog last had from a template. A patch
// applies a template's change against it, so an `open` the person toggled
// since stays until the template itself changes.
const templateOpen = new WeakMap<Element, boolean>();

/** Records the template `open` of each details or dialog in `node`, itself
 *  included, that a template has not set yet. */
function noteOpen(node: Node): void {
  if (nodeType(node) !== 1) {
    return;
  }
  const name = nodeName(node);
  if ((name === "DETAILS" || name === "DIALOG") && !templateOpen.has(node as Element)) {
    templateOpen.set(node as Element, hasAttribute(node as Element, "open"));
  }
  for (let n = firstChild(node); n !== null; n = nextSibling(n)) {
    noteOpen(n);
  }
}

/** Opens or closes `el` when the template's `open` differs from the last one.
 *  A dialog goes through show() and close(): removing its attribute skips
 *  close() and leaves a modal one in the top layer
 *  (https://html.spec.whatwg.org/multipage/interactive-elements.html#the-dialog-element). */
function patchOpen(el: HTMLElement, open: boolean): void {
  const last = templateOpen.get(el);
  templateOpen.set(el, open);
  if (last === undefined || last === open) {
    return;
  }
  if (nodeName(el) === "DETAILS") {
    const details = el as HTMLDetailsElement;
    if (details.open !== open) {
      details.open = open;
    }
    return;
  }
  const dialog = el as HTMLDialogElement;
  if (open && !dialog.open) {
    dialog.show();
  } else if (!open && dialog.open) {
    dialog.close();
  }
}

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
export function reconcileChildren(parent: Node, newChildren: Node[], outer?: Chosen): void {
  const isOwn = outer === undefined && ["SELECT", "OPTGROUP"].includes(nodeName(parent));
  const chosen = isOwn ? chosenIn(newChildren) : outer;

  // A node the caller NAMED is reserved for itself (tier 1), so tiers 2 and 3
  // never hand it to another child: a second claim would remove it as a tag
  // mismatch or patch another child's content into it.
  const named = new Set<Node>(newChildren);

  // A keyed child is claimed only through its key's FIFO queue and an unkeyed
  // one only through the cursor, so no child is claimed twice.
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

  // `seats` is the node that ends up at each index, resolved before the tree
  // changes; a node seated as itself is a child for any later mention of it.
  const seats: Node[] = [];
  const hosts: [Node, Node][] = [];
  const seated = new Set<Node>();
  let cursor = 0;

  for (const newChild of newChildren) {
    // Tier 1 — the same NODE, seated as itself. Skipping tiers 2 and 3 for it
    // stops a same-key sibling being claimed as its host and `place` removing
    // the node the caller named.
    let matched: Node | null = null;
    if (parentNode(newChild) !== parent && !seated.has(newChild)) {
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

    // A matched child whose tag disagrees is consumed, so no later index can
    // claim it, and is removed with the children nobody asked for.
    if (matched !== null && canPatch(matched, newChild)) {
      seats.push(matched);
      hosts.push([matched, newChild]);
    } else {
      seats.push(newChild);
      seated.add(newChild);
      noteOpen(newChild);
    }
  }

  place(parent, seats);

  for (const [host, template] of hosts) {
    const type = nodeType(host);
    if (type === 3) {
      if (host.textContent !== template.textContent) {
        host.textContent = template.textContent;
      }
    } else if (type === 1) {
      const isBlank =
        nodeName(template) === "SELECT" && (template as HTMLSelectElement).selectedIndex === -1;
      patchAttrs(host as HTMLElement, template as HTMLElement);
      if (nodeName(host) === "OPTION") {
        patchChosen(host as HTMLOptionElement, template as HTMLOptionElement, chosen);
      }
      reconcileChildren(host, Array.from(childNodes(template)), chosen);
      if (isBlank && (host as HTMLSelectElement).selectedIndex !== -1) {
        (host as HTMLSelectElement).selectedIndex = -1;
      }
    }
  }
  if (isOwn && chosen !== undefined) {
    // The chosen ones first: without any, a select would choose by itself.
    for (const is of [true, false]) {
      for (const option of optionsIn(Array.from(childNodes(parent)))) {
        if (chosen.get(option) === is && option.selected !== is) {
          option.selected = is;
        }
      }
    }
  }
}

/** Which options of a select are to be chosen, read before anything moved. A
 *  select that loses or gets an option may choose another one by itself, and a
 *  patch moves options out of the template's select into the kept one
 *  (https://html.spec.whatwg.org/multipage/form-elements.html#selectedness-setting-algorithm). */
type Chosen = Map<Node, boolean>;

const chosenIn = (nodes: readonly Node[]): Chosen =>
  new Map(optionsIn(nodes).map((option) => [option, option.selected]));

/** The options among `nodes` and in their groups. */
const optionsIn = (nodes: readonly Node[]): readonly HTMLOptionElement[] =>
  nodes.flatMap((node) =>
    nodeName(node) === "OPTION"
      ? [node as HTMLOptionElement]
      : optionsIn(Array.from(childNodes(node))),
  );

/** A kept option takes the template's `selected`, inside a select once all of
 *  them have their places. */
function patchChosen(
  option: HTMLOptionElement,
  template: HTMLOptionElement,
  chosen: Chosen | undefined,
): void {
  if (chosen !== undefined) {
    chosen.set(option, chosen.get(template) === true);
  } else if (option.selected !== template.selected) {
    option.selected = template.selected;
  }
}

/** Makes the children of `parent` exactly `seats`, in order. A node named twice
 *  ends at its last index, as `replaceChildren(a, a)` leaves one `a`. */
function place(parent: Node, seats: readonly Node[]): void {
  const last = new Map<Node, number>(seats.map((n, i) => [n, i]));
  const want = seats.filter((n, i) => last.get(n) === i);
  const order = new Map<Node, number>(want.map((n, i) => [n, i]));
  for (let n = firstChild(parent); n !== null;) {
    const next = nextSibling(n);
    if (!order.has(n)) {
      removeChild(parent, n);
    }
    n = next;
  }
  const present: number[] = [];
  for (let n = firstChild(parent); n !== null; n = nextSibling(n)) {
    const i = order.get(n);
    if (i !== undefined) {
      present.push(i);
    }
  }
  const focused = focusedChild(parent);
  const held = focused === undefined ? undefined : order.get(focused);
  const keep = steady(present, new Set(held === undefined ? [] : [held]));
  let next: Node | null = null;
  for (const [i, n] of [...want.entries()].reverse()) {
    // A child in `keep` stays put; `order.ts` owns why.
    if (parentNode(n) !== parent || (!keep.has(i) && nextSibling(n) !== next)) {
      insertBefore(parent, n, next);
    }
    next = n;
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
  // A summary click, Esc or a `method=dialog` form toggles `open` on a details
  // or dialog, so the attribute loops leave it to patchOpen.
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

  if (keepsOpen) {
    patchOpen(oldEl, hasAttribute(newEl, "open"));
  }

  // `checked`, `indeterminate` and `value` are IDL properties whose attributes
  // are only defaults or absent, so the loops above never reach the live state
  // (docs/dom.md has the caret obligation; patchChosen does an option's
  // `selected`). canPatch guarantees both nodes share a nodeName, so one side
  // picks the branch.
  if (name === "INPUT") {
    const oldInput = oldEl as HTMLInputElement;
    const newInput = newEl as HTMLInputElement;
    // Each `!==` guard is required: a `.value` write sets the dirty-value flag
    // for good, and on a raw-content field (`type=date`, `number`, `time`, ...)
    // it destroys a half-typed entry.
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
  }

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
