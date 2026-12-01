// Which children a reorder can leave where they are. Re-inserting a node, even
// into its own place, blurs a focused input and drops `:hover`, a text
// selection and running animations, so a reorder moves the fewest children and
// never the one that holds focus.

import { activeElement, parentNode, rootNode } from "./node-members.js";

/** The child of `parent` that holds the focus of its document or shadow root, if any. */
export function focusedChild(parent: Node): Node | undefined {
  let n: Node | null = activeElement(rootNode(parent));
  while (n !== null && parentNode(n) !== parent) {
    n = parentNode(n);
  }
  return n ?? undefined;
}

/** The children a reorder can leave where they are, given each child's new
 *  index in its current order: a longest increasing subsequence of `seq`,
 *  through `must` when `must` is in it. */
export function steady(seq: readonly number[], must: number | undefined): Set<number> {
  if (must === undefined || !seq.includes(must)) {
    return new Set(rising(seq));
  }
  const at = seq.indexOf(must);
  const left = seq.slice(0, at).filter((v) => v < must);
  const right = seq.slice(at + 1).filter((v) => v > must);
  return new Set([...rising(left), must, ...rising(right)]);
}

/** A longest strictly increasing subsequence of `seq`. */
function rising(seq: readonly number[]): number[] {
  const tails: number[] = [];
  const from: number[] = Array.from({ length: seq.length }, () => -1);
  seq.forEach((v, i) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((seq[tails[mid] ?? 0] ?? 0) < v) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    from[i] = lo > 0 ? (tails[lo - 1] ?? -1) : -1;
    tails[lo] = i;
  });
  const out: number[] = [];
  for (let i = tails.at(-1) ?? -1; i !== -1; i = from[i] ?? -1) {
    out.push(seq[i] ?? 0);
  }
  return out.reverse();
}
