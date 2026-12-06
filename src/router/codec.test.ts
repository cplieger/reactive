import { describe, expect, it } from "vitest";

import { codec, query } from "./index.js";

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
});

describe("codec.text", () => {
  it("takes any string by default, the empty one included", () => {
    const c = codec.text();
    expect(c.parse("")).toBe("");
    expect(c.parse("a b/é")).toBe("a b/é");
    expect(c.format("x")).toBe("x");
  });
  it("refuses a value longer than max", () => {
    const c = codec.text({ max: 3 });
    expect(c.parse("abc")).toBe("abc");
    expect(c.parse("abcd")).toBeUndefined();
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
  it("takes a path on this origin", () => {
    expect(c.parse("/")).toBe("/");
    expect(c.parse("/messages/3?show=threads")).toBe("/messages/3?show=threads");
    expect(c.format("/a")).toBe("/a");
  });
  it("refuses another origin, however it is spelled", () => {
    for (const v of [
      "",
      "messages",
      "https://evil.example/",
      "//evil.example/",
      "/\t/evil.example/",
      "/\n/evil.example/",
      "/\\evil.example/",
      "\\\\evil.example/",
      "\\/evil.example/",
      "javascript:alert(1)",
      "//[",
      "%2F%2Fevil.example/",
      "/a\\b",
      "/a\u0000b",
      "/a\u001fb",
      "/a\u007fb",
    ]) {
      expect(c.parse(v), JSON.stringify(v)).toBeUndefined();
    }
  });
});

describe("query", () => {
  it("keeps the codec and, when given, the fallback", () => {
    const c = codec.int();
    expect(query(c)).toEqual({ codec: c, fallback: null, hasFallback: false });
    expect(query(c, 3)).toEqual({ codec: c, fallback: 3, hasFallback: true });
  });
});
