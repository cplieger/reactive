// Structural tree-diff: patch / reconcileChildren / trackHandler.
import { describe, it, expect, vi } from "vitest";
import { el } from "../index.js";
import { patch, reconcileChildren, trackHandler } from "./reconcile-tree.js";
import { attributeWrites } from "../test-helpers/writes.js";

describe("patch", () => {
  it("patches text content", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    parent.appendChild(document.createTextNode("old"));
    patch(parent, "new");
    expect(parent.textContent).toBe("new");
  });

  it("patches attributes", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const child = document.createElement("span");
    child.setAttribute("class", "a");
    parent.appendChild(child);
    const newChild = document.createElement("span");
    newChild.setAttribute("class", "b");
    patch(parent, newChild);
    expect(parent.children[0]!.getAttribute("class")).toBe("b");
    expect(parent.children.length).toBe(1);
  });

  it("adds and removes children", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    patch(parent, document.createElement("p"), document.createElement("p"));
    expect(parent.children.length).toBe(2);
    patch(parent, document.createElement("p"));
    expect(parent.children.length).toBe(1);
  });

  it("keys nodes by data-col (reuses matched nodes across re-patch)", () => {
    expect.assertions(3);
    const parent = document.createElement("tr");
    const title = document.createElement("td");
    title.setAttribute("data-col", "title");
    title.textContent = "T";
    const actions = document.createElement("td");
    actions.setAttribute("data-col", "actions");
    actions.textContent = "A";
    parent.append(title, actions);

    const nTitle = document.createElement("td");
    nTitle.setAttribute("data-col", "title");
    nTitle.textContent = "T2";
    const nActions = document.createElement("td");
    nActions.setAttribute("data-col", "actions");
    nActions.textContent = "A2";
    patch(parent, nTitle, nActions);

    // Matched by data-col → original nodes reused, content patched in place.
    expect(parent.children[0]).toBe(title);
    expect(parent.children[1]).toBe(actions);
    expect(title.textContent).toBe("T2");
  });
});

describe("patchAttrs handler reconciliation", () => {
  it("removes stale handlers on patch", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    const oldEl = document.createElement("button");
    const handler = vi.fn();
    (oldEl as unknown as Record<string, unknown>)["onclick"] = handler;
    trackHandler(oldEl, "onclick");
    parent.appendChild(oldEl);

    const newEl = document.createElement("button");
    // no handler registered on newEl
    patch(parent, newEl);

    expect((parent.children[0] as unknown as Record<string, unknown>)["onclick"]).toBeNull();
  });

  it("copies new handlers on patch", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    const oldEl = document.createElement("button");
    parent.appendChild(oldEl);

    const newEl = document.createElement("button");
    const handler = vi.fn();
    (newEl as unknown as Record<string, unknown>)["onmouseover"] = handler;
    trackHandler(newEl, "onmouseover");

    patch(parent, newEl);

    expect((parent.children[0] as unknown as Record<string, unknown>)["onmouseover"]).toBe(handler);
  });

  it("updates handler reference on patch", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const oldEl = document.createElement("button");
    const oldHandler = vi.fn();
    (oldEl as unknown as Record<string, unknown>)["onclick"] = oldHandler;
    trackHandler(oldEl, "onclick");
    parent.appendChild(oldEl);

    const newEl = document.createElement("button");
    const newHandler = vi.fn();
    (newEl as unknown as Record<string, unknown>)["onclick"] = newHandler;
    trackHandler(newEl, "onclick");

    patch(parent, newEl);

    const result = (parent.children[0] as unknown as Record<string, unknown>)["onclick"];
    expect(result).toBe(newHandler);
    expect(result).not.toBe(oldHandler);
  });
});

describe("patch / reconcileChildren: edge cases", () => {
  it("null/undefined children in patch are skipped", () => {
    const parent = document.createElement("div");
    patch(parent, null, undefined, "hello", null);
    expect(parent.textContent).toBe("hello");
    expect(parent.childNodes.length).toBe(1);
  });

  it("text vs element swap", () => {
    const parent = document.createElement("div");
    parent.appendChild(document.createTextNode("old text"));
    const newEl = document.createElement("span");
    newEl.textContent = "new element";
    patch(parent, newEl);
    expect(parent.children.length).toBe(1);
    expect(parent.children[0]!.tagName).toBe("SPAN");
  });

  it("element vs text swap", () => {
    const parent = document.createElement("div");
    parent.appendChild(document.createElement("span"));
    patch(parent, "just text");
    expect(parent.childNodes.length).toBe(1);
    expect(parent.childNodes[0]!.nodeType).toBe(3); // text node
    expect(parent.textContent).toBe("just text");
  });

  it("keyed reorder preserves identity", () => {
    const parent = document.createElement("div");
    const a = document.createElement("div");
    a.setAttribute("data-id", "a");
    a.textContent = "A";
    const b = document.createElement("div");
    b.setAttribute("data-id", "b");
    b.textContent = "B";
    const c = document.createElement("div");
    c.setAttribute("data-id", "c");
    c.textContent = "C";
    parent.appendChild(a);
    parent.appendChild(b);
    parent.appendChild(c);

    // Reorder: c, a, b
    const newC = document.createElement("div");
    newC.setAttribute("data-id", "c");
    newC.textContent = "C!";
    const newA = document.createElement("div");
    newA.setAttribute("data-id", "a");
    newA.textContent = "A!";
    const newB = document.createElement("div");
    newB.setAttribute("data-id", "b");
    newB.textContent = "B!";
    reconcileChildren(parent, [newC, newA, newB]);

    // Identity preserved
    expect(parent.childNodes[0]).toBe(c);
    expect(parent.childNodes[1]).toBe(a);
    expect(parent.childNodes[2]).toBe(b);
    // Content patched
    expect(c.textContent).toBe("C!");
    expect(a.textContent).toBe("A!");
    expect(b.textContent).toBe("B!");
  });

  it("DocumentFragment children are flattened in patch", () => {
    const parent = document.createElement("div");
    const frag = document.createDocumentFragment();
    frag.appendChild(document.createTextNode("one"));
    frag.appendChild(document.createTextNode("two"));
    patch(parent, frag);
    expect(parent.childNodes.length).toBe(2);
    expect(parent.textContent).toBe("onetwo");
  });
});

describe("patch / reconcileChildren: clearing and text updates", () => {
  it("patch with only null/undefined children clears existing content", () => {
    const parent = document.createElement("div");
    parent.textContent = "hello";
    patch(parent, null, undefined);
    expect(parent.childNodes.length).toBe(0);
  });

  it("reconcileChildren updates a text node in place", () => {
    const parent = document.createElement("div");
    parent.appendChild(document.createTextNode("old"));
    reconcileChildren(parent, [document.createTextNode("new")]);
    expect(parent.textContent).toBe("new");
  });
});

describe("reconcileChildren: mixed keyed/unkeyed siblings", () => {
  function keyedDiv(id: string, text: string): HTMLDivElement {
    const d = document.createElement("div");
    d.setAttribute("data-id", id);
    d.textContent = text;
    return d;
  }
  function plainDiv(text: string): HTMLDivElement {
    const d = document.createElement("div");
    d.textContent = text;
    return d;
  }

  it("an unkeyed new node never matches (corrupts) a keyed old node", () => {
    // Old: a single keyed div. New: an unkeyed div FOLLOWED by that keyed div.
    // The unkeyed new node must be inserted as its own node while the keyed old
    // node is reused by key — not patched onto by the unkeyed node (which would
    // strip the key and drop the unkeyed node entirely).
    const parent = document.createElement("div");
    const keyed = keyedDiv("k", "K");
    parent.appendChild(keyed);

    reconcileChildren(parent, [plainDiv("X"), keyedDiv("k", "K2")]);

    expect(parent.children.length).toBe(2);
    expect(parent.children[0]!.textContent).toBe("X");
    expect(parent.children[0]!.hasAttribute("data-id")).toBe(false);
    // Keyed node reused by key (identity preserved), patched, key retained.
    expect(parent.children[1]).toBe(keyed);
    expect(parent.children[1]!.getAttribute("data-id")).toBe("k");
    expect(parent.children[1]!.textContent).toBe("K2");
  });

  it("unkeyed nodes match the next unkeyed old node by position, skipping keyed ones", () => {
    // Old: [unkeyed A, keyed K, unkeyed B]. New: [unkeyed X, keyed K, unkeyed Y].
    // X reuses A, Y reuses B (skipping the keyed node between them), K reused by
    // key — every node's identity is preserved and only content is patched.
    const parent = document.createElement("div");
    const a = plainDiv("A");
    const k = keyedDiv("k", "K");
    const b = plainDiv("B");
    parent.append(a, k, b);

    reconcileChildren(parent, [plainDiv("X"), keyedDiv("k", "K2"), plainDiv("Y")]);

    expect(parent.children.length).toBe(3);
    expect(parent.children[0]).toBe(a);
    expect(parent.children[0]!.textContent).toBe("X");
    expect(parent.children[1]).toBe(k);
    expect(parent.children[1]!.textContent).toBe("K2");
    expect(parent.children[2]).toBe(b);
    expect(parent.children[2]!.textContent).toBe("Y");
  });

  it("reuses an unkeyed node in place by position (identity preserved, content patched)", () => {
    const parent = document.createElement("div");
    const orig = plainDiv("A");
    parent.appendChild(orig);

    reconcileChildren(parent, [plainDiv("B")]);

    // Positional reuse: same node kept and content patched, not replaced.
    expect(parent.children[0]).toBe(orig);
    expect(parent.children[0]!.textContent).toBe("B");
  });
});

describe("reconcileChildren: mixed keyed/unkeyed reorder and removal", () => {
  // __mark tags each node with a stable identity label so a single hardcoded
  // snapshot asserts BOTH node reuse (identity) and the patched content.
  type Marked = Element & { __mark?: string };
  interface Row {
    tag: string;
    key: string | null;
    text: string | null;
    mark: string;
  }
  function keyedDiv(id: string, text: string, mark: string): HTMLDivElement {
    const d = document.createElement("div");
    d.setAttribute("data-id", id);
    d.textContent = text;
    (d as Marked).__mark = mark;
    return d;
  }
  function plainDiv(text: string, mark: string): HTMLDivElement {
    const d = document.createElement("div");
    d.textContent = text;
    (d as Marked).__mark = mark;
    return d;
  }
  function snapshot(parent: Element): Row[] {
    return Array.from(parent.children).map((c) => ({
      tag: c.tagName,
      key: c.getAttribute("data-id"),
      text: c.textContent,
      mark: (c as Marked).__mark ?? "FRESH",
    }));
  }

  const cases = [
    {
      name: "unkeyed positional match moves to front when a keyed sibling reorders behind it",
      build: (): HTMLDivElement[] => [keyedDiv("k", "K", "o0"), plainDiv("A", "o1")],
      next: (): HTMLDivElement[] => [plainDiv("A2", "n0"), keyedDiv("k", "K2", "n1")],
      expected: [
        { tag: "DIV", key: null, text: "A2", mark: "o1" },
        { tag: "DIV", key: "k", text: "K2", mark: "o0" },
      ],
    },
    {
      name: "skip-loop reuses first unkeyed old node, keyed reused, surplus unkeyed removed",
      build: (): HTMLDivElement[] => [
        plainDiv("A", "o0"),
        plainDiv("B", "o1"),
        keyedDiv("k", "K", "o2"),
      ],
      next: (): HTMLDivElement[] => [plainDiv("X", "n0"), keyedDiv("k", "K2", "n1")],
      expected: [
        { tag: "DIV", key: null, text: "X", mark: "o0" },
        { tag: "DIV", key: "k", text: "K2", mark: "o2" },
      ],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      const parent = document.createElement("div");
      parent.append(...c.build());
      reconcileChildren(parent, c.next());
      expect(snapshot(parent)).toEqual(c.expected);
    });
  }
});

describe("reconcileChildren: recursive reconcile through a reused unkeyed subtree", () => {
  it("reorders mixed keyed/unkeyed grandchildren inside a positionally-reused unkeyed parent", () => {
    const parent = document.createElement("div");
    const wrapper = document.createElement("div");
    const childKeyed = document.createElement("div");
    childKeyed.setAttribute("data-id", "c");
    childKeyed.textContent = "C";
    const childPlain = document.createElement("div");
    childPlain.textContent = "U";
    wrapper.append(childKeyed, childPlain);
    parent.appendChild(wrapper);

    const nWrapper = document.createElement("div");
    const nPlain = document.createElement("div");
    nPlain.textContent = "U2";
    const nKeyed = document.createElement("div");
    nKeyed.setAttribute("data-id", "c");
    nKeyed.textContent = "C2";
    nWrapper.append(nPlain, nKeyed);

    reconcileChildren(parent, [nWrapper]);

    // Top-level unkeyed wrapper reused by position.
    expect(parent.children[0]).toBe(wrapper);
    // Grandchildren: unkeyed U reused and moved to front, keyed C reused; both patched.
    expect(wrapper.children[0]).toBe(childPlain);
    expect(wrapper.children[0]!.textContent).toBe("U2");
    expect(wrapper.children[0]!.hasAttribute("data-id")).toBe(false);
    expect(wrapper.children[1]).toBe(childKeyed);
    expect(wrapper.children[1]!.getAttribute("data-id")).toBe("c");
    expect(wrapper.children[1]!.textContent).toBe("C2");
  });
});

describe("reconcileChildren: !canPatch on a positionally-displaced match (cycle-3 regression)", () => {
  it("unkeyed type-mismatched new node lands at index 0 and the stale keyed node it sits behind is dropped: [div#k, span] -> [div]", () => {
    const parent = document.createElement("div");
    const keyed = document.createElement("div");
    keyed.setAttribute("data-id", "k");
    keyed.textContent = "K";
    const span = document.createElement("span");
    span.textContent = "S";
    parent.append(keyed, span);

    const fresh = document.createElement("div");
    fresh.textContent = "D";
    reconcileChildren(parent, [fresh]);

    // Pre-fix replaceChild left the new <div> at the span's DOM index (1), where the
    // trailing-removal loop then deleted it -- dropping the new node and keeping the
    // stale keyed node. The fix inserts at index 0 and removes the stale node.
    expect(parent.children.length).toBe(1);
    expect(parent.children[0]).toBe(fresh);
    expect(parent.children[0]!.tagName).toBe("DIV");
    expect(parent.children[0]!.hasAttribute("data-id")).toBe(false);
    expect(parent.children[0]!.textContent).toBe("D");
  });

  it("unkeyed mismatched replacement lands at index 0 while a following keyed node is reused at a later index: [div#k, span] -> [p, div#k]", () => {
    const parent = document.createElement("div");
    const keyedNode = document.createElement("div");
    keyedNode.setAttribute("data-id", "k");
    keyedNode.textContent = "K";
    const span = document.createElement("span");
    span.textContent = "S";
    parent.append(keyedNode, span);

    const p = document.createElement("p");
    p.textContent = "P";
    const nKeyed = document.createElement("div");
    nKeyed.setAttribute("data-id", "k");
    nKeyed.textContent = "K2";
    reconcileChildren(parent, [p, nKeyed]);

    expect(parent.children.length).toBe(2);
    expect(parent.children[0]!.tagName).toBe("P");
    expect(parent.children[0]!.textContent).toBe("P");
    expect(parent.children[0]!.hasAttribute("data-id")).toBe(false);
    expect(parent.children[1]).toBe(keyedNode);
    expect(parent.children[1]!.getAttribute("data-id")).toBe("k");
    expect(parent.children[1]!.textContent).toBe("K2");
  });

  it("keyed type-change reorder + trailing surplus: [div#a, span#k, p] -> [div#k, div#a]", () => {
    const parent = document.createElement("div");
    const a = document.createElement("div");
    a.setAttribute("data-id", "a");
    a.textContent = "A";
    const spanK = document.createElement("span");
    spanK.setAttribute("data-id", "k");
    spanK.textContent = "K";
    const p = document.createElement("p");
    parent.append(a, spanK, p);

    const divK = document.createElement("div");
    divK.setAttribute("data-id", "k");
    divK.textContent = "K2";
    const nA = document.createElement("div");
    nA.setAttribute("data-id", "a");
    nA.textContent = "A2";
    reconcileChildren(parent, [divK, nA]);

    expect(parent.children.length).toBe(2);
    expect(parent.children[0]).toBe(divK);
    expect(parent.children[0]!.textContent).toBe("K2");
    expect(parent.children[1]).toBe(a);
    expect(parent.children[1]!.getAttribute("data-id")).toBe("a");
    expect(parent.children[1]!.textContent).toBe("A2");
  });
});

describe("reconcileChildren: a new child list that overlaps the parent's own children", () => {
  // Re-rendering a parent with its OWN current children reordered — a drag-and-drop
  // or a sort, where the caller hands back the nodes it already has — is the shape
  // the positional scan gets wrong. `oldChildren` is a snapshot taken before the
  // loop, so a node already placed as the resolved child for an earlier index is
  // still sitting in the snapshot at its original slot and can be handed back as
  // the positional match for a later index. Both things the loop then does with a
  // match lose a child the caller asked for: a tag mismatch removes it, and a tag
  // MATCH patches over it and never inserts the node that was actually requested.
  // The keyed path is immune because each key is consumed from a FIFO queue.

  it("keeps both children when its own two are swapped: [p, span] -> [span, p]", () => {
    const parent = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "P";
    const span = document.createElement("span");
    span.textContent = "S";
    parent.append(p, span);

    reconcileChildren(parent, [span, p]);

    expect(parent.childNodes.length).toBe(2);
    expect(parent.childNodes[0]).toBe(span);
    expect(parent.childNodes[1]).toBe(p);
    expect(parent.textContent).toBe("SP");
  });

  it("keeps both children through patch() when an element and a text node swap", () => {
    const parent = document.createElement("div");
    const button = document.createElement("button");
    button.textContent = "B";
    const text = document.createTextNode("T");
    parent.append(button, text);

    patch(parent, text, button);

    expect(parent.childNodes.length).toBe(2);
    expect(parent.childNodes[0]).toBe(text);
    expect(parent.childNodes[1]).toBe(button);
  });

  it("inserts a fresh sibling that shares a tag with an already-placed own child: [p, span] -> [span, span']", () => {
    // The witness that the removal is not the whole defect: every removeChild in
    // this pass is legitimate (the <p> really is unwanted), yet a child is still
    // lost. The scan hands `span` back at index 1 after it was placed at index 0,
    // canPatch(span, span') SUCCEEDS on the shared tag, and the branch patches
    // `span` with the fresh node's content instead of inserting the fresh node.
    const parent = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "P";
    const span = document.createElement("span");
    span.textContent = "S";
    parent.append(p, span);

    const fresh = document.createElement("span");
    fresh.textContent = "F";
    reconcileChildren(parent, [span, fresh]);

    expect(parent.childNodes.length).toBe(2);
    expect(parent.childNodes[0]).toBe(span);
    expect(parent.childNodes[0]?.textContent).toBe("S");
    expect(parent.childNodes[1]?.nodeName).toBe("SPAN");
    expect(parent.childNodes[1]?.textContent).toBe("F");
  });

  it("keeps all three children when its own three are reversed: [p, span, b] -> [b, span, p]", () => {
    const parent = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "P";
    const span = document.createElement("span");
    span.textContent = "S";
    const b = document.createElement("b");
    b.textContent = "B";
    parent.append(p, span, b);

    reconcileChildren(parent, [b, span, p]);

    expect(parent.childNodes.length).toBe(3);
    expect(parent.childNodes[0]).toBe(b);
    expect(parent.childNodes[1]).toBe(span);
    expect(parent.childNodes[2]).toBe(p);
  });

  it("still removes an own child the new list drops: [p, span, b] -> [b, p]", () => {
    const parent = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "P";
    const span = document.createElement("span");
    span.textContent = "S";
    const b = document.createElement("b");
    b.textContent = "B";
    parent.append(p, span, b);

    reconcileChildren(parent, [b, p]);

    expect(parent.childNodes.length).toBe(2);
    expect(parent.childNodes[0]).toBe(b);
    expect(parent.childNodes[1]).toBe(p);
    expect(span.parentNode).toBeNull();
  });
});

describe("reconcileChildren: nodeKey precedence and duplicate keys", () => {
  it("a specific *-id attribute wins over a preceding generic data-col", () => {
    // Live pattern: a cell carrying BOTH keys (data-col="badges" +
    // data-cov-id="<entity>") must key by entity id — a different entity's
    // cell must not key-match it just because the column matches.
    const parent = document.createElement("tr");
    const cell = document.createElement("td");
    cell.setAttribute("data-col", "badges");
    cell.setAttribute("data-cov-id", "movie-1");
    cell.textContent = "one";
    parent.appendChild(cell);

    const other = document.createElement("td");
    other.setAttribute("data-col", "badges");
    other.setAttribute("data-cov-id", "movie-2");
    other.textContent = "two";
    reconcileChildren(parent, [other]);

    // Pre-fix both keyed as data-col=badges, so movie-2 patched onto
    // movie-1's node. Now the entity id decides: no match, node replaced.
    expect(parent.children.length).toBe(1);
    expect(parent.children[0]).toBe(other);
    expect(parent.children[0]!.getAttribute("data-cov-id")).toBe("movie-2");

    // Same entity id across a re-patch → matched, identity preserved.
    const update = document.createElement("td");
    update.setAttribute("data-col", "badges");
    update.setAttribute("data-cov-id", "movie-2");
    update.textContent = "two!";
    reconcileChildren(parent, [update]);
    expect(parent.children[0]).toBe(other);
    expect(other.textContent).toBe("two!");
  });

  it("duplicate-key siblings match in document order — identity preserved, no churn", () => {
    // Live pattern: two data-col="meta" cells (year + language) in one row.
    const parent = document.createElement("tr");
    const year = document.createElement("td");
    year.setAttribute("data-col", "meta");
    year.textContent = "2001";
    const lang = document.createElement("td");
    lang.setAttribute("data-col", "meta");
    lang.textContent = "English";
    parent.append(year, lang);

    const nYear = document.createElement("td");
    nYear.setAttribute("data-col", "meta");
    nYear.textContent = "2002";
    const nLang = document.createElement("td");
    nLang.setAttribute("data-col", "meta");
    nLang.textContent = "French";
    reconcileChildren(parent, [nYear, nLang]);

    // Pre-fix the last-wins map paired the first new cell with the LAST old
    // cell (year text patched onto the language node) and destroyed the other.
    expect(parent.children.length).toBe(2);
    expect(parent.children[0]).toBe(year);
    expect(parent.children[1]).toBe(lang);
    expect(year.textContent).toBe("2002");
    expect(lang.textContent).toBe("French");
  });
});

describe("trackHandler: one element, several handler keys", () => {
  it("clears every tracked handler on a reused node, not just the last one registered", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const oldEl = document.createElement("button");
    (oldEl as unknown as Record<string, unknown>)["onclick"] = vi.fn();
    (oldEl as unknown as Record<string, unknown>)["onmouseover"] = vi.fn();
    trackHandler(oldEl, "onclick");
    trackHandler(oldEl, "onmouseover");
    parent.appendChild(oldEl);

    // The replacement carries no handlers, so BOTH tracked keys must be nulled.
    // A trackHandler that started a fresh key set on every call would remember
    // only "onmouseover" and leave the click handler live on the reused node.
    patch(parent, document.createElement("button"));

    const reused = parent.children[0] as unknown as Record<string, unknown>;
    expect(reused["onclick"]).toBeNull();
    expect(reused["onmouseover"]).toBeNull();
  });
});

describe("patchAttrs: handler tracking across successive patches", () => {
  it("re-tracks the handlers it copied onto the reused node, so a later patch can clear them", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const reused = document.createElement("button"); // starts with no handlers
    parent.appendChild(reused);

    const withHandler = document.createElement("button");
    const handler = vi.fn();
    (withHandler as unknown as Record<string, unknown>)["onclick"] = handler;
    trackHandler(withHandler, "onclick");
    patch(parent, withHandler);
    expect((reused as unknown as Record<string, unknown>)["onclick"]).toBe(handler);

    // Second patch, no handlers: the node adopted "onclick" in the first patch,
    // so the reconciler must have recorded it against the REUSED node — an
    // adopted handler that is not re-tracked can never be cleared again.
    patch(parent, document.createElement("button"));
    expect((reused as unknown as Record<string, unknown>)["onclick"]).toBeNull();
  });
});

describe("patchAttrs: attributes the replacement no longer carries", () => {
  it("removes stale attributes from a reused node", () => {
    expect.assertions(4);
    const parent = document.createElement("div");
    const oldEl = document.createElement("span");
    oldEl.setAttribute("data-col", "k");
    oldEl.setAttribute("title", "stale");
    oldEl.setAttribute("aria-busy", "true");
    parent.appendChild(oldEl);

    const next = document.createElement("span");
    next.setAttribute("data-col", "k");
    reconcileChildren(parent, [next]);

    expect(parent.children[0]).toBe(oldEl); // reused by key
    expect(oldEl.getAttribute("data-col")).toBe("k");
    expect(oldEl.hasAttribute("title")).toBe(false);
    expect(oldEl.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("canPatch: which node types patch in place", () => {
  it("patches a text node in place instead of replacing it", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const textNode = document.createTextNode("old");
    parent.appendChild(textNode);

    reconcileChildren(parent, [document.createTextNode("new")]);

    // Same node object, new data: a text node is always patchable, so the
    // reconciler must never swap it for the incoming one.
    expect(parent.childNodes[0]).toBe(textNode);
    expect(textNode.textContent).toBe("new");
  });

  it("replaces a comment node, since only text and element nodes patch in place", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const oldComment = document.createComment("old");
    parent.appendChild(oldComment);

    patch(parent, document.createComment("new"));

    // Nothing patches a comment's data, so treating it as patchable would leave
    // the stale text in the DOM forever.
    expect(parent.childNodes.length).toBe(1);
    expect((parent.firstChild as Comment | null)?.data).toBe("new");
  });
});

describe("nodeKey: which attributes act as a key", () => {
  function cell(col: string, text: string): HTMLTableCellElement {
    const td = document.createElement("td");
    td.setAttribute("data-col", col);
    td.textContent = text;
    return td;
  }
  function classedDiv(cls: string, text: string): HTMLDivElement {
    const d = document.createElement("div");
    d.setAttribute("class", cls);
    d.textContent = text;
    return d;
  }

  it("a data-col key follows its node through a reorder", () => {
    expect.assertions(4);
    const parent = document.createElement("tr");
    const title = cell("title", "T");
    const actions = cell("actions", "A");
    parent.append(title, actions);

    reconcileChildren(parent, [cell("actions", "A2"), cell("title", "T2")]);

    // Identity travels with the key, so the actions cell moves to the front
    // instead of the title cell being overwritten with the actions content.
    expect(parent.children[0]).toBe(actions);
    expect(parent.children[0]!.textContent).toBe("A2");
    expect(parent.children[1]).toBe(title);
    expect(parent.children[1]!.textContent).toBe("T2");
  });

  it("an attribute that is neither `*-id` nor `data-col` is not a key: such nodes match by position", () => {
    expect.assertions(4);
    const parent = document.createElement("div");
    const first = classedDiv("alpha", "A");
    const second = classedDiv("beta", "B");
    parent.append(first, second);

    // The two swap content. `class` is not a key, so each node keeps its slot
    // and takes the incoming content; keying off an arbitrary attribute would
    // swap the nodes themselves.
    reconcileChildren(parent, [classedDiv("beta", "B"), classedDiv("alpha", "A")]);

    expect(parent.children[0]).toBe(first);
    expect(parent.children[0]!.getAttribute("class")).toBe("beta");
    expect(parent.children[1]).toBe(second);
    expect(parent.children[1]!.getAttribute("class")).toBe("alpha");
  });
});

describe("patch: string children are never parsed as markup", () => {
  it("turns a string that looks like HTML into one text node", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    patch(parent, "<b>bold</b>");
    // Same CSP-safe contract as el(): patch commits strings as text, so a
    // reconciled upstream string cannot introduce an element.
    expect(parent.children.length).toBe(0);
    expect(parent.childNodes.length).toBe(1);
    expect(parent.textContent).toBe("<b>bold</b>");
  });
});

describe("patchAttrs: unreflected DOM properties", () => {
  it("turns a reused checkbox off on re-patch", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    patch(parent, el("input", { type: "checkbox", "data-col": "keep", checked: true }));
    const box = parent.children[0] as HTMLInputElement;
    expect(box.checked).toBe(true);

    patch(parent, el("input", { type: "checkbox", "data-col": "keep", checked: false }));

    // `checked` never reflects to an attribute, so the attribute loops cannot
    // see it: without an explicit sync the reused box stays ticked forever.
    expect(parent.children[0]).toBe(box);
    expect(box.checked).toBe(false);
  });

  it("moves a reused option's selection on re-patch", () => {
    expect.assertions(4);
    const parent = document.createElement("select");
    patch(
      parent,
      el("option", { "data-col": "a", value: "a", selected: true }, "A"),
      el("option", { "data-col": "b", value: "b", selected: false }, "B"),
    );
    const first = parent.children[0] as HTMLOptionElement;
    const second = parent.children[1] as HTMLOptionElement;

    patch(
      parent,
      el("option", { "data-col": "a", value: "a", selected: false }, "A"),
      el("option", { "data-col": "b", value: "b", selected: true }, "B"),
    );

    // Same nodes (keyed by data-col), selection moved: `selected` reflects to
    // `defaultSelected`, not to the live property the loops above equalise.
    expect(parent.children[0]).toBe(first);
    expect(parent.children[1]).toBe(second);
    expect(first.selected).toBe(false);
    expect(second.selected).toBe(true);
  });

  it("replaces a reused text input's value on re-patch", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    patch(parent, el("input", { type: "text", "data-col": "keep", value: "rendered" }));
    const input = parent.children[0] as HTMLInputElement;
    input.value = "what the user typed";

    patch(parent, el("input", { type: "text", "data-col": "keep", value: "rendered again" }));

    // `value` reflects to `defaultValue`, not to the live property, so the
    // attribute loops above cannot carry it and a re-render could never replace
    // the text in a field. The node is reused and the render owns the value.
    expect(parent.children[0]).toBe(input);
    expect(input.value).toBe("rendered again");
    expect(input.getAttribute("value")).toBe(null);
  });

  it("replaces a reused textarea's value on re-patch", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    patch(parent, el("textarea", { "data-col": "keep", value: "rendered" }));
    const area = parent.children[0] as HTMLTextAreaElement;
    area.value = "what the user typed";

    patch(parent, el("textarea", { "data-col": "keep", value: "rendered again" }));

    expect(parent.children[0]).toBe(area);
    expect(area.value).toBe("rendered again");
  });

  it("clears a reused input whose new render supplies no value", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    patch(parent, el("input", { type: "text", "data-col": "keep", value: "rendered" }));
    (parent.children[0] as HTMLInputElement).value = "what the user typed";

    // An omitted `value` is the empty default, exactly as `checked` treats an
    // omitted flag as false. A render that says nothing about the field says it
    // is empty, which is what a fresh mount of the same markup shows.
    patch(parent, el("input", { type: "text", "data-col": "keep" }));

    expect((parent.children[0] as HTMLInputElement).value).toBe("");
  });

  it("re-renders a whole form to the values a server supplied, not the ones abandoned in it", () => {
    expect.assertions(4);
    // The shape a settings pane takes: unkeyed nodes matched by position, a text
    // field and a toggle side by side, re-rendered by a click (open, save, reset)
    // rather than by a timer. Before this synced, a reset showed defaults in the
    // toggle and the abandoned text in the field, and reopening a closed pane
    // showed edits that were never saved.
    const form = document.createElement("div");
    const render = (name: string, enabled: boolean): void => {
      patch(
        form,
        el("input", { type: "text", value: name }),
        el("input", { type: "checkbox", checked: enabled }),
      );
    };

    render("from the server", true);
    const [nameField, toggle] = [
      form.children[0] as HTMLInputElement,
      form.children[1] as HTMLInputElement,
    ];
    nameField.value = "half-finished edit";
    toggle.checked = false;

    render("from the server", true);

    expect(form.children[0]).toBe(nameField);
    expect(form.children[1]).toBe(toggle);
    expect(nameField.value).toBe("from the server");
    expect(toggle.checked).toBe(true);
  });

  it("turns a reused checkbox's indeterminate state on and off on re-patch", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    patch(parent, el("input", { type: "checkbox", "data-col": "all" }));
    const box = parent.children[0] as HTMLInputElement;

    patch(parent, el("input", { type: "checkbox", "data-col": "all", indeterminate: true }));
    expect(parent.children[0]).toBe(box);
    expect(box.indeterminate).toBe(true);

    patch(parent, el("input", { type: "checkbox", "data-col": "all" }));
    expect(box.indeterminate).toBe(false);
  });
});

describe("patchAttrs: state the person owns", () => {
  it("keeps the files chosen in a reused file input", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    patch(parent, el("input", { type: "file", "data-col": "upload" }));
    const input = parent.children[0] as HTMLInputElement;
    const chosen = new DataTransfer();
    chosen.items.add(new File(["x"], "report.txt"));
    input.files = chosen.files;

    patch(parent, el("input", { type: "file", "data-col": "upload" }));

    expect(parent.children[0]).toBe(input);
    expect(input.files.length).toBe(1);
    expect(input.files[0]?.name).toBe("report.txt");
  });

  it("keeps a details element the person opened", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const render = (): void => {
      patch(parent, el("details", { "data-col": "more" }, el("summary", null, "More"), "Body"));
    };
    render();
    const details = parent.children[0] as HTMLDetailsElement;
    details.open = true;

    render();

    expect(parent.children[0]).toBe(details);
    expect(details.open).toBe(true);
  });

  it("keeps a details element the person closed", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const render = (): void => {
      patch(parent, el("details", { "data-col": "more", open: true }, el("summary", null, "More")));
    };
    render();
    const details = parent.children[0] as HTMLDetailsElement;
    details.open = false;

    render();

    expect(parent.children[0]).toBe(details);
    expect(details.open).toBe(false);
  });

  it("closes a details element when the template stops opening it", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const render = (open: boolean): void => {
      patch(parent, el("details", { "data-col": "more", open }, el("summary", null, "More")));
    };
    render(true);
    const details = parent.children[0] as HTMLDetailsElement;

    render(false);

    expect(parent.children[0]).toBe(details);
    expect(details.open).toBe(false);
  });

  it("opens a details element when the template starts opening it", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    const render = (open: boolean): void => {
      patch(parent, el("details", { "data-col": "more", open }, el("summary", null, "More")));
    };
    render(false);
    const details = parent.children[0] as HTMLDetailsElement;

    render(false);
    expect(details.open).toBe(false);
    render(true);

    expect(parent.children[0]).toBe(details);
    expect(details.open).toBe(true);
  });

  it("opens a details element nested in a new subtree when the template does", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const render = (open: boolean): void => {
      patch(
        parent,
        el(
          "section",
          { "data-col": "panel" },
          el("details", { open }, el("summary", null, "More")),
        ),
      );
    };
    render(false);
    const details = parent.querySelector("details")!;

    render(true);

    expect(parent.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
  });

  it("closes and reopens a dialog as the template says", () => {
    expect.assertions(4);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    try {
      const render = (open: boolean): void => {
        patch(parent, el("dialog", { "data-col": "note", open }, "Saved"));
      };
      render(true);
      const dialog = parent.children[0] as HTMLDialogElement;

      render(false);
      expect(dialog.open).toBe(false);
      render(true);

      expect(parent.children[0]).toBe(dialog);
      expect(dialog.open).toBe(true);
      expect(dialog.matches(":modal")).toBe(false);
      dialog.close();
    } finally {
      parent.remove();
    }
  });

  it("keeps a modal dialog open and modal", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    try {
      const render = (): void => {
        patch(parent, el("dialog", { "data-col": "confirm" }, "Sure?"));
      };
      render();
      const dialog = parent.children[0] as HTMLDialogElement;
      dialog.showModal();

      render();

      expect(parent.children[0]).toBe(dialog);
      expect(dialog.open).toBe(true);
      expect(dialog.matches(":modal")).toBe(true);
      dialog.close();
    } finally {
      parent.remove();
    }
  });
});

describe("nodeKey: a foreign-namespace attribute of the same local name", () => {
  it("does not hijack the data-col key", () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    const old = document.createElement("span");
    // The DOM keys attributes by (namespace, localName), so this really is a
    // second attribute whose `.name` is also "data-col" — two are constructible
    // on one element, which a first-wins scan would key the node off.
    old.setAttributeNS("http://example.com/ns", "data-col", "foreign");
    old.setAttribute("data-col", "local");
    old.textContent = "before";
    parent.appendChild(old);

    const next = document.createElement("span");
    next.setAttribute("data-col", "local");
    next.textContent = "after";
    reconcileChildren(parent, [next]);

    // The author's own attribute decides the key, so the node is reused and
    // patched rather than destroyed and recreated.
    expect(parent.children.length).toBe(1);
    expect(parent.children[0]).toBe(old);
    expect(old.textContent).toBe("after");
  });
});

// A form exposes each named field as a property that shadows the built-in member
// of that name (https://html.spec.whatwg.org/multipage/forms.html#the-form-element).
const SHADOWED = [
  "attributes",
  "nodeName",
  "parentNode",
  "childNodes",
  "id",
  "firstChild",
  "nextSibling",
  "nodeType",
  "getAttribute",
  "setAttribute",
  "hasAttribute",
  "removeAttribute",
  "insertBefore",
  "appendChild",
  "removeChild",
];

function shadowingFields(value: string): HTMLInputElement[] {
  return SHADOWED.map((name) => {
    const field = document.createElement("input");
    field.name = name;
    field.setAttribute("value", value);
    return field;
  });
}

function shadowingForm(attrs: Record<string, string>, value: string): HTMLFormElement {
  const form = document.createElement("form");
  for (const [k, v] of Object.entries(attrs)) {
    form.setAttribute(k, v);
  }
  form.append(...shadowingFields(value));
  return form;
}

describe("patch: a form whose fields are named after DOM members", () => {
  it("the fixture's fields do shadow the form's own members", () => {
    expect.assertions(1);
    const form = shadowingForm({}, "");
    expect(form.attributes).toBeInstanceOf(HTMLInputElement);
  });

  it("patches a reused form's attributes and fields in place", () => {
    expect.assertions(4);
    const parent = document.createElement("div");
    const old = shadowingForm({ id: "f", class: "a", "data-stale": "x" }, "old");
    parent.append(old);
    const fields = [...old.elements];

    patch(parent, shadowingForm({ id: "f", class: "b" }, "new"));

    expect(parent.firstElementChild).toBe(old);
    expect([
      Element.prototype.getAttribute.call(old, "class"),
      Element.prototype.hasAttribute.call(old, "data-stale"),
    ]).toEqual(["b", false]);
    expect([...old.elements].every((f, i) => f === fields[i])).toBe(true);
    expect((old.elements[0] as HTMLInputElement).value).toBe("new");
  });

  it("patches a form passed as the parent", () => {
    expect.assertions(2);
    const form = shadowingForm({}, "old");
    const fields = [...form.elements];

    patch(form, ...shadowingFields("new"));

    expect([...form.elements].every((f, i) => f === fields[i])).toBe(true);
    expect((form.elements[SHADOWED.length - 1] as HTMLInputElement).value).toBe("new");
  });

  it("copies a handler whose name a field shadows", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    parent.append(el("form", { onsubmit: () => undefined }, el("input", { name: "onsubmit" })));
    const onsubmit = (): void => undefined;

    patch(parent, el("form", { onsubmit }, el("input", { name: "onsubmit" })));

    expect(Reflect.get(HTMLElement.prototype, "onsubmit", parent.firstChild)).toBe(onsubmit);
  });

  it("follows a keyed form through a reorder", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const a = shadowingForm({ "form-id": "a" }, "a");
    const b = shadowingForm({ "form-id": "b" }, "b");
    parent.append(a, b);

    patch(parent, shadowingForm({ "form-id": "b" }, "b"), shadowingForm({ "form-id": "a" }, "a"));

    expect(parent.children[0]).toBe(b);
    expect(parent.children[1]).toBe(a);
  });
});

describe("patch writes only what changed", () => {
  const row = (selected: string) =>
    el("li", { role: "option", tabindex: "-1", "aria-selected": selected }, "a");

  it("queues no attribute record for a morph that changes nothing", async () => {
    expect.assertions(2);
    const parent = document.createElement("ul");
    patch(parent, row("false"), row("true"));

    expect(await attributeWrites(parent, () => patch(parent, row("false"), row("true")))).toEqual(
      [],
    );
    expect(await attributeWrites(parent, () => patch(parent, row("true"), row("true")))).toEqual([
      'li aria-selected: "false"',
    ]);
  });

  it("queues no open record when the template opens a details the person opened", async () => {
    expect.assertions(3);
    const parent = document.createElement("div");
    const render = (open: boolean): void => {
      patch(parent, el("details", { "data-col": "more", open }, el("summary", null, "More")));
    };
    render(false);
    const details = parent.children[0] as HTMLDetailsElement;
    details.open = true;

    expect(await attributeWrites(parent, () => render(true), ["open"])).toEqual([]);
    expect(parent.children[0]).toBe(details);
    expect(details.open).toBe(true);
  });
});
