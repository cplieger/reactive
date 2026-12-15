// Keyed-list DOM reconciliation: reconcile() mount/update/onRemove + KEY_ATTR.
import { describe, it, expect, vi } from "vitest";
import { signal, effect, reconcile, KEY_ATTR } from "../index.js";
import type { ReconcileSpec } from "../index.js";
import { attributeWrites } from "../test-helpers/writes.js";

describe("reconcile", () => {
  it("mounts items into empty parent", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    reconcile(parent, [{ id: "a" }, { id: "b" }], {
      key: (i) => i.id,
      mount: (i) => {
        const el = document.createElement("span");
        el.textContent = i.id;
        return el;
      },
    });
    expect(parent.children.length).toBe(2);
    expect(parent.children[0]!.getAttribute(KEY_ATTR)).toBe("a");
  });

  it("removes orphans", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    reconcile(parent, [{ id: "a" }, { id: "b" }], {
      key: (i) => i.id,
      mount: (i) => {
        const el = document.createElement("span");
        el.textContent = i.id;
        return el;
      },
    });
    reconcile(parent, [{ id: "a" }], {
      key: (i) => i.id,
      mount: (i) => {
        const el = document.createElement("span");
        el.textContent = i.id;
        return el;
      },
    });
    expect(parent.children.length).toBe(1);
  });

  it("calls onRemove for orphans", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    const removed: string[] = [];
    const spec = {
      key: (i: { id: string }) => i.id,
      mount: (i: { id: string }) => {
        const el = document.createElement("span");
        el.textContent = i.id;
        return el;
      },
      onRemove: (_el: HTMLElement, key: string) => {
        removed.push(key);
      },
    };
    reconcile(parent, [{ id: "a" }, { id: "b" }], spec);
    reconcile(parent, [{ id: "b" }], spec);
    expect(removed).toEqual(["a"]);
  });

  it("reorders without remounting", () => {
    expect.assertions(2);
    const parent = document.createElement("div");
    const spec = {
      key: (i: { id: string }) => i.id,
      mount: (i: { id: string }) => {
        const el = document.createElement("div");
        el.textContent = i.id;
        return el;
      },
    };
    reconcile(parent, [{ id: "a" }, { id: "b" }, { id: "c" }], spec);
    const origB = parent.children[1]!;
    reconcile(parent, [{ id: "c" }, { id: "b" }, { id: "a" }], spec);
    expect(parent.children[1]).toBe(origB); // same DOM node
    expect(parent.children[0]!.textContent).toBe("c");
  });

  it("calls update on existing items", () => {
    expect.assertions(1);
    const parent = document.createElement("div");
    const updated: string[] = [];
    const spec = {
      key: (i: { id: string; v: number }) => i.id,
      mount: (i: { id: string; v: number }) => {
        const el = document.createElement("div");
        el.textContent = String(i.v);
        return el;
      },
      update: (el: HTMLElement, i: { id: string; v: number }) => {
        el.textContent = String(i.v);
        updated.push(i.id);
      },
    };
    reconcile(parent, [{ id: "a", v: 1 }], spec);
    reconcile(parent, [{ id: "a", v: 2 }], spec);
    expect(updated).toEqual(["a"]);
  });
});

describe("reconcile: extended", () => {
  interface Item {
    id: string;
    label: string;
  }

  function mount(item: Item): HTMLElement {
    const li = document.createElement("li");
    li.textContent = item.label;
    return li;
  }

  function update(el: HTMLElement, item: Item): void {
    el.textContent = item.label;
  }

  const spec: ReconcileSpec<Item> = { key: (i) => i.id, mount, update };

  function rendered(parent: ParentNode): string[] {
    const out: string[] = [];
    for (let n = parent.firstChild; n !== null; n = n.nextSibling) {
      if (n.nodeType === 1) {
        out.push((n as HTMLElement).textContent ?? "");
      }
    }
    return out;
  }

  function snapshotRefs(parent: ParentNode): HTMLElement[] {
    const out: HTMLElement[] = [];
    for (let n = parent.firstChild; n !== null; n = n.nextSibling) {
      if (n.nodeType === 1) {
        out.push(n as HTMLElement);
      }
    }
    return out;
  }

  function makeUL(): HTMLUListElement {
    return document.createElement("ul");
  }

  describe("empty cases", () => {
    it("empty parent + empty items → no-op", () => {
      const ul = makeUL();
      reconcile(ul, [], spec);
      expect(ul.children.length).toBe(0);
    });

    it("populated parent + empty items → all removed", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "B"]);
      reconcile(ul, [], spec);
      expect(ul.children.length).toBe(0);
    });

    it("empty parent + items → all mounted in order", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "B", "C"]);
    });
  });

  describe("identity preservation", () => {
    it("no-op call: every element kept by reference", () => {
      const ul = makeUL();
      const items: Item[] = [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
        { id: "c", label: "C" },
      ];
      reconcile(ul, items, spec);
      const before = snapshotRefs(ul);
      reconcile(ul, items, spec);
      const after = snapshotRefs(ul);
      expect(after).toEqual(before);
    });

    it("update mutates in place; identity preserved", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        spec,
      );
      const [aBefore, bBefore] = snapshotRefs(ul);
      reconcile(
        ul,
        [
          { id: "a", label: "A!" },
          { id: "b", label: "B!" },
        ],
        spec,
      );
      const [aAfter, bAfter] = snapshotRefs(ul);
      expect(aAfter).toBe(aBefore);
      expect(bAfter).toBe(bBefore);
      expect(rendered(ul)).toEqual(["A!", "B!"]);
    });

    it("reorder: identity preserved across moves", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      const refs = new Map<string, HTMLElement>();
      for (const el of snapshotRefs(ul)) {
        refs.set(el.getAttribute(KEY_ATTR) ?? "", el);
      }
      reconcile(
        ul,
        [
          { id: "c", label: "C" },
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["C", "A", "B"]);
      for (const el of snapshotRefs(ul)) {
        const k = el.getAttribute(KEY_ATTR) ?? "";
        expect(el).toBe(refs.get(k));
      }
    });
  });

  describe("insert / remove / mixed", () => {
    it("appends new items at end", () => {
      const ul = makeUL();
      reconcile(ul, [{ id: "a", label: "A" }], spec);
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "B", "C"]);
    });

    it("prepends new items at front", () => {
      const ul = makeUL();
      reconcile(ul, [{ id: "z", label: "Z" }], spec);
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "z", label: "Z" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "B", "Z"]);
    });

    it("inserts in the middle", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "B", "C"]);
    });

    it("removes from the middle", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["A", "C"]);
    });

    it("reverse order", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      reconcile(
        ul,
        [
          { id: "c", label: "C" },
          { id: "b", label: "B" },
          { id: "a", label: "A" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["C", "B", "A"]);
    });

    it("mixed: insert + remove + update + reorder", () => {
      const ul = makeUL();
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        spec,
      );
      reconcile(
        ul,
        [
          { id: "d", label: "D" },
          { id: "b", label: "B!" },
          { id: "a", label: "A" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["D", "B!", "A"]);
    });
  });

  describe("update optionality", () => {
    it("omitting update leaves existing rows unchanged", () => {
      const ul = makeUL();
      const noUpdateSpec: ReconcileSpec<Item> = { key: (i) => i.id, mount };
      reconcile(ul, [{ id: "a", label: "A" }], noUpdateSpec);
      reconcile(ul, [{ id: "a", label: "A — but ignored" }], noUpdateSpec);
      expect(rendered(ul)).toEqual(["A"]);
    });

    it("update is called only on existing items, not on freshly-mounted ones", () => {
      const ul = makeUL();
      let updateCalls = 0;
      const countingSpec: ReconcileSpec<Item> = {
        key: (i) => i.id,
        mount,
        update: (el, item) => {
          updateCalls++;
          update(el, item);
        },
      };
      reconcile(ul, [{ id: "a", label: "A" }], countingSpec);
      expect(updateCalls).toBe(0);
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        countingSpec,
      );
      expect(updateCalls).toBe(1);
    });
  });

  describe("non-keyed siblings preserved", () => {
    it("ignores children without data-reconcile-key", () => {
      const ul = makeUL();
      const header = document.createElement("li");
      header.className = "header";
      header.textContent = "HEADER";
      ul.appendChild(header);

      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        spec,
      );
      expect(rendered(ul)).toEqual(["HEADER", "A", "B"]);
      expect(ul.querySelector(".header")).toBe(header);

      reconcile(ul, [{ id: "b", label: "B" }], spec);
      expect(rendered(ul)).toEqual(["HEADER", "B"]);
      expect(ul.querySelector(".header")).toBe(header);
    });
  });

  describe("signal integration", () => {
    it("effect + reconcile patches DOM on every signal mutation", () => {
      const ul = makeUL();
      const items = signal<readonly Item[]>([]);
      const stop = effect(() => {
        reconcile(ul, items.value, spec);
      });

      items.value = [{ id: "a", label: "A" }];
      expect(rendered(ul)).toEqual(["A"]);

      items.value = [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ];
      expect(rendered(ul)).toEqual(["A", "B"]);

      const aBefore = ul.children[0];
      items.value = [
        { id: "b", label: "B" },
        { id: "a", label: "A!" },
      ];
      expect(rendered(ul)).toEqual(["B", "A!"]);
      expect(ul.children[1]).toBe(aBefore);

      items.value = [];
      expect(ul.children.length).toBe(0);

      stop();
    });
  });

  describe("idempotency", () => {
    it("calling twice with the same input is a no-op the second time", () => {
      const ul = makeUL();
      const items: Item[] = [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
        { id: "c", label: "C" },
      ];
      reconcile(ul, items, spec);
      const before = snapshotRefs(ul);
      reconcile(ul, items, spec);
      const after = snapshotRefs(ul);
      expect(after).toEqual(before);
      expect(rendered(ul)).toEqual(["A", "B", "C"]);
    });
  });

  describe("data-reconcile-key tagging", () => {
    it("mounted elements receive the key as data-reconcile-key", () => {
      const ul = makeUL();
      reconcile(ul, [{ id: "alpha", label: "A" }], spec);
      expect(ul.children[0]!.getAttribute(KEY_ATTR)).toBe("alpha");
    });

    it("subsequent mounts with the same key reuse the existing element", () => {
      const ul = makeUL();
      reconcile(ul, [{ id: "x", label: "X" }], spec);
      const first = ul.children[0];
      reconcile(ul, [{ id: "x", label: "X2" }], spec);
      expect(ul.children[0]).toBe(first);
      expect(first?.textContent).toBe("X2");
    });
  });

  describe("onRemove hook", () => {
    it("fires for each orphaned element with element + key", () => {
      const ul = makeUL();
      const removed: string[] = [];
      const teardownSpec: ReconcileSpec<Item> = {
        key: (i) => i.id,
        mount,
        update,
        onRemove: (_el, key) => {
          removed.push(key);
        },
      };
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
          { id: "c", label: "C" },
        ],
        teardownSpec,
      );
      reconcile(ul, [{ id: "b", label: "B" }], teardownSpec);
      expect(removed.sort()).toEqual(["a", "c"]);
    });

    it("does not fire when an element is kept (just moved or updated)", () => {
      const ul = makeUL();
      const removed: string[] = [];
      const teardownSpec: ReconcileSpec<Item> = {
        key: (i) => i.id,
        mount,
        update,
        onRemove: (_, key) => {
          removed.push(key);
        },
      };
      reconcile(
        ul,
        [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
        teardownSpec,
      );
      reconcile(
        ul,
        [
          { id: "b", label: "B!" },
          { id: "a", label: "A!" },
        ],
        teardownSpec,
      );
      expect(removed).toEqual([]);
    });
  });

  describe("nested usage", () => {
    it("inner reconcile inside mount/update produces correctly-keyed sublists", () => {
      interface Section {
        id: string;
        rows: Item[];
      }
      const root = document.createElement("div");

      const renderRow: ReconcileSpec<Item> = {
        key: (i) => i.id,
        mount: (i) => {
          const li = document.createElement("li");
          li.textContent = i.label;
          return li;
        },
        update: (el, i) => {
          el.textContent = i.label;
        },
      };

      const renderSection: ReconcileSpec<Section> = {
        key: (s) => s.id,
        mount: (s) => {
          const sec = document.createElement("section");
          const ul = document.createElement("ul");
          sec.appendChild(ul);
          reconcile(ul, s.rows, renderRow);
          return sec;
        },
        update: (sec, s) => {
          const ul = sec.querySelector("ul");
          if (ul !== null) {
            reconcile(ul, s.rows, renderRow);
          }
        },
      };

      reconcile(
        root,
        [
          {
            id: "s1",
            rows: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
          { id: "s2", rows: [{ id: "c", label: "C" }] },
        ],
        renderSection,
      );

      const sec1 = root.children[0]!;
      expect(rendered(sec1.querySelector("ul")!)).toEqual(["A", "B"]);
      expect(rendered(root.children[1]!.querySelector("ul")!)).toEqual(["C"]);

      const sec1Before = sec1;
      reconcile(
        root,
        [
          { id: "s1", rows: [{ id: "a", label: "A!" }] },
          {
            id: "s2",
            rows: [
              { id: "c", label: "C" },
              { id: "d", label: "D" },
            ],
          },
        ],
        renderSection,
      );

      expect(root.children[0]).toBe(sec1Before);
      expect(rendered(root.children[0]!.querySelector("ul")!)).toEqual(["A!"]);
      expect(rendered(root.children[1]!.querySelector("ul")!)).toEqual(["C", "D"]);
    });
  });
});

describe("reconcile: edge cases", () => {
  it("a key given twice throws a TypeError naming it and leaves the list as it was", () => {
    const parent = document.createElement("div");
    const spec: ReconcileSpec<{ id: string }> = {
      key: (i) => i.id,
      mount: (i) => {
        const el = document.createElement("span");
        el.textContent = i.id;
        return el;
      },
    };
    reconcile(parent, [{ id: "a" }, { id: "b" }], spec);
    const before = [...parent.children];
    const call = (): void => {
      reconcile(parent, [{ id: "b" }, { id: "x" }, { id: "b" }], spec);
    };
    expect(call).toThrow(TypeError);
    expect(call).toThrow('reconcile: the key "b" is given twice');
    expect([...parent.children]).toEqual(before);
  });
});

describe("reconcile: large scale", () => {
  it("1000 keyed nodes: full reverse preserves identity", () => {
    const parent = document.createElement("div");
    const items = Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, label: `L${i}` }));
    const spec = {
      key: (i: { id: string; label: string }) => i.id,
      mount: (i: { id: string; label: string }) => {
        const el = document.createElement("span");
        el.textContent = i.label;
        return el;
      },
      update: (el: HTMLElement, i: { id: string; label: string }) => {
        el.textContent = i.label;
      },
    };

    reconcile(parent, items, spec);
    expect(parent.children.length).toBe(1000);

    const firstEl = parent.children[0]!;
    const lastEl = parent.children[999]!;

    const reversed = [...items].reverse();
    reconcile(parent, reversed, spec);
    expect(parent.children.length).toBe(1000);
    expect(parent.children[0]).toBe(lastEl);
    expect(parent.children[999]).toBe(firstEl);
  });

  it("1000 nodes: remove every other, then re-add", () => {
    const parent = document.createElement("div");
    const items = Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, label: `L${i}` }));
    const removed: string[] = [];
    const spec = {
      key: (i: { id: string; label: string }) => i.id,
      mount: (i: { id: string; label: string }) => {
        const el = document.createElement("span");
        el.textContent = i.label;
        return el;
      },
      update: (el: HTMLElement, i: { id: string; label: string }) => {
        el.textContent = i.label;
      },
      onRemove: (_el: HTMLElement, key: string) => {
        removed.push(key);
      },
    };

    reconcile(parent, items, spec);

    const evens = items.filter((_, i) => i % 2 === 0);
    reconcile(parent, evens, spec);
    expect(parent.children.length).toBe(500);
    expect(removed.length).toBe(500);

    removed.length = 0;
    reconcile(parent, items, spec);
    expect(parent.children.length).toBe(1000);
    expect(removed.length).toBe(0);
  });

  it("shuffle 1000 nodes preserves identity", () => {
    const parent = document.createElement("div");
    const items = Array.from({ length: 1000 }, (_, i) => ({ id: `k${i}`, label: `L${i}` }));
    const spec = {
      key: (i: { id: string; label: string }) => i.id,
      mount: (i: { id: string; label: string }) => {
        const el = document.createElement("span");
        el.textContent = i.label;
        return el;
      },
      update: (el: HTMLElement, i: { id: string; label: string }) => {
        el.textContent = i.label;
      },
    };

    reconcile(parent, items, spec);
    const refMap = new Map<string, Element>();
    for (const el of Array.from(parent.children)) {
      refMap.set(el.getAttribute("data-reconcile-key")!, el);
    }

    // Deterministic shuffle (linear-congruential, fixed seed) so a failure reproduces.
    const shuffled = [...items];
    let seed = 12345;
    for (let i = shuffled.length - 1; i > 0; i--) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const j = seed % (i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
    }

    reconcile(parent, shuffled, spec);
    expect(parent.children.length).toBe(1000);

    for (const el of Array.from(parent.children)) {
      const key = el.getAttribute("data-reconcile-key")!;
      expect(el).toBe(refMap.get(key));
    }
  });
});

describe("reconcile: randomized insert/remove/reorder", () => {
  function makeSpec() {
    return {
      key: (i: { id: string }) => i.id,
      mount: (i: { id: string; v: number }) => {
        const el = document.createElement("div");
        el.textContent = String(i.v);
        return el;
      },
      update: (el: HTMLElement, i: { id: string; v: number }) => {
        el.textContent = String(i.v);
      },
      onRemove: vi.fn(),
    };
  }

  it("50 seeded iterations keep DOM order in sync with the model", () => {
    const parent = document.createElement("div");
    const spec = makeSpec();
    const items: { id: string; v: number }[] = [];
    let nextId = 0;
    let seed = 42;
    // Deterministic linear-congruential RNG so a failure reproduces.
    const rng = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let iter = 0; iter < 50; iter++) {
      const action = rng();
      if (action < 0.3 && items.length > 0) {
        const idx = Math.floor(rng() * items.length);
        items.splice(idx, 1);
      } else if (action < 0.6) {
        const idx = Math.floor(rng() * (items.length + 1));
        items.splice(idx, 0, { id: `id${nextId++}`, v: iter });
      } else if (items.length > 1) {
        const i = Math.floor(rng() * items.length);
        let j = Math.floor(rng() * items.length);
        if (j === i) {
          j = (j + 1) % items.length;
        }
        [items[i], items[j]] = [items[j]!, items[i]!];
      }
      reconcile(parent, items, spec);
      expect(parent.children.length).toBe(items.length);
      for (let k = 0; k < items.length; k++) {
        expect(parent.children[k]!.getAttribute("data-reconcile-key")).toBe(items[k]!.id);
      }
    }
  });
});

describe("reconcile: a throwing lifecycle callback propagates", () => {
  it("key throw propagates to the caller", () => {
    const parent = document.createElement("div");
    expect(() => {
      reconcile(parent, [{ id: 1 }], {
        key: () => {
          throw new Error("key-throw");
        },
        mount: (item) => {
          const el = document.createElement("div");
          el.textContent = String(item);
          return el;
        },
      });
    }).toThrow("key-throw");
  });

  it("mount throw propagates to the caller", () => {
    const parent = document.createElement("div");
    expect(() => {
      reconcile(parent, [{ id: 1 }], {
        key: (item) => String(item.id),
        mount: () => {
          throw new Error("mount-throw");
        },
      });
    }).toThrow("mount-throw");
  });

  it("update throw propagates to the caller", () => {
    const parent = document.createElement("div");
    const spec = {
      key: (item: { id: number; v: string }) => String(item.id),
      mount: (item: { id: number; v: string }) => {
        const el = document.createElement("div");
        el.setAttribute(KEY_ATTR, String(item.id));
        return el;
      },
      update: () => {
        throw new Error("update-throw");
      },
    };
    reconcile(parent, [{ id: 1, v: "a" }], spec);
    expect(() => {
      reconcile(parent, [{ id: 1, v: "b" }], spec);
    }).toThrow("update-throw");
  });

  it("onRemove throw propagates to the caller", () => {
    const parent = document.createElement("div");
    const spec = {
      key: (item: { id: number }) => String(item.id),
      mount: (item: { id: number }) => {
        const el = document.createElement("div");
        el.setAttribute(KEY_ATTR, String(item.id));
        return el;
      },
      onRemove: () => {
        throw new Error("onRemove-throw");
      },
    };
    reconcile(parent, [{ id: 1 }, { id: 2 }], spec);
    expect(() => {
      reconcile(parent, [{ id: 1 }], spec); // removes id=2, onRemove throws
    }).toThrow("onRemove-throw");
  });
});

describe("reconcile: in-place move guard (focus preservation)", () => {
  it("keeps focus in a row whose content updates while its position is unchanged", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const spec = {
      key: (i: { id: string; v: number }) => i.id,
      mount: (i: { id: string; v: number }) => {
        const input = document.createElement("input");
        input.value = String(i.v);
        return input;
      },
      update: (el: HTMLElement, i: { id: string; v: number }) => {
        (el as HTMLInputElement).value = String(i.v);
      },
    };
    reconcile(
      parent,
      [
        { id: "a", v: 1 },
        { id: "b", v: 2 },
      ],
      spec,
    );
    const inputA = parent.children[0] as HTMLInputElement;
    inputA.focus();
    expect(document.activeElement).toBe(inputA);
    // Content-only change, same order: row "a" must NOT be re-inserted. Re-inserting
    // an already-positioned node detaches+reattaches it, which blurs the focused input.
    reconcile(
      parent,
      [
        { id: "a", v: 9 },
        { id: "b", v: 2 },
      ],
      spec,
    );
    expect(document.activeElement).toBe(inputA);
    parent.remove();
  });
});

describe("reconcile: non-element children in the parent", () => {
  it("ignores text and comment nodes while reusing the keyed elements around them", () => {
    expect.assertions(4);
    const parent = document.createElement("ul");
    // The shape a server-rendered container arrives in: indentation text nodes
    // and a comment marker between the real rows.
    parent.appendChild(document.createTextNode("\n  "));
    parent.appendChild(document.createComment("rows"));
    const rowA = document.createElement("li");
    rowA.setAttribute(KEY_ATTR, "a");
    parent.appendChild(rowA);

    const spec: ReconcileSpec<string> = {
      key: (id) => id,
      mount: (id) => {
        const li = document.createElement("li");
        li.textContent = id;
        return li;
      },
    };
    reconcile(parent, ["a", "b"], spec);

    // Only elements carry keys; asking a text node for its attributes would
    // throw, so the scan has to skip them.
    expect(parent.children.length).toBe(2);
    expect(parent.children[0]).toBe(rowA);
    expect(parent.children[1]!.getAttribute(KEY_ATTR)).toBe("b");
    expect(parent.childNodes[0]!.nodeType).toBe(3);
  });
});

// A surviving row must not be re-seated because a later row left.
//
// FOCUS is the observable, and identity is not: a re-seat rebuilds the element's
// rendering while preserving both identity and order, so these cases assert focus
// first. A real browser is required — a DOM emulator does not blur on a re-seat.
describe("reconcile does not disturb the rows it kept", () => {
  const spec: ReconcileSpec<string> = {
    key: (id) => id,
    mount: (id) => {
      const b = document.createElement("button");
      b.textContent = id;
      return b;
    },
  };

  /** A parent in the DOCUMENT — `focus()` is a no-op on a detached tree, so a case built
   *  off-document would pass whatever the function did. */
  function seated(ids: string[]): { parent: HTMLElement; first: HTMLButtonElement } {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    reconcile(parent, ids, spec);
    const first = parent.children[0] as HTMLButtonElement;
    first.focus();
    expect(document.activeElement).toBe(first);
    return { parent, first };
  }

  it("keeps focus on a row when a LATER row is removed", () => {
    const { parent, first } = seated(["a", "b", "c"]);
    try {
      reconcile(parent, ["a", "c"], spec);

      expect(document.activeElement, "the kept row was re-seated").toBe(first);
      expect(parent.children[0]).toBe(first);
      expect([...parent.children].map((c) => c.textContent)).toEqual(["a", "c"]);
    } finally {
      parent.remove();
    }
  });

  it("keeps focus on a row when a LATER row's key CHANGES", () => {
    const { parent, first } = seated(["a", "b", "c"]);
    try {
      // A key change is a removal plus an insertion, so it exercised the same path.
      reconcile(parent, ["a", "b2", "c"], spec);

      expect(document.activeElement, "the kept row was re-seated").toBe(first);
      expect([...parent.children].map((c) => c.textContent)).toEqual(["a", "b2", "c"]);
    } finally {
      parent.remove();
    }
  });

  it("keeps focus when every OTHER row is removed", () => {
    const { parent, first } = seated(["a", "b", "c", "d"]);
    try {
      reconcile(parent, ["a"], spec);

      expect(document.activeElement).toBe(first);
      expect(parent.children.length).toBe(1);
    } finally {
      parent.remove();
    }
  });

  // The cases that already held, kept as controls: without them a fix that re-seated
  // NOTHING — or one that stopped placing rows at all — would look like a pass.
  it("keeps focus when a row is INSERTED before the tail", () => {
    const { parent, first } = seated(["a", "c"]);
    try {
      reconcile(parent, ["a", "b", "c"], spec);

      expect(document.activeElement).toBe(first);
      expect([...parent.children].map((c) => c.textContent)).toEqual(["a", "b", "c"]);
    } finally {
      parent.remove();
    }
  });

  it("keeps focus when nothing about the list moved", () => {
    const { parent, first } = seated(["a", "b", "c"]);
    try {
      reconcile(parent, ["a", "b", "c"], spec);

      expect(document.activeElement).toBe(first);
    } finally {
      parent.remove();
    }
  });

  it("keeps focus on a row a reorder swaps with its neighbour", () => {
    const { parent, first } = seated(["a", "b", "c"]);
    try {
      reconcile(parent, ["b", "a", "c"], spec);

      expect([...parent.children].map((c) => c.textContent)).toEqual(["b", "a", "c"]);
      expect(document.activeElement, "the focused row was re-seated").toBe(first);
    } finally {
      parent.remove();
    }
  });

  // `onRemove` now runs BEFORE the survivors are placed. It is handed its own element,
  // intact and still in the tree, which is what every consumer reads.
  it("hands onRemove a live element whose own subtree is intact", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const seen: { key: string; connected: boolean; label: string }[] = [];
    const withChild: ReconcileSpec<string> = {
      key: (id) => id,
      mount: (id) => {
        const row = document.createElement("div");
        const label = document.createElement("span");
        label.className = "label";
        label.textContent = id;
        row.appendChild(label);
        return row;
      },
      onRemove: (el, key) => {
        seen.push({
          key,
          connected: el.isConnected,
          label: el.querySelector(".label")?.textContent ?? "",
        });
      },
    };
    try {
      reconcile(parent, ["a", "b"], withChild);
      reconcile(parent, ["a"], withChild);

      expect(seen).toEqual([{ key: "b", connected: true, label: "b" }]);
    } finally {
      parent.remove();
    }
  });
});

describe("reconcile: a reorder moves the fewest rows and never the focused one", () => {
  const spec: ReconcileSpec<string> = {
    key: (id) => id,
    mount: (id) => {
      const row = document.createElement("li");
      row.textContent = id;
      row.append(document.createElement("input"));
      return row;
    },
  };
  const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `k${String(i)}`);
  const labels = (parent: ParentNode): (string | null)[] =>
    [...parent.children].map((c) => c.textContent);

  /** The keyed rows `act` took out of `parent`, whether or not it put them back. */
  function moved(parent: Node, act: () => void): string[] {
    const watch = new MutationObserver(() => undefined);
    watch.observe(parent, { childList: true });
    act();
    const out = watch
      .takeRecords()
      .flatMap((r) => [...r.removedNodes])
      .map((n) => (n as Element).getAttribute(KEY_ATTR) ?? "");
    watch.disconnect();
    return out;
  }

  function list(keys: string[]): HTMLUListElement {
    const ul = document.createElement("ul");
    document.body.append(ul);
    reconcile(ul, keys, spec);
    return ul;
  }

  it("keeps focus in a row the reorder sends to the end", () => {
    const ul = list(["a", "b", "c"]);
    try {
      const input = ul.children[0]!.querySelector("input")!;
      input.focus();

      reconcile(ul, ["b", "c", "a"], spec);

      expect(labels(ul)).toEqual(["b", "c", "a"]);
      expect(document.activeElement, "the focused row was re-seated").toBe(input);
    } finally {
      ul.remove();
    }
  });

  it("keeps focus in a row through a full reverse", () => {
    const keys = ids(20);
    const ul = list(keys);
    try {
      const input = ul.children[3]!.querySelector("input")!;
      input.focus();

      const reversed = moved(ul, () => {
        reconcile(ul, [...keys].reverse(), spec);
      });

      expect(labels(ul)).toEqual([...keys].reverse());
      expect(document.activeElement, "the focused row was re-seated").toBe(input);
      expect(reversed).not.toContain("k3");
    } finally {
      ul.remove();
    }
  });

  it("keeps focus in a row inside a shadow root", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const ul = document.createElement("ul");
    host.attachShadow({ mode: "open" }).append(ul);
    try {
      reconcile(ul, ["a", "b", "c"], spec);
      const input = ul.children[0]!.querySelector("input")!;
      input.focus();

      reconcile(ul, ["c", "b", "a"], spec);

      expect(labels(ul)).toEqual(["c", "b", "a"]);
      expect(ul.getRootNode()).toBeInstanceOf(ShadowRoot);
      expect((ul.getRootNode() as ShadowRoot).activeElement, "the focused row was re-seated").toBe(
        input,
      );
    } finally {
      host.remove();
    }
  });

  it("moves only the row that changed place", () => {
    const keys = ids(100);
    const ul = list(keys);
    try {
      const next = [keys[99]!, ...keys.slice(0, 99)];

      expect(moved(ul, () => reconcile(ul, next, spec))).toEqual(["k99"]);
      expect(labels(ul)).toEqual(next);
    } finally {
      ul.remove();
    }
  });

  it("moves no row when an unkeyed element follows a long list", () => {
    const keys = ids(240);
    const ul = list(keys);
    const foot = document.createElement("li");
    ul.append(foot);
    try {
      expect(moved(ul, () => reconcile(ul, keys, spec))).toEqual([]);
      expect(ul.lastElementChild).toBe(foot);
    } finally {
      ul.remove();
    }
  });

  it("puts a row added at the end before an unkeyed element that follows the list", () => {
    const ul = list(["a", "b"]);
    const foot = document.createElement("li");
    foot.textContent = "foot";
    ul.append(foot);
    try {
      expect(moved(ul, () => reconcile(ul, ["a", "b", "c"], spec))).toEqual([]);
      expect(labels(ul)).toEqual(["a", "b", "c", "foot"]);
    } finally {
      ul.remove();
    }
  });

  it("puts the rows of an emptied list where the last ones were", () => {
    const ul = list(["a", "b"]);
    const foot = document.createElement("li");
    foot.textContent = "foot";
    ul.append(foot);
    try {
      reconcile(ul, [], spec);
      reconcile(ul, [], spec);
      reconcile(ul, ["c"], spec);
      expect(labels(ul)).toEqual(["c", "foot"]);
    } finally {
      ul.remove();
    }
  });

  it("appends rows to a parent that never held one, after its other children", () => {
    const ul = document.createElement("ul");
    const head = document.createElement("li");
    head.textContent = "head";
    ul.append(head);
    reconcile(ul, ["a", "b"], spec);
    expect(labels(ul)).toEqual(["head", "a", "b"]);
  });
});

// A form exposes each named field as a property that shadows the built-in member
// of that name (https://html.spec.whatwg.org/multipage/forms.html#the-form-element).
describe("reconcile: forms whose fields are named after DOM members", () => {
  const SHADOWED = [
    "firstChild",
    "nextSibling",
    "parentNode",
    "nodeType",
    "getAttribute",
    "setAttribute",
    "insertBefore",
    "remove",
    "getRootNode",
  ];

  function withFields(tag: string, id: string): HTMLElement {
    const row = document.createElement(tag);
    row.textContent = id;
    for (const name of SHADOWED) {
      const field = document.createElement("input");
      field.name = name;
      row.append(field);
    }
    return row;
  }

  it("keys, keeps and reorders rows that are forms", () => {
    const parent = document.createElement("div");
    document.body.append(parent);
    const spec: ReconcileSpec<string> = { key: (id) => id, mount: (id) => withFields("form", id) };
    try {
      reconcile(parent, ["a", "b", "c"], spec);
      const [a, b, c] = [...parent.children];
      const field = a!.querySelector("input")!;
      field.focus();

      reconcile(parent, ["a", "c", "b"], spec);
      expect(parent.children[0]).toBe(a);
      expect(parent.children[1]).toBe(c);
      expect(parent.children[2]).toBe(b);
      expect(document.activeElement, "the unmoved row was re-seated").toBe(field);

      reconcile(parent, ["c"], spec);
      expect(parent.children.length).toBe(1);
      expect(parent.children[0]).toBe(c);
    } finally {
      parent.remove();
    }
  });

  it("reconciles rows inside a form", () => {
    const form = document.createElement("form");
    document.body.append(form);
    const spec: ReconcileSpec<string> = { key: (id) => id, mount: (id) => withFields("div", id) };
    try {
      reconcile(form, ["a", "b"], spec);
      const [a, b] = [...form.children];

      reconcile(form, ["b", "a", "c"], spec);
      expect(form.children[0]).toBe(b);
      expect(form.children[1]).toBe(a);
      expect([...form.children].map((r) => r.textContent)).toEqual(["b", "a", "c"]);
    } finally {
      Element.prototype.remove.call(form);
    }
  });

  it("keeps focus through a reorder when the document has an image named activeElement", () => {
    const img = document.createElement("img");
    img.name = "activeElement";
    const parent = document.createElement("div");
    document.body.append(img, parent);
    const spec: ReconcileSpec<string> = { key: (id) => id, mount: (id) => withFields("div", id) };
    try {
      reconcile(parent, ["a", "b", "c"], spec);
      const field = parent.children[0]!.querySelector("input")!;
      field.focus();

      reconcile(parent, ["b", "c", "a"], spec);

      expect([...parent.children].map((r) => r.textContent)).toEqual(["b", "c", "a"]);
      expect(Reflect.get(Document.prototype, "activeElement", document)).toBe(field);
    } finally {
      img.remove();
      parent.remove();
    }
  });
});

describe("reconcile writes only what changed", () => {
  it("queues no attribute record for an update with the same keys", async () => {
    expect.assertions(1);
    const parent = document.createElement("ul");
    const spec: ReconcileSpec<string> = {
      key: (k) => k,
      mount: (k) => {
        const li = document.createElement("li");
        li.setAttribute("role", "option");
        li.setAttribute("tabindex", "-1");
        li.textContent = k;
        return li;
      },
    };
    reconcile(parent, ["a", "b", "c"], spec);

    expect(await attributeWrites(parent, () => reconcile(parent, ["a", "b", "c"], spec))).toEqual(
      [],
    );
  });
});
