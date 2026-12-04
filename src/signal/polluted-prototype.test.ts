import { describe, expect, it, vi } from "vitest";

import { computed, createBus, createRoot, on, resource, signal, SignalMap } from "../index.js";

// Each case pollutes Object.prototype only while it runs.
function polluted<R>(fields: Record<string, unknown>, fn: () => R): R {
  for (const [field, value] of Object.entries(fields)) {
    Object.defineProperty(Object.prototype, field, { value, writable: true, configurable: true });
  }
  try {
    return fn();
  } finally {
    for (const field of Object.keys(fields)) {
      Reflect.deleteProperty(Object.prototype, field);
    }
  }
}

const never = (): boolean => true;

describe("signal options under a polluted Object.prototype", () => {
  it("signal, computed and SignalMap take no equals their options omit", () => {
    const seen = polluted({ equals: never }, () => {
      const s = signal(1, {});
      const c = computed(() => s.value * 10, {});
      const m = new SignalMap<number>({});
      const e = m.ensure("a", 1);
      expect(c.value).toBe(10);
      s.value = 2;
      e.value = 2;
      return [s.value, c.value, e.value];
    });
    expect(seen).toEqual([2, 20, 2]);
  });

  it("resource refetches on a source change with no equals its options omit", () => {
    const load = vi.fn((_source: string) => new Promise<never>(() => undefined));
    polluted({ equals: never }, () => {
      createRoot((dispose) => {
        const id = signal("a");
        resource(() => id.value, load, {});
        id.value = "b";
        dispose();
      });
    });
    expect(load.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
  });

  it("on runs its first call when defer is polluted", () => {
    const first = polluted({ defer: true }, () =>
      on(
        () => 1,
        (v) => v + 1,
        {},
      )(),
    );
    expect(first).toBe(2);
  });

  it("createBus reports a throwing handler with no onError its options omit", () => {
    const onError = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      polluted({ onError }, () => {
        const bus = createBus<{ ping: undefined }>({});
        bus.on("ping", () => {
          throw new Error("boom");
        });
        bus.emit("ping");
      });
      expect(onError).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});
