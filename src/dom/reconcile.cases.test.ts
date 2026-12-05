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
/** What mount returned in the current pass, by key. */
const mounts = new Map<string, Element[]>();
/** The button mount put in each row, and the text node it put in that button. */
const made = new WeakMap<Element, { readonly button: HTMLButtonElement; readonly text: Text }>();

const spec: ReconcileSpec<string> = {
  key: (k) => k,
  mount: (k) => {
    calls.push(`mount ${k}`);
    const li = document.createElement("li");
    const button = document.createElement("button");
    // Setting textContent to "" adds no text node, so a "" key would have none.
    const text = document.createTextNode(k);
    button.append(text);
    li.append(button);
    made.set(li, { button, text });
    mounts.set(k, [...(mounts.get(k) ?? []), li]);
    return li;
  },
  update: (_el, k) => {
    calls.push(`update ${k}`);
  },
  onRemove: (_el, k) => {
    calls.push(`onRemove ${k}`);
  },
};

/** The list on screen: `list` is the only child of `host`, which is in `body`,
 *  and `foot` is the element without a key after the rows, if any. */
interface Shown {
  readonly body: HTMLElement;
  readonly host: HTMLDivElement;
  readonly list: HTMLUListElement;
  readonly foot: Element | null;
}

/** Records every change to the document, so a node that leaves and comes back
 *  still shows. */
const watch = (): MutationObserver => {
  const seen = new MutationObserver(() => undefined);
  seen.observe(document, { childList: true, attributes: true, characterData: true, subtree: true });
  return seen;
};

const isRow = (n: Node): boolean =>
  n.nodeType === Node.ELEMENT_NODE && (n as Element).hasAttribute(KEY_ATTR);

const label = (n: Node | undefined): string =>
  n === undefined ? "nothing" : `${n.nodeName} ${n.textContent ?? ""}`;

/** A row field by field: its attribute names, its key, whether its only child
 *  is the button mount gave it and that button's only child the text node
 *  mount gave it, and that text. Kept apart, so no key can read as another row. */
const shape = (n: Node | undefined): unknown => {
  if (!(n instanceof Element)) {
    return label(n);
  }
  const own = made.get(n);
  return {
    attributes: n.getAttributeNames(),
    key: n.getAttribute(KEY_ATTR),
    button: own !== undefined && n.childNodes.length === 1 && n.firstChild === own.button,
    text:
      own !== undefined && own.button.childNodes.length === 1 && own.button.firstChild === own.text,
    data: own?.text.data,
  };
};

/** Asserts the body is the one the case began with and holds the host, whose
 *  only child node is the list, whose child nodes are a row per key, then the
 *  foot. A key `was` held is the element `rows` had at its position in `was`;
 *  any other is the one element mount returned for it this pass. */
const expectRows = (
  { body, host, list, foot }: Shown,
  keys: readonly string[],
  was: readonly string[],
  rows: readonly Element[],
): void => {
  expect(
    document.body === body && host.parentNode === body && host.childNodes.length === 1,
    "the host is in the body the case began with",
  ).toBe(true);
  expect(host.firstChild === list, "the list is the host's only child node").toBe(true);
  const fresh = keys.filter((k) => !was.includes(k));
  expect([...mounts].map(([k, els]) => `${k} x${String(els.length)}`).sort()).toEqual(
    fresh.map((k) => `${k} x1`).sort(),
  );
  const want: (Node | undefined)[] = keys.map((k) =>
    was.includes(k) ? rows[was.indexOf(k)] : mounts.get(k)?.[0],
  );
  if (foot !== null) {
    want.push(foot);
  }
  const nodes = [...list.childNodes];
  const wrong = [...Array(Math.max(nodes.length, want.length)).keys()].filter(
    (i) => nodes[i] !== want[i],
  );
  expect(wrong.map((i) => `${String(i)}: ${label(nodes[i])}, not ${label(want[i])}`)).toEqual([]);
  // Edits to a row before it is inserted reach no observer, so each row must
  // still be what mount built, plus its key.
  expect(keys.map((_k, i) => shape(nodes[i]))).toEqual(
    keys.map((k) => ({ attributes: [KEY_ATTR], key: k, button: true, text: true, data: k })),
  );
};

/** Runs one pass from `was`, whose rows are `rows`, to `keys`, asserts the only
 *  changes were those rows or this pass's mounts placed in or taken from the
 *  list and that it shows `keys`, and returns the pass's records. */
const pass = (
  shown: Shown,
  was: readonly string[],
  rows: readonly Element[],
  keys: readonly string[],
): MutationRecord[] => {
  mounts.clear();
  const seen = watch();
  reconcile(shown.list, given(keys), spec);
  const records = seen.takeRecords();
  seen.disconnect();
  const known = new Set<Node>([...rows, ...[...mounts.values()].flat()]);
  const stray = records.filter(
    (r) =>
      r.type !== "childList" ||
      r.target !== shown.list ||
      ![...r.addedNodes, ...r.removedNodes].every((n) => isRow(n) && known.has(n)),
  );
  expect(stray.map((r) => `${r.type} on ${label(r.target)}`)).toEqual([]);
  expectRows(shown, keys, was, rows);
  return records;
};

/** Runs the passes before the last: `from`, then the foot, then `via`. */
const build = (c: Case): Shown => {
  const body = document.body;
  const host = document.createElement("div");
  const list = document.createElement("ul");
  host.append(list);
  body.append(host);
  let shown: Shown = { body, host, list, foot: null };
  pass(shown, [], [], c.from);
  if (c.foot === true) {
    const foot = document.createElement("li");
    list.append(foot);
    shown = { ...shown, foot };
  }
  if (c.via !== undefined) {
    pass(shown, c.from, [...list.children], c.via);
  }
  return shown;
};

/** Runs `c`, whose last pass throws, and the valid pass after it. */
const rejects = (c: Case): void => {
  const shown = build(c);
  const { list } = shown;
  const was = c.via ?? c.from;
  const rows = [...list.children];
  mounts.clear();
  calls.length = 0;
  const seen = watch();

  expect(() => {
    reconcile(list, given(c.to), spec);
  }).toThrow(new TypeError(`reconcile: the key "${c.throws ?? ""}" is given twice`));
  expect(seen.takeRecords()).toHaveLength(0);
  seen.disconnect();

  expect(calls).toEqual([]);
  expectRows(shown, was, was, rows);

  // reconcile keeps where an emptied list ended between passes, so the
  // next valid pass shows whether the rejection changed it.
  pass(shown, was, rows, [...new Set(c.to)]);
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

  const removed = pass(shown, was, rows, c.to).flatMap((r) => [...r.removedNodes]);
  const retained = new Set(c.to.filter((k) => was.includes(k)).map((k) => rows[was.indexOf(k)]));
  expect(removed.filter((n) => retained.has(n as Element))).toHaveLength(c.moves ?? 0);
  expect(held !== undefined && removed.includes(held)).toBe(false);
  expect(button === null || button.parentElement === held).toBe(true);
  expect(document.activeElement).toBe(button ?? document.body);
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

  // Nor does one bring back a key a pass between removed.
  it("a row removed by a pass between is mounted again when it comes back", () => {
    keeps({ name: "", from: ["a"], via: [], to: ["a"] });
  });

  // Keys that read like the runner's own words, an attribute or nothing.
  for (const k of ["no text", "a b=c", ""]) {
    it(`a row keyed ${JSON.stringify(k)} holds that key and text and nothing else`, () => {
      keeps({ name: "", from: ["x"], to: [k, "x"] });
    });
  }

  // After the cases, so a fail-fast run still runs every valid case first.
  it("has cases with unique names", () => {
    expect(cases.length).toBeGreaterThan(0);
    expect(new Set(cases.map((c) => c.name)).size).toBe(cases.length);
  });

  it("has cases whose every field this runner reads, in its type", () => {
    expect(invalid).toEqual([]);
  });
});
