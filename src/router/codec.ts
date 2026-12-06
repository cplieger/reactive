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

/** Takes a string of at most `max` UTF-16 code units that `pattern` matches. */
function text(opts: { readonly max?: number; readonly pattern?: RegExp } = {}): Codec<string> {
  const max = opts.max ?? Infinity;
  // A g or y flag makes test() resume from lastIndex, so equal values would alternate.
  const pattern =
    opts.pattern === undefined
      ? null
      : new RegExp(opts.pattern.source, opts.pattern.flags.replaceAll(/[gy]/g, ""));
  return {
    parse: (v) => (v.length <= max && (pattern === null || pattern.test(v)) ? v : undefined),
    format: (v) => v,
  };
}

const decimal = /^(?:0|-?[1-9][0-9]*)$/;

/** Takes a safe integer within `min` and `max`, inclusive, written as canonical decimal only. */
function int(opts: { readonly min?: number; readonly max?: number } = {}): Codec<number> {
  const min = opts.min ?? Number.MIN_SAFE_INTEGER;
  const max = opts.max ?? Number.MAX_SAFE_INTEGER;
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

/** A key that is set or absent: takes "1" only, so a query field of it reads true or null. */
function flag(): Codec<true> {
  return {
    parse: (v) => (v === "1" ? true : undefined),
    format: () => "1",
  };
}

/** A control character or backslash, which the URL parser strips or reads as "/". */
const unsafe = /[\p{Cc}\\]/u;

/**
 * A path on this page's origin, such as a sign-in's `next=`. The origin is read
 * from the parsed URL because the URL parser strips tab, LF and CR, which turns
 * "/\t/host" into "//host" (WHATWG URL, basic URL parser).
 */
function localPath(): Codec<string> {
  return {
    parse: (v) => {
      if (!v.startsWith("/") || unsafe.test(v)) {
        return undefined;
      }
      try {
        return new URL(v, location.origin).origin === location.origin ? v : undefined;
      } catch {
        return undefined;
      }
    },
    format: (v) => v,
  };
}

/** The codecs a route table declares its path parameters and query fields with. */
export const codec = { oneOf, text, int, flag, localPath } as const;
