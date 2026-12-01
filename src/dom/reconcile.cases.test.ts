// The shared reorder cases in test/reconcile-cases.json, run against reconcile().
// ui's keyed list runs a copy of the same file, so the two stay alike.
import { afterEach, describe, expect, it } from "vitest";
import data from "../../test/reconcile-cases.json" with { type: "json" };
import { KEY_ATTR, reconcile } from "../index.js";

interface Case {
  readonly name: string;
  /** The rows of the first pass. */
  readonly from: readonly string[];
  /** The rows of a pass between `from` and `to`. */
  readonly via?: readonly string[];
  /** The rows of the last pass. */
  readonly to: readonly string[];
  /** The row whose button holds focus before the last pass. */
  readonly focus?: string;
  /** An element without a key follows the rows of `from`. */
  readonly foot?: boolean;
  /** How many rows of the last two passes the last pass re-inserts. */
  readonly moves?: number;
  /** The last pass throws a TypeError naming this key. */
  readonly throws?: string;
}

const cases = data.cases as readonly Case[];

const spec = {
  key: (k: string) => k,
  mount: (k: string) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.textContent = k;
    li.append(button);
    return li;
  },
};

const keysOf = (list: HTMLElement): (string | null)[] =>
  [...list.children].map((el) => el.getAttribute(KEY_ATTR));

afterEach(() => {
  document.body.replaceChildren();
});

describe("reconcile: the shared reorder cases", () => {
  it("has cases with unique names", () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  const build = (c: Case): HTMLUListElement => {
    const list = document.createElement("ul");
    document.body.append(list);
    reconcile(list, c.from, spec);
    if (c.foot === true) {
      list.append(document.createElement("li"));
    }
    if (c.via !== undefined) {
      reconcile(list, c.via, spec);
    }
    return list;
  };
  const tailOf = (c: Case): null[] => (c.foot === true ? [null] : []);

  for (const c of cases.filter((c) => c.throws !== undefined)) {
    it(c.name, () => {
      const list = build(c);
      const seen = new MutationObserver(() => undefined);
      seen.observe(list, { childList: true });
      expect(() => {
        reconcile(list, c.to, spec);
      }).toThrow(new TypeError(`reconcile: the key "${c.throws ?? ""}" is given twice`));
      expect(seen.takeRecords()).toHaveLength(0);
      expect(keysOf(list)).toEqual([...(c.via ?? c.from), ...tailOf(c)]);
    });
  }

  for (const c of cases.filter((c) => c.throws === undefined)) {
    it(c.name, () => {
      const list = build(c);
      const foot = c.foot === true ? list.lastElementChild : null;
      const before = new Map([...list.children].map((el) => [el.getAttribute(KEY_ATTR), el]));
      const held = c.focus === undefined ? undefined : before.get(c.focus);
      const button = held?.querySelector("button");
      button?.focus();
      const seen = new MutationObserver(() => undefined);
      seen.observe(list, { childList: true });

      reconcile(list, c.to, spec);
      const moved = new Set(seen.takeRecords().flatMap((r) => [...r.removedNodes]));
      seen.disconnect();

      expect(keysOf(list)).toEqual([...c.to, ...tailOf(c)]);
      const kept = c.to.filter((k) => before.has(k));
      expect(
        kept.filter((k) => list.querySelector(`[${KEY_ATTR}="${k}"]`) !== before.get(k)),
      ).toEqual([]);
      expect(kept.filter((k) => moved.has(before.get(k)!))).toHaveLength(c.moves ?? 0);
      expect(held !== undefined && moved.has(held)).toBe(false);
      expect(document.activeElement).toBe(button ?? document.body);
      expect(foot === null || list.lastElementChild === foot).toBe(true);
    });
  }
});
