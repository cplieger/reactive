import { describe, expect, it } from "vitest";

import { codec, query } from "./index.js";
import { localPaths } from "./test-helpers/fixtures.js";

describe("codec.oneOf", () => {
  const c = codec.oneOf(["a", "b"]);
  it("takes only the listed values", () => {
    expect(c.parse("a")).toBe("a");
    expect(c.parse("b")).toBe("b");
    expect(c.parse("c")).toBeUndefined();
    expect(c.parse("")).toBeUndefined();
    expect(c.parse("A")).toBeUndefined();
    expect(c.format("b")).toBe("b");
  });
  it("refuses an inherited name", () => {
    expect(codec.oneOf(["a"]).parse("toString")).toBeUndefined();
  });
  it("refuses a listed value with a lone surrogate, which has no UTF-8 form", () => {
    expect(codec.oneOf(["\uD800", "a"]).parse("\uD800")).toBeUndefined();
  });
});

describe("codec.text", () => {
  it("takes every well-formed string by default, the empty one included", () => {
    const c = codec.text();
    expect(c.parse("")).toBe("");
    expect(c.parse("a b/é")).toBe("a b/é");
    expect(c.format("x")).toBe("x");
  });
  it.each([
    ["abc", 3],
    ["\u00e9", 2],
    ["a\u00e9", 3],
    ["\u20ac", 3],
    ["a\u20ac", 4],
    ["\u{1f600}", 4],
  ])("counts %j as %i UTF-8 bytes", (v, bytes) => {
    expect(codec.text({ minBytes: bytes, maxBytes: bytes }).parse(v)).toBe(v);
    expect(codec.text({ maxBytes: bytes - 1 }).parse(v)).toBeUndefined();
    expect(codec.text({ minBytes: bytes + 1 }).parse(v)).toBeUndefined();
  });
  it.each(["\uD800", "a\uDC00", "\uDC00\uD800"])("refuses %j, which has no UTF-8 form", (v) => {
    expect(codec.text({ minBytes: 3, maxBytes: 6 }).parse(v)).toBeUndefined();
  });
  it("takes minBytes to maxBytes inclusive", () => {
    const c = codec.text({ minBytes: 2, maxBytes: 3 });
    expect(["", "a", "ab", "\u00e9", "abc", "abcd"].map((v) => c.parse(v))).toEqual([
      undefined,
      undefined,
      "ab",
      "\u00e9",
      "abc",
      undefined,
    ]);
  });
  it("refuses a value the pattern does not match", () => {
    const c = codec.text({ pattern: /^[a-z]+$/ });
    expect(c.parse("abc")).toBe("abc");
    expect(c.parse("ab1")).toBeUndefined();
  });
  it("gives the same answer every call for a global or sticky pattern", () => {
    for (const flags of ["g", "y", "gy"]) {
      const c = codec.text({ pattern: new RegExp("^a$", flags) });
      expect([c.parse("a"), c.parse("a"), c.parse("a")]).toEqual(["a", "a", "a"]);
    }
  });
});

describe("codec.bool", () => {
  const c = codec.bool();
  it("takes true and false exactly", () => {
    expect([c.parse("true"), c.parse("false")]).toEqual([true, false]);
    expect([c.format(true), c.format(false)]).toEqual(["true", "false"]);
  });
  it.each(["", "1", "0", "True", "FALSE", " true", "true ", "yes", "on"])("refuses %j", (v) => {
    expect(c.parse(v)).toBeUndefined();
  });
});

describe("codec.int", () => {
  const c = codec.int();
  it("takes canonical decimal safe integers", () => {
    expect(c.parse("0")).toBe(0);
    expect(c.parse("42")).toBe(42);
    expect(c.parse("-7")).toBe(-7);
    expect(c.parse(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(c.format(-7)).toBe("-7");
  });
  it("refuses every other spelling", () => {
    for (const v of [
      "",
      "-0",
      "01",
      "+1",
      "1.0",
      "1e3",
      "0x10",
      " 1",
      "1 ",
      "Infinity",
      "NaN",
      String(Number.MAX_SAFE_INTEGER + 1),
    ]) {
      expect(c.parse(v), v).toBeUndefined();
    }
  });
  it("keeps min and max inclusive", () => {
    const r = codec.int({ min: 1, max: 3 });
    expect(r.parse("0")).toBeUndefined();
    expect(r.parse("1")).toBe(1);
    expect(r.parse("3")).toBe(3);
    expect(r.parse("4")).toBeUndefined();
  });
});

describe("codec.flag", () => {
  it("takes 1 only", () => {
    const c = codec.flag();
    expect(c.parse("1")).toBe(true);
    expect(c.parse("")).toBeUndefined();
    expect(c.parse("true")).toBeUndefined();
    expect(c.parse("0")).toBeUndefined();
    expect(c.format(true)).toBe("1");
  });
});

describe("codec.localPath", () => {
  const c = codec.localPath();
  it.each(localPaths.taken)("takes the path %j", (v) => {
    expect(c.parse(v)).toBe(v);
    expect(c.format(v)).toBe(v);
  });
  it.each(localPaths.refused)(
    "refuses %j, another origin or a value the URL parser rewrites",
    (v) => {
      expect(c.parse(v)).toBeUndefined();
    },
  );
  it("refuses a path with a lone surrogate, which has no UTF-8 form", () => {
    expect(c.parse("/a\uD800")).toBeUndefined();
  });
});

describe("query", () => {
  it("keeps the codec and, when given, the fallback", () => {
    const c = codec.int();
    expect(query(c)).toEqual({ codec: c, fallback: null, hasFallback: false });
    expect(query(c, 3)).toEqual({ codec: c, fallback: 3, hasFallback: true });
  });
});
