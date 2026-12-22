import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { focusedChild, steady } from "./index.js";

/** `kept`'s members in `seq` order. */
function inOrder(seq: readonly number[], kept: ReadonlySet<number>): number[] {
  return seq.filter((v) => kept.has(v));
}

function rises(values: readonly number[]): boolean {
  return values.every((v, i) => i === 0 || (values[i - 1] ?? v) < v);
}

/** The size of a longest strictly increasing subsequence of `seq` that holds
 *  every member of `through`, found by trying every subsequence. */
function longestThrough(seq: readonly number[], through: ReadonlySet<number>): number {
  let best = 0;
  for (let mask = 0; mask < 1 << seq.length; mask++) {
    const pick = seq.filter((_, i) => (mask >> i) & 1);
    if (pick.length > best && rises(pick) && [...through].every((v) => pick.includes(v))) {
      best = pick.length;
    }
  }
  return best;
}

/** The members of `must` that `steady` keeps: each one greater than every
 *  member of `must` before it in `seq`. */
function heldMembers(seq: readonly number[], must: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  let low = -1;
  for (const v of seq) {
    if (must.has(v)) {
      if (v > low) {
        out.add(v);
      }
      low = Math.max(low, v);
    }
  }
  return out;
}

/** Distinct new indexes in a shuffled order, and a set drawn from them and
 *  from indexes that are not in the sequence. */
const seqAndMust = fc.uniqueArray(fc.nat({ max: 11 }), { maxLength: 9 }).chain((seq) =>
  fc.tuple(
    fc.constant(seq),
    fc.uniqueArray(fc.nat({ max: 13 }), { maxLength: 4 }).map((m) => new Set(m)),
  ),
);

describe("steady", () => {
  it("returns a longest increasing run when the set is empty", () => {
    expect(steady([], new Set())).toEqual(new Set());
    expect(steady([0, 1, 2, 3], new Set())).toEqual(new Set([0, 1, 2, 3]));
    expect(steady([3, 2, 1, 0], new Set()).size).toBe(1);
    expect(steady([4, 0, 1, 5, 2, 3], new Set())).toEqual(new Set([0, 1, 2, 3]));
    expect(steady([-5, -3], new Set())).toEqual(new Set([-5, -3]));
  });

  it("ignores a member that is not in the sequence", () => {
    expect(steady([4, 0, 1, 5, 2, 3], new Set([9]))).toEqual(new Set([0, 1, 2, 3]));
  });

  it("keeps one member, with the longest runs below it before and above it after", () => {
    expect(steady([4, 0, 1, 5, 2, 3], new Set([5]))).toEqual(new Set([0, 1, 5]));
    expect(steady([4, 0, 1, 5, 2, 3], new Set([4]))).toEqual(new Set([4, 5]));
    expect(steady([3, 0, 1, 2], new Set([3]))).toEqual(new Set([3]));
    expect(steady([1, 2, 3, 0], new Set([0]))).toEqual(new Set([0]));
    expect(steady([-2, -5, -1], new Set([-5]))).toEqual(new Set([-5, -1]));
  });

  it("keeps several members that rise in the sequence", () => {
    expect(steady([5, 0, 4, 1, 2, 6, 3, 7], new Set([1, 6]))).toEqual(new Set([0, 1, 2, 6, 7]));
    expect(steady([3, 1, 0, 2], new Set([1, 2]))).toEqual(new Set([1, 2]));
  });

  it("drops a member below one kept before it", () => {
    expect(steady([3, 1, 2], new Set([3, 1, 2]))).toEqual(new Set([3]));
    expect(steady([0, 3, 1, 2], new Set([3, 1]))).toEqual(new Set([0, 3]));
  });

  it("keeps a longest increasing run through each member above every member before it", async () => {
    await fc.assert(
      fc.property(seqAndMust, ([seq, must]) => {
        const kept = steady(seq, must);
        const held = heldMembers(seq, must);
        expect(inOrder(seq, kept)).toHaveLength(kept.size);
        expect(rises(inOrder(seq, kept))).toBe(true);
        expect([...held].every((v) => kept.has(v))).toBe(true);
        expect(kept.size).toBe(longestThrough(seq, held));
      }),
    );
  });
});

describe("focusedChild", () => {
  function rows(parent: Node, n: number): HTMLLIElement[] {
    const out = Array.from({ length: n }, () => {
      const li = document.createElement("li");
      li.append(document.createElement("input"));
      return li;
    });
    parent.appendChild(document.createElement("ul")).append(...out);
    return out;
  }

  it("finds nothing when no element holds focus", () => {
    const host = document.body.appendChild(document.createElement("div"));
    try {
      const [first] = rows(host, 2);
      (document.activeElement as HTMLElement | null)?.blur();

      expect(focusedChild(first!.parentNode!)).toBeUndefined();
    } finally {
      host.remove();
    }
  });

  it("finds the child that holds focus or contains it", () => {
    const host = document.body.appendChild(document.createElement("div"));
    try {
      const [, second, third] = rows(host, 3);
      const button = document.createElement("button");
      third!.replaceWith(button);
      second!.querySelector("input")!.focus();

      expect(focusedChild(second!.parentNode!)).toBe(second);

      button.focus();

      expect(focusedChild(button.parentNode!)).toBe(button);
    } finally {
      host.remove();
    }
  });

  it("finds nothing when the focus is on the parent or outside it", () => {
    const host = document.body.appendChild(document.createElement("div"));
    const outside = document.body.appendChild(document.createElement("input"));
    try {
      const [first] = rows(host, 2);
      const ul = first!.parentNode as HTMLUListElement;
      ul.tabIndex = 0;
      ul.focus();

      expect(focusedChild(ul)).toBeUndefined();

      outside.focus();

      expect(focusedChild(ul)).toBeUndefined();
    } finally {
      host.remove();
      outside.remove();
    }
  });

  it("finds the focused row of a list inside a shadow root", () => {
    const host = document.body.appendChild(document.createElement("div"));
    try {
      const shadow = host.attachShadow({ mode: "open" });
      const [, second] = rows(shadow, 3);
      second!.querySelector("input")!.focus();

      expect(document.activeElement, "the document sees the shadow host").toBe(host);
      expect(focusedChild(second!.parentNode!)).toBe(second);
    } finally {
      host.remove();
    }
  });

  it("finds the row of a shadow root whose own children are the rows", () => {
    const host = document.body.appendChild(document.createElement("div"));
    try {
      const shadow = host.attachShadow({ mode: "closed" });
      const row = shadow.appendChild(document.createElement("p"));
      row.append(document.createElement("input"));
      shadow.appendChild(document.createElement("p"));
      row.querySelector("input")!.focus();

      expect(focusedChild(shadow)).toBe(row);
    } finally {
      host.remove();
    }
  });

  it("finds the row that holds an element whose own shadow root has focus", () => {
    const host = document.body.appendChild(document.createElement("div"));
    try {
      const [first, second] = rows(host, 2);
      const inner = document.createElement("span");
      const input = inner
        .attachShadow({ mode: "open" })
        .appendChild(document.createElement("input"));
      second!.append(inner);
      input.focus();

      expect(focusedChild(first!.parentNode!)).toBe(second);
    } finally {
      host.remove();
    }
  });
});
