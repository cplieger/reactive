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
 *  index in its current order: a longest strictly increasing subsequence of
 *  `seq` through each member of `must` that is greater than every member of
 *  `must` before it in `seq`. A member not in `seq` is ignored. */
export function steady(seq: readonly number[], must: ReadonlySet<number>): Set<number> {
  const out = new Set<number>();
  let low = -Infinity;
  let run: number[] = [];
  for (const v of seq) {
    if (must.has(v) && v > low) {
      for (const r of rising(run.filter((x) => x > low && x < v))) {
        out.add(r);
      }
      out.add(v);
      low = v;
      run = [];
    } else {
      run.push(v);
    }
  }
  for (const r of rising(run.filter((x) => x > low))) {
    out.add(r);
  }
  return out;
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
