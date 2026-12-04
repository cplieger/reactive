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

/** The first key `keys` gives a second time, the one reconcile's throw names. */
function repeated(keys: readonly string[]): string | undefined {
  const seen = new Set<string>();
  for (const k of keys) {
    if (seen.has(k)) {
      return k;
    }
    seen.add(k);
  }
  return undefined;
}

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
  // A pass before the last that throws fails in setup, and a last pass that
  // succeeds with a repeated key has no single row to show for it.
  for (const k of ["from", "via"]) {
    if (strings(c[k]) && repeated(c[k] as string[]) !== undefined) {
      out.push(`${k} gives a key twice`);
    }
  }
  const twice = strings(c["to"]) ? repeated(c["to"] as string[]) : undefined;
  if (c["throws"] === undefined && twice !== undefined) {
    out.push("to gives a key twice");
  }
  if (typeof c["throws"] === "string" && strings(c["to"]) && twice !== c["throws"]) {
    out.push("throws is not the first key repeated in to");
  }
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
/** The element mount last returned for each key. */
const mounted = new Map<string, Element>();

const spec: ReconcileSpec<string> = {
  key: (k) => k,
  mount: (k) => {
    calls.push(`mount ${k}`);
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.textContent = k;
    li.append(button);
    mounted.set(k, li);
    return li;
  },
  update: (_el, k) => {
    calls.push(`update ${k}`);
  },
  onRemove: (_el, k) => {
    calls.push(`onRemove ${k}`);
  },
};

/** The list on screen: `list` is the only child of `host`, which is in the body,
 *  and `foot` is the element without a key after the rows, if any. */
interface Shown {
  readonly host: HTMLDivElement;
  readonly list: HTMLUListElement;
  readonly foot: Element | null;
}

const keysOf = (list: HTMLElement): (string | null)[] =>
  [...list.children].map((el) => el.getAttribute(KEY_ATTR));

/** Asserts the list is still on screen and holds, in order, the element mount
 *  returned for each of `keys` showing its key, then the foot. */
const expectRows = ({ host, list, foot }: Shown, keys: readonly string[]): void => {
  expect(
    host.parentNode === document.body && list.parentNode === host && host.childElementCount === 1,
    "the list is the only child of its host, in the body",
  ).toBe(true);
  expect(keysOf(list)).toEqual([...keys, ...(foot === null ? [] : [null])]);
  expect(foot === null || list.lastElementChild === foot).toBe(true);
  const wrong = keys.filter(
    (k, i) =>
      list.children[i] !== mounted.get(k) ||
      list.children[i]?.querySelector("button")?.textContent !== k,
  );
  expect(wrong).toEqual([]);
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

/** Runs the passes before the last: `from`, then the foot, then `via`. */
const build = (c: Case): Shown => {
  const host = document.createElement("div");
  const list = document.createElement("ul");
  host.append(list);
  document.body.append(host);
  reconcile(list, given(c.from), spec);
  expectRows({ host, list, foot: null }, c.from);
  let foot: Element | null = null;
  if (c.foot === true) {
    foot = document.createElement("li");
    list.append(foot);
  }
  const shown = { host, list, foot };
  if (c.via !== undefined) {
    const rows = [...list.children];
    reconcile(list, given(c.via), spec);
    expectRows(shown, c.via);
    expectKept(list, c.from, rows, c.via);
  }
  return shown;
};

/** Runs `c`, whose last pass throws, and the valid pass after it. */
const rejects = (c: Case): void => {
  const shown = build(c);
  const { list } = shown;
  const was = c.via ?? c.from;
  const rows = [...list.children];
  // The body, so the host leaving shows even when it comes back.
  const seen = new MutationObserver(() => undefined);
  seen.observe(document.body, {
    childList: true,
    attributes: true,
    characterData: true,
    subtree: true,
  });
  calls.length = 0;

  expect(() => {
    reconcile(list, given(c.to), spec);
  }).toThrow(new TypeError(`reconcile: the key "${c.throws ?? ""}" is given twice`));
  expect(seen.takeRecords()).toHaveLength(0);
  seen.disconnect();

  expect(calls).toEqual([]);
  expectRows(shown, was);
  expect(rows.filter((el, i) => list.children[i] !== el)).toEqual([]);

  // reconcile keeps where an emptied list ended between passes, so the
  // next valid pass shows whether the rejection changed it.
  const next = [...new Set(c.to)];
  reconcile(list, given(next), spec);
  expectRows(shown, next);
  expectKept(list, was, rows, next);
};

/** Runs `c`, whose last pass succeeds. */
const keeps = (c: Case): void => {
  const shown = build(c);
  const { list } = shown;
  const was = c.via ?? c.from;
  const rows = [...list.children];
  const held = c.focus === undefined ? undefined : rows[was.indexOf(c.focus)];
  const button = held?.querySelector("button") ?? null;
  expect(c.focus === undefined || button !== null, `a button in row ${c.focus ?? ""}`).toBe(true);
  button?.focus();
  expect(document.activeElement).toBe(button ?? document.body);
  const seen = new MutationObserver(() => undefined);
  seen.observe(document.body, { childList: true, subtree: true });

  reconcile(list, given(c.to), spec);
  const records = seen.takeRecords();
  seen.disconnect();

  // Only the list's children may change: a record on the body or the host is
  // the host or the list leaving, even when it comes back.
  expect(records.filter((r) => r.target !== list).map((r) => r.target.nodeName)).toEqual([]);
  const removed = records.flatMap((r) => [...r.removedNodes]);
  expectRows(shown, c.to);
  expectKept(list, was, rows, c.to);
  const retained = new Set(c.to.filter((k) => was.includes(k)).map((k) => rows[was.indexOf(k)]));
  expect(removed.filter((n) => retained.has(n as Element))).toHaveLength(c.moves ?? 0);
  expect(held !== undefined && removed.includes(held)).toBe(false);
  expect(button === null || button.parentElement === held).toBe(true);
  expect(document.activeElement).toBe(button ?? document.body);
};

afterEach(() => {
  document.body.replaceChildren();
  mounted.clear();
});

describe("reconcile: the shared reorder cases", () => {
  for (const c of cases.filter((c) => c.throws !== undefined)) {
    it(c.name, () => {
      rejects(c);
    });
  }

  for (const c of cases.filter((c) => c.throws === undefined)) {
    it(c.name, () => {
      keeps(c);
    });
  }

  it("a key given twice on an emptied list keeps where it ended", () => {
    rejects({ name: "", from: ["a"], via: [], foot: true, to: ["b", "b"], throws: "b" });
  });

  // The shared cases' passes between empty the list, so none keeps a row through one.
  it("a row kept through a shorter pass between is the same element", () => {
    keeps({ name: "", from: ["a", "b"], via: ["b"], to: ["b"] });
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
