import { afterEach, describe, expect, it } from "vitest";

import { el, type AttrValue } from "./el.js";
import { patch } from "./reconcile-tree.js";

let host: HTMLElement | undefined;
afterEach(() => {
  host?.remove();
});

interface Entry {
  readonly value: string;
  readonly key?: boolean;
}
type Entries = readonly (string | Entry | readonly string[])[];

const option = (one: string | Entry): HTMLOptionElement => {
  const { value, key } = typeof one === "string" ? { value: one } : one;
  return el(
    "option",
    { value, ...(key === true && { "data-id": value }) },
    value,
  ) as HTMLOptionElement;
};
/** A select of `entries`, a list among them being a group, with `chosen`. */
function select(
  entries: Entries,
  chosen: readonly string[],
  attrs: Record<string, AttrValue> = {},
): HTMLSelectElement {
  const made = el(
    "select",
    attrs,
    ...entries.map((one) =>
      Array.isArray(one)
        ? el("optgroup", { label: one.join(" ") }, ...(one as string[]).map(option))
        : option(one as string | Entry),
    ),
  ) as HTMLSelectElement;
  made.selectedIndex = -1;
  for (const one of made.options) {
    if (chosen.includes(one.value)) {
      one.selected = true;
    }
  }
  return made;
}
/** What `after` shows once it was patched over `before`. */
function patched(before: HTMLSelectElement, after: HTMLSelectElement): readonly string[] {
  host = el("div", {}, before);
  document.body.append(host);
  patch(host, after);
  expect(host.firstElementChild).toBe(before);
  return [...before.selectedOptions].map((one) => one.value);
}
const keyed = (...values: readonly string[]): Entries =>
  values.map((value) => ({ value, key: true }));

describe("the choice of a select", () => {
  it.each<[string, Entries, string[], Entries, string[]]>([
    ["with one more at the end, which is chosen", ["a", "b"], ["a"], ["a", "b", "c"], ["c"]],
    ["with one more in front", ["a", "b", "c"], ["b"], ["x", "a", "b", "c"], ["b"]],
    ["with one more in front, the last being chosen", ["a", "b"], ["b"], ["x", "a", "b"], ["b"]],
    ["with one more by its key", keyed("a", "b", "c"), ["b"], keyed("a", "x", "b", "c"), ["b"]],
    [
      "with a new one by its key, which is chosen",
      keyed("a", "c"),
      ["c"],
      keyed("a", "b", "c"),
      ["b"],
    ],
    ["in another order", keyed("a", "b", "c"), ["a"], keyed("c", "b", "a"), ["b"]],
    ["with fewer", ["a", "b", "c"], ["c"], ["a", "b"], ["b"]],
    ["with one more in a group", [["a", "b"], "c"], ["a"], [["a", "b", "x"], "c"], ["x"]],
    ["with a whole new group", ["a"], ["a"], ["a", ["b", "c"]], ["c"]],
    ["where nothing is chosen", ["a", "b"], ["b"], ["a", "b", "c"], []],
    ["where nothing is chosen in its groups", [["a", "b"]], ["b"], [["a", "b", "c"]], []],
  ])("is the new one's, %s", (_, before, was, after, is) => {
    expect(patched(select(before, was), select(after, is))).toEqual(is);
  });

  it("is each of several, where several can be chosen", () => {
    const before = select(["a", "b", "c"], ["a", "c"], { multiple: true });
    const after = select(["a", "b", "x", "c"], ["b", "c"], { multiple: true });
    expect(patched(before, after)).toEqual(["b", "c"]);
  });

  it("is that of options given one by one", () => {
    host = select(["a", "b"], ["b"]);
    document.body.append(host);
    patch(
      host,
      ...["x", "a", "b"].map((value) => el("option", { value, selected: value === "x" }, value)),
    );
    expect((host as HTMLSelectElement).value).toBe("x");
  });

  it("is that of the options given to a group", () => {
    host = select([["a", "b"], "c"], ["c"]);
    document.body.append(host);
    const options = ["x", "a", "b"].map((value) =>
      el("option", { value, selected: value === "a" }, value),
    );
    patch(host.querySelector("optgroup")!, ...options);
    expect((host as HTMLSelectElement).value).toBe("a");
  });

  it("is that of its own options, of which one is named twice", () => {
    const own = select(["a", "b"], ["b"]);
    host = own;
    document.body.append(host);
    const [a, b] = [...own.options] as [HTMLOptionElement, HTMLOptionElement];
    patch(own, a, b, a);
    expect([...own.options]).toEqual([b, a]);
    expect(own.selectedOptions[0]).toBe(b);
  });

  it("is that of an option out of another select, in a group of several choices", () => {
    host = select([["a"]], ["a"], { multiple: true });
    document.body.append(host);
    const other = select(["a", "b"], ["b"]);
    patch(host.querySelector("optgroup")!, other.options[0]);
    expect((host as HTMLSelectElement).selectedOptions).toHaveLength(0);
  });

  it("is kept for options outside of a select", () => {
    host = el("datalist", {}, el("option", { value: "a" }));
    patch(host, el("option", { value: "a", selected: true }));
    expect((host.firstElementChild as HTMLOptionElement).selected).toBe(true);
  });

  it("goes back to the default of the new one when its form is reset", () => {
    const form = document.createElement("form");
    form.innerHTML = "<select><option>a</option><option selected>b</option></select>";
    host = form;
    document.body.append(form);
    const after = document.createElement("select");
    after.innerHTML = "<option>a</option><option selected>b</option><option>c</option>";
    after.value = "c";
    patch(form, after);
    const box = form.firstElementChild as HTMLSelectElement;
    expect(box.value).toBe("c");
    form.reset();
    expect(box.value).toBe("b");
  });

  it("is not written where it is the same, so it still follows its attribute", () => {
    const form = el("form", {}, select([], []));
    const box = form.firstElementChild as HTMLSelectElement;
    box.innerHTML = "<option>a</option><option selected>b</option>";
    host = form;
    document.body.append(form);
    const after = el("select");
    after.innerHTML = "<option>a</option><option selected>b</option><option>c</option>";
    patch(form, after);
    box.options[1]?.removeAttribute("selected");
    expect(box.value).toBe("a");
  });
});
