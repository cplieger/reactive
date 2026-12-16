/** Reads one address value; `parse` returns undefined for a value it refuses, and `format` writes what `parse` reads back. */
export interface Codec<T> {
  parse(v: string): T | undefined;
  format(v: T): string;
}

/** Takes exactly the listed values. */
function oneOf<const T extends string>(values: readonly T[]): Codec<T> {
  const set: ReadonlySet<string> = new Set(values);
  return {
    parse: (v) => (set.has(v) ? (v as T) : undefined),
    format: (v) => v,
  };
}

/** Throws for bounds a codec cannot hold: a value outside `[floor, MAX_SAFE_INTEGER]` or `lo` above `hi`. */
function bounded(name: string, lo: number, hi: number, floor: number): void {
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || lo < floor || lo > hi) {
    throw new RangeError(
      `codec.${name}: the bounds must be safe integers from ${String(floor)}, low to high`,
    );
  }
}

const utf8 = new TextEncoder();
// A lone surrogate has no UTF-8 form, so httpwire's binder never takes it.
const lone = /\p{Cs}/u;

/** Takes a well-formed string of `minBytes` to `maxBytes` UTF-8 bytes, inclusive, as httpwire's binder counts them, that `pattern` matches. */
function text(
  opts: { readonly minBytes?: number; readonly maxBytes?: number; readonly pattern?: RegExp } = {},
): Codec<string> {
  const { minBytes: min = 0, maxBytes: max = Number.MAX_SAFE_INTEGER } = opts;
  bounded("text", min, max, 0);
  // A g or y flag makes test() resume from lastIndex, so equal values would alternate.
  const pattern =
    opts.pattern === undefined
      ? null
      : new RegExp(opts.pattern.source, opts.pattern.flags.replaceAll(/[gy]/g, ""));
  return {
    parse: (v) => {
      const bytes = utf8.encode(v).length;
      return !lone.test(v) && bytes >= min && bytes <= max && (pattern === null || pattern.test(v))
        ? v
        : undefined;
    },
    format: (v) => v,
  };
}

const decimal = /^(?:0|-?[1-9][0-9]*)$/;

/** Takes a safe integer within `min` and `max`, inclusive, written as canonical decimal only. */
function int(opts: { readonly min?: number; readonly max?: number } = {}): Codec<number> {
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = opts;
  bounded("int", min, max, Number.MIN_SAFE_INTEGER);
  return {
    parse: (v) => {
      if (!decimal.test(v)) {
        return undefined;
      }
      const n = Number(v);
      return Number.isSafeInteger(n) && n >= min && n <= max ? n : undefined;
    },
    format: (v) => String(v),
  };
}

/** Takes exactly "true" or "false", as httpwire's binder reads a bool. */
function bool(): Codec<boolean> {
  return {
    parse: (v) => (v === "true" ? true : v === "false" ? false : undefined),
    format: (v) => (v ? "true" : "false"),
  };
}

/** A key that is set or absent: takes "1" only, so a query field of it reads true or null. */
function flag(): Codec<true> {
  return {
    parse: (v) => (v === "1" ? true : undefined),
    format: () => "1",
  };
}

/** A control character or backslash, which the URL parser strips, escapes or reads as "/" (WHATWG URL). */
const unsafe = /[\p{Cc}\\]/u;

/** A root-relative path, such as a sign-in's `next=`; a leading "//" would name a host. */
function localPath(): Codec<string> {
  return {
    parse: (v) => (v.startsWith("/") && !v.startsWith("//") && !unsafe.test(v) ? v : undefined),
    format: (v) => v,
  };
}

/** The codecs a route table declares its path parameters and query fields with. */
export const codec = { oneOf, text, int, bool, flag, localPath } as const;
