// The shared reorder cases in test/reconcile-cases.json, run against reconcile().
// ui's keyed list runs a copy of the same file, so the two stay alike.
import { afterEach, describe, expect, it } from "vitest";
import data from "../../test/reconcile-cases.json" with { type: "json" };
import { KEY_ATTR, reconcile, type ReconcileSpec } from "../index.js";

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

const FIELDS = ["name", "from", "via", "to", "focus", "foot", "moves", "throws"];

const strings = (v: unknown): boolean => Array.isArray(v) && v.every((s) => typeof s === "string");

/** What keeps `raw` from being a case this runner checks in full. */
function problems(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return ["not an object"];
  }
  const c = raw as Record<string, unknown>;
  const out = Object.keys(c)
    .filter((k) => !FIELDS.includes(k))
    .map((k) => `${k} is not a field`);
  const check = (k: string, ok: (v: unknown) => boolean, required = false): void => {
    if (c[k] === undefined ? required : !ok(c[k])) {
      out.push(`${k} has the wrong type`);
    }
  };
  check("name", (v) => typeof v === "string", true);
  check("from", strings, true);
  check("to", strings, true);
  check("via", strings);
  check("focus", (v) => typeof v === "string");
  check("foot", (v) => typeof v === "boolean");
  check("moves", (v) => Number.isInteger(v) && Number(v) >= 0);
  check("throws", (v) => typeof v === "string");
  // The throwing branch asserts no moves and no focus, so either would go unchecked.
  if (c["throws"] !== undefined) {
    out.push(...["moves", "focus"].filter((k) => c[k] !== undefined).map((k) => `${k} on a throw`));
  }
  const shown = c["via"] ?? c["from"];
  const focus = c["focus"];
  if (
    typeof focus === "string" &&
    strings(shown) &&
    strings(c["to"]) &&
    ![shown, c["to"]].every((ks) => (ks as string[]).includes(focus))
  ) {
    out.push("focus is not a row the last pass keeps");
  }
  // A parent that never held a row gets its first rows after the foot, which
  // expectRows does not model.
  if (c["foot"] === true && Array.isArray(c["from"]) && c["from"].length === 0) {
    out.push("foot after an empty from");
  }
  return out;
}

const entries: readonly unknown[] = ((raw: unknown) => (Array.isArray(raw) ? raw : []))(
  (data as { readonly cases?: unknown }).cases,
);
/** Each entry's problems by its index, so one bad entry cannot stop the others running. */
const invalid = entries.flatMap((e, i) => problems(e).map((p) => `cases[${String(i)}]: ${p}`));
const cases = entries.filter((e) => problems(e).length === 0) as readonly Case[];

/** A frozen copy of `keys`: reconcile may not change what it is given, and the
 *  expectations keep the case's own arrays. */
const given = (keys: readonly string[]): readonly string[] => Object.freeze([...keys]);

/** Every lifecycle callback (mount, update, onRemove) reconcile has made, in order. */
const calls: string[] = [];

const spec: ReconcileSpec<string> = {
  key: (k) => k,
  mount: (k) => {
    calls.push(`mount ${k}`);
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.textContent = k;
    li.append(button);
    return li;
  },
  update: (_el, k) => {
    calls.push(`update ${k}`);
  },
  onRemove: (_el, k) => {
    calls.push(`onRemove ${k}`);
  },
};

const keysOf = (list: HTMLElement): (string | null)[] =>
  [...list.children].map((el) => el.getAttribute(KEY_ATTR));

/** Asserts `list` holds the rows of `keys` in order, then `foot` itself when given. */
const expectRows = (list: HTMLElement, keys: readonly string[], foot: Element | null): void => {
  expect(keysOf(list)).toEqual([...keys, ...(foot === null ? [] : [null])]);
  expect(foot === null || list.lastElementChild === foot).toBe(true);
};

/** Asserts each row of `now` that `was` held is the element `rows` had at its
 *  position in `was`. */
const expectKept = (
  list: HTMLElement,
  was: readonly string[],
  rows: readonly Element[],
  now: readonly string[],
): void => {
  const replaced = now.filter(
    (k, i) => was.includes(k) && list.children[i] !== rows[was.indexOf(k)],
  );
  expect(replaced).toEqual([]);
};

/** Runs the passes before the last: `from`, then the foot, then `via`. The list
 *  is its host's only child. */
const build = (c: Case): { host: HTMLDivElement; list: HTMLUListElement; foot: Element | null } => {
  const host = document.createElement("div");
  const list = document.createElement("ul");
  host.append(list);
  document.body.append(host);
  reconcile(list, given(c.from), spec);
  expectRows(list, c.from, null);
  let foot: Element | null = null;
  if (c.foot === true) {
    foot = document.createElement("li");
    list.append(foot);
  }
  if (c.via !== undefined) {
    const rows = [...list.children];
    reconcile(list, given(c.via), spec);
    expectRows(list, c.via, foot);
    expectKept(list, c.from, rows, c.via);
  }
  return { host, list, foot };
};

/** Runs `c`, whose last pass throws, and the valid pass after it. */
const rejects = (c: Case): void => {
  const { host, list, foot } = build(c);
  const shown = c.via ?? c.from;
  const rows = [...list.children];
  const seen = new MutationObserver(() => undefined);
  seen.observe(host, { childList: true, attributes: true, characterData: true, subtree: true });
  calls.length = 0;

  expect(() => {
    reconcile(list, given(c.to), spec);
  }).toThrow(new TypeError(`reconcile: the key "${c.throws ?? ""}" is given twice`));
  expect(seen.takeRecords()).toHaveLength(0);
  seen.disconnect();

  expect(calls).toEqual([]);
  expect(list.parentNode).toBe(host);
  expect(host.childElementCount).toBe(1);
  expectRows(list, shown, foot);
  expect(rows.filter((el, i) => list.children[i] !== el)).toEqual([]);

  // reconcile keeps where an emptied list ended between passes, so the
  // next valid pass shows whether the rejection changed it.
  const next = [...new Set(c.to)];
  reconcile(list, given(next), spec);
  expectRows(list, next, foot);
  expectKept(list, shown, rows, next);
};

afterEach(() => {
  document.body.replaceChildren();
});

describe("reconcile: the shared reorder cases", () => {
  for (const c of cases.filter((c) => c.throws !== undefined)) {
    it(c.name, () => {
      rejects(c);
    });
  }

  for (const c of cases.filter((c) => c.throws === undefined)) {
    it(c.name, () => {
      const { list, foot } = build(c);
      const shown = c.via ?? c.from;
      const rows = [...list.children];
      const held = c.focus === undefined ? undefined : rows[shown.indexOf(c.focus)];
      const button = held?.querySelector("button") ?? null;
      expect(c.focus === undefined || button !== null, `a button in row ${c.focus ?? ""}`).toBe(
        true,
      );
      button?.focus();
      expect(document.activeElement).toBe(button ?? document.body);
      const seen = new MutationObserver(() => undefined);
      seen.observe(list, { childList: true });

      reconcile(list, given(c.to), spec);
      const removed = seen.takeRecords().flatMap((r) => [...r.removedNodes]);
      seen.disconnect();

      expectRows(list, c.to, foot);
      expectKept(list, shown, rows, c.to);
      const retained = new Set(
        c.to.filter((k) => shown.includes(k)).map((k) => rows[shown.indexOf(k)]),
      );
      expect(removed.filter((n) => retained.has(n as Element))).toHaveLength(c.moves ?? 0);
      expect(held !== undefined && removed.includes(held)).toBe(false);
      expect(button === null || button.parentElement === held).toBe(true);
      expect(document.activeElement).toBe(button ?? document.body);
    });
  }

  it("a key given twice on an emptied list keeps where it ended", () => {
    rejects({ name: "", from: ["a"], via: [], foot: true, to: ["b", "b"], throws: "b" });
  });

  // After the cases, so a fail-fast run still runs every valid case first.
  it("has cases with unique names", () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  it("has cases whose every field this runner reads, in its type", () => {
    expect(invalid).toEqual([]);
  });
});
