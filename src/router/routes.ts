import type { Codec } from "./codec.js";

/** A codec of any value type, as a table holds it. */
interface AnyCodec {
  parse(v: string): unknown;
  format(v: never): string;
}

type CodecValue<C> = C extends Codec<infer T> ? T : never;

/** A query key's codec and, when it has one, the value an absent or refused key reads as. */
export interface QueryField<T, F extends boolean = boolean> {
  /** Reads and writes the key's value. */
  readonly codec: Codec<T>;
  /** The value an absent or refused key reads as, or null without one. */
  readonly fallback: F extends true ? T : null;
  /** Whether the key has a fallback, which href leaves out. */
  readonly hasFallback: F;
}

/** Declares a query key that reads null when absent or refused. */
export function query<T>(c: Codec<T>): QueryField<T, false>;
/** Declares a query key that reads `fallback` when absent or refused; `href` leaves it out. */
export function query<T>(c: Codec<T>, fallback: T): QueryField<T, true>;
export function query<T>(c: Codec<T>, ...rest: [] | [T]): QueryField<T> {
  return rest.length === 0
    ? { codec: c, fallback: null, hasFallback: false }
    : { codec: c, fallback: rest[0], hasFallback: true };
}

/** A repeatable query key's codec, which reads every value it takes. */
export interface QueryAllField<T> {
  /** Reads and writes each member. */
  readonly codec: Codec<T>;
  /** Marks the key as repeatable. */
  readonly all: true;
  /** Keeps every occurrence in the order sent, repeats included, rather than a set. */
  readonly ordered?: boolean;
}

/**
 * Declares a repeatable query key (`?status=a&status=b`): it reads every value
 * the codec takes, without repeats and ordered by the formatted values' UTF-8 bytes, an absent
 * key as [], and `href` writes one key=value per member. With `ordered`, it
 * reads every occurrence in the order sent, repeats included, and `href`
 * writes them in that order.
 */
export function queryAll<T>(
  c: Codec<T>,
  opts: { readonly ordered?: boolean } = {},
): QueryAllField<T> {
  return { codec: c, all: true, ordered: opts.ordered === true };
}

type Field = QueryField<unknown> | QueryAllField<unknown>;

/**
 * One route: `path` is literal segments and `:name` parameters, the last of
 * which may be optional (`:name?`) or take one or more segments joined by "/"
 * (`:name*`), each decoded by its `params` codec.
 * `document` marks a route the browser loads in full. `invalid: "drop"` reads
 * a refused optional parameter as null and names it in `dropped`; by default
 * the path is not-found.
 */
export interface RouteDef {
  /** The pattern, such as `/messages/:conversation?`. */
  readonly path: string;
  /** One codec per path parameter, by name. */
  readonly params?: Readonly<Record<string, AnyCodec>>;
  /** The query keys the route reads, by name. */
  readonly query?: Readonly<Record<string, Field>>;
  /** Marks a route the browser loads in full. */
  readonly document?: true;
  /** Reads a refused optional parameter as null instead of not-found. */
  readonly invalid?: "drop";
}

/** A route table: one RouteDef per route name. */
export type RouteDefs = Readonly<Record<string, RouteDef>>;

type Segments<P> = P extends `/${infer S}/${infer Rest}`
  ? S | Segments<`/${Rest}`>
  : P extends `/${infer S}`
    ? S
    : never;
type ParamKey<S> = S extends `:${infer N}?`
  ? N
  : S extends `:${infer N}*`
    ? N
    : S extends `:${infer N}`
      ? N
      : never;
type OptionalKey<S> = S extends `:${infer N}?` ? N : never;

type ParamsOf<D extends RouteDef> = {
  readonly [K in ParamKey<Segments<D["path"]>>]:
    | (D extends { readonly params: infer P }
        ? K extends keyof P
          ? CodecValue<P[K]>
          : never
        : never)
    | (K extends OptionalKey<Segments<D["path"]>> ? null : never);
};

type QueryOf<D extends RouteDef> = D extends { readonly query: infer Q }
  ? {
      readonly [K in keyof Q]: Q[K] extends QueryAllField<infer T>
        ? readonly T[]
        : Q[K] extends QueryField<infer T, infer F>
          ? F extends true
            ? T
            : T | null
          : never;
    }
  : Readonly<Record<string, never>>;

/** The address no route answers, as it was read. */
export interface NotFound {
  readonly name: "not-found";
  readonly path: string;
  /** The query with its "?", or "". */
  readonly search: string;
}

/** Every route value a table `D` answers, and not-found. */
export type RouteOf<D extends RouteDefs> =
  | {
      [K in keyof D & string]: {
        readonly name: K;
        readonly params: ParamsOf<D[K]>;
        readonly query: QueryOf<D[K]>;
      };
    }[keyof D & string]
  | NotFound;

/** A route read from an address, and what of it the table did not take: `key=value`, `key`, `param value`, or a whole malformed query. */
export interface Parsed<R> {
  readonly route: R;
  readonly dropped: readonly string[];
}

/** A route table built by defineRoutes, reading and writing addresses of the routes `R`. */
export interface Routes<R> {
  /** Reads an address; never throws, and a path no route answers, or one with a malformed escape, is not-found. */
  parse(pathname: string, search: string): Parsed<R>;
  /**
   * The canonical address, a root-relative path that never names another
   * origin: parse(href(r)).route deep-equals r for a canonical r, unless a path
   * parameter's value is the literal a more specific route has in its place.
   * Throws TypeError for a name the table does not hold, a parameter that
   * writes an empty, "." or ".." segment, or a written value or not-found path
   * or search with a lone surrogate, which no address carries.
   */
  href(route: R): string;
  /** Whether the table marks the route as a full document load. */
  isDocument(route: R): boolean;
}

type Segment =
  | { readonly kind: "literal"; readonly text: string }
  | {
      readonly kind: "param";
      readonly name: string;
      readonly optional: boolean;
      readonly rest: boolean;
      readonly codec: AnyCodec;
    };

interface Compiled {
  readonly name: string;
  readonly segments: readonly Segment[];
  readonly required: number;
  readonly rest: boolean;
  readonly query: readonly (readonly [string, Field])[];
  readonly drop: boolean;
  readonly document: boolean;
}

/** A route value as the runtime sees it: a table route, or not-found. */
interface Loose {
  readonly name: string;
}
interface Found extends Loose {
  readonly params: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, unknown>>;
}

function compile(name: string, def: RouteDef): Compiled {
  const fail = (why: string): never => {
    throw new TypeError(`route ${name}: ${why}`);
  };
  if (name === "not-found") {
    fail("not-found is the name of the address no route answers");
  }
  if (!def.path.startsWith("/")) {
    fail(`path ${def.path} does not start with /`);
  }
  if (!def.path.isWellFormed() || !Object.keys(def.query ?? {}).every((k) => k.isWellFormed())) {
    fail("its path or a query key has a lone surrogate");
  }
  const codecs = new Map(Object.entries(def.params ?? {}));
  const parts = def.path.split("/").filter((s) => s !== "");
  const seen = new Set<string>();
  const segments = parts.map((part, i): Segment => {
    if (!part.startsWith(":")) {
      return dot(part)
        ? fail(`path ${def.path} has a "." or ".." segment`)
        : { kind: "literal", text: part };
    }
    const optional = part.endsWith("?");
    const rest = part.endsWith("*");
    const key = part.slice(1, optional || rest ? -1 : undefined);
    const c = codecs.get(key);
    if (key === "" || seen.has(key) || c === undefined) {
      return fail(`parameter "${key}" is empty, repeated or has no codec`);
    }
    if ((optional || rest) && i !== parts.length - 1) {
      fail(`parameter ${key} with ? or * is not the last segment`);
    }
    seen.add(key);
    return { kind: "param", name: key, optional, rest, codec: c };
  });
  for (const key of codecs.keys()) {
    if (!seen.has(key)) {
      fail(`codec ${key} names no parameter of ${def.path}`);
    }
  }
  return {
    name,
    segments,
    required: segments.filter((s) => s.kind === "literal" || !s.optional).length,
    rest: segments.some((s) => s.kind === "param" && s.rest),
    query: Object.entries<Field>(def.query ?? {}),
    drop: def.invalid === "drop",
    document: def.document === true,
  };
}

/** A segment the URL parser folds out of a path, so a parameter never reads or writes one. */
const dot = (s: string): boolean => s === "." || s === "..";
/** A segment href refuses to write: the URL parser drops an empty one and folds a dot one. */
const unwritable = (s: string): boolean => s === "" || dot(s);

/** Calls a codec, reading a throw as a refused value. */
function safely<A, T>(f: (a: A) => T, a: A): T | undefined {
  try {
    return f(a);
  } catch {
    return undefined;
  }
}

/** Splits a pathname into decoded segments, or null when an escape is malformed. */
function segmentsOf(pathname: string): string[] | null {
  try {
    return pathname
      .split("/")
      .filter((s) => s !== "")
      .map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

const isAll = (f: Field): f is QueryAllField<unknown> => "all" in f;

/** Go's string order, by UTF-8 byte, which sort()'s UTF-16 order leaves above U+FFFF. */
const byBytes = (a: string, b: string): number => {
  const [x, y] = [Array.from(a), Array.from(b)];
  const i = x.findIndex((c, at) => c !== y[at]);
  return i < 0 ? x.length - y.length : (x[i]?.codePointAt(0) ?? 0) - (y[i]?.codePointAt(0) ?? -1);
};

/** A set's values in the one order href writes and parse reads. */
const canonical = (members: Map<string, unknown>): unknown[] =>
  [...members.keys()].sort(byBytes).map((s) => members.get(s));

/** Whether the server reads the query at all: no ";", every escape whole, all of it UTF-8. */
function legible(search: string): boolean {
  try {
    decodeURIComponent(search);
    return !search.includes(";") && search.isWellFormed();
  } catch {
    return false;
  }
}

/**
 * Reads the query keys a route knows; every other key, a repeated scalar key
 * (or repeated member of a set queryAll key) and a value its codec refuses
 * land in dropped, as "key=value" or "key", and so does a whole query the
 * server refuses, as received.
 */
function readQuery(
  search: string,
  fields: Compiled["query"],
  dropped: string[],
): Record<string, unknown> {
  const known = new Map(fields);
  const read = new Map<string, unknown>();
  const sets = new Map<string, Map<string, unknown>>();
  const lists = new Map<string, unknown[]>();
  const whole = legible(search);
  if (!whole) {
    dropped.push(search.replace(/^\?/, ""));
  }
  for (const [key, value] of new URLSearchParams(whole ? search : "")) {
    const field = known.get(key);
    if (field === undefined) {
      dropped.push(value === "" ? key : `${key}=${value}`);
      continue;
    }
    if (isAll(field)) {
      const v = safely((x) => field.codec.parse(x), value);
      if (field.ordered === true) {
        const list = lists.get(key);
        if (v === undefined) {
          dropped.push(`${key}=${value}`);
        } else if (list === undefined) {
          lists.set(key, [v]);
        } else {
          list.push(v);
        }
        continue;
      }
      const s = v === undefined ? undefined : safely((x) => field.codec.format(x), v);
      const members = sets.get(key) ?? new Map<string, unknown>();
      if (s === undefined || members.has(s)) {
        dropped.push(`${key}=${value}`);
        continue;
      }
      sets.set(key, members.set(s, v));
      continue;
    }
    const v = read.has(key) ? undefined : safely((x) => field.codec.parse(x), value);
    if (v === undefined) {
      dropped.push(`${key}=${value}`);
      continue;
    }
    read.set(key, v);
  }
  // fromEntries defines own properties, so a key such as __proto__ stays a value.
  return Object.fromEntries(
    fields.map(([key, field]) => [
      key,
      isAll(field)
        ? field.ordered === true
          ? (lists.get(key) ?? [])
          : canonical(sets.get(key) ?? new Map<string, unknown>())
        : read.has(key)
          ? read.get(key)
          : field.fallback,
    ]),
  );
}

interface Match {
  readonly params: Record<string, unknown>;
  readonly dropped: readonly string[];
}

function match(r: Compiled, segments: readonly string[]): Match | null {
  if (segments.length < r.required || (!r.rest && segments.length > r.segments.length)) {
    return null;
  }
  const params: [string, unknown][] = [];
  const dropped: string[] = [];
  for (const [i, s] of r.segments.entries()) {
    if (s.kind === "literal") {
      if (segments[i] !== s.text) {
        return null;
      }
      continue;
    }
    const taken = s.rest ? segments.slice(i) : segments.slice(i, i + 1);
    if (taken.length === 0) {
      params.push([s.name, null]);
      continue;
    }
    const value = taken.join("/");
    // href splits a trailing value at "/", so an escaped slash must not leave a piece it refuses.
    const pieces = s.rest ? value.split("/") : taken;
    const v = pieces.some(unwritable) ? undefined : safely((x) => s.codec.parse(x), value);
    if (v !== undefined) {
      params.push([s.name, v]);
    } else if (s.optional && r.drop) {
      params.push([s.name, null]);
      dropped.push(`${s.name} ${value}`);
    } else {
      return null;
    }
  }
  return { params: Object.fromEntries(params), dropped };
}

/** The route's first n segments, a literal as "l<text>", a parameter as "p" and a trailing one as "s". */
const shape = (r: Compiled, n: number): string =>
  r.segments
    .slice(0, n)
    .map((s) => (s.kind === "literal" ? `l${s.text}` : s.rest ? "s" : "p"))
    .join("/");

/**
 * How specific a match is, lower first: one that drops a parameter ranks last;
 * then, at the first segment where two differ, a literal outranks a parameter,
 * which outranks a trailing one.
 */
const rankOf = (r: Compiled, m: Match, n: number): string =>
  (m.dropped.length === 0 ? "0" : "1") +
  r.segments
    .slice(0, n)
    .map((s) => (s.kind === "literal" ? "0" : s.rest ? "2" : "1"))
    .join("");

/** A not-found pathname as root-relative path data: the leading "//" or "/\\" an authority needs is folded to "/". */
const pathData = (path: string): string =>
  `/${path.replaceAll(/[\t\n\r]/g, "").replace(/^[/\\]+/, "")}`;

/** A search as an address carries it: "" or "?" and the query, never a fragment. */
const searchOf = (search: string): string => {
  const q = search.replace(/#.*/s, "").replace(/^\?/, "");
  return q === "" ? "" : `?${q}`;
};

/**
 * Builds a route table; throws TypeError for a pattern it cannot read, a path
 * or query key with a lone surrogate, a parameter without exactly one codec,
 * or two routes with literals in the same places and parameters elsewhere,
 * since neither would outrank the other.
 */
export function defineRoutes<const D extends RouteDefs>(defs: D): Routes<RouteOf<D>> {
  const table = Object.entries(defs).map(([name, def]) => compile(name, def));
  const byName = new Map(table.map((r) => [r.name, r]));
  const shapes = new Map<string, string>();
  for (const r of table) {
    for (let n = r.required; n <= r.segments.length; n++) {
      const other = shapes.get(shape(r, n));
      if (other !== undefined) {
        throw new TypeError(`routes ${other} and ${r.name} answer the same paths`);
      }
      shapes.set(shape(r, n), r.name);
    }
  }

  const parse = (pathname: string, search: string): Parsed<Found | NotFound> => {
    const notFound: Parsed<NotFound> = {
      route: { name: "not-found", path: pathname, search: searchOf(search) },
      dropped: [],
    };
    const segments = segmentsOf(pathname);
    if (segments === null) {
      return notFound;
    }
    let hit: { r: Compiled; m: Match; rank: string } | undefined;
    for (const r of table) {
      const m = match(r, segments);
      const rank = m === null ? "" : rankOf(r, m, segments.length);
      if (m !== null && (hit === undefined || rank < hit.rank)) {
        hit = { r, m, rank };
      }
    }
    if (hit === undefined) {
      return notFound;
    }
    const dropped: string[] = [];
    const q = readQuery(search, hit.r.query, dropped);
    dropped.push(...hit.m.dropped);
    return { route: { name: hit.r.name, params: hit.m.params, query: q }, dropped };
  };

  const href = (loose: Loose): string => {
    if (loose.name === "not-found") {
      const n = loose as NotFound;
      if (!n.path.isWellFormed() || !n.search.isWellFormed()) {
        throw new TypeError("the not-found path or search has a lone surrogate");
      }
      return pathData(n.path) + searchOf(n.search);
    }
    const r = byName.get(loose.name);
    if (r === undefined) {
      throw new TypeError(`no route is named ${loose.name}`);
    }
    const route = loose as Found;
    const parts: string[] = [];
    for (const s of r.segments) {
      if (s.kind === "literal") {
        parts.push(encodeURIComponent(s.text));
        continue;
      }
      const v = route.params[s.name];
      if (v === null || v === undefined) {
        break;
      }
      const written = s.codec.format(v as never);
      const pieces = s.rest ? written.split("/") : [written];
      if (!written.isWellFormed()) {
        throw new TypeError(`route ${r.name}: parameter ${s.name} has a lone surrogate`);
      }
      if (pieces.some(unwritable)) {
        throw new TypeError(
          `route ${r.name}: parameter ${s.name} writes an empty, "." or ".." segment`,
        );
      }
      parts.push(...pieces.map(encodeURIComponent));
    }
    const q = new URLSearchParams();
    // URLSearchParams writes a lone surrogate as U+FFFD, which reads back as another value.
    const append = (key: string, s: string): void => {
      if (!s.isWellFormed()) {
        throw new TypeError(`route ${r.name}: a value of query key ${key} has a lone surrogate`);
      }
      q.append(key, s);
    };
    for (const [key, field] of r.query) {
      const v = route.query[key];
      if (v === null || v === undefined) {
        continue;
      }
      if (isAll(field)) {
        const written = (v as readonly unknown[]).map((m) => field.codec.format(m));
        for (const s of field.ordered === true ? written : [...new Set(written)].sort(byBytes)) {
          append(key, s);
        }
        continue;
      }
      const s = field.codec.format(v);
      if (!field.hasFallback || s !== field.codec.format(field.fallback)) {
        append(key, s);
      }
    }
    const path = `/${parts.join("/")}`;
    const qs = q.toString();
    return qs === "" ? path : `${path}?${qs}`;
  };

  const isDocument = (route: Loose): boolean => byName.get(route.name)?.document === true;

  return { parse, href, isDocument } as unknown as Routes<RouteOf<D>>;
}
