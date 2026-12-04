/** Whether `o` or a prototype on its chain below `Object.prototype` defines
 *  `k`: a polluted `Object.prototype` defines nothing. */
function definesBelowObjectPrototype(o: object, k: string): boolean {
  for (let p: object | null = o; p !== null; p = Object.getPrototypeOf(p) as object | null) {
    if (p === Object.prototype) {
      return false;
    }
    if (Object.hasOwn(p, k)) {
      return true;
    }
  }
  return false;
}

/** `o[k]`, read once, or `undefined` when `o` is `null` or `undefined` or the
 *  first object on `o`'s prototype chain that holds `k` is `Object.prototype`.
 *  An own field, or one a class or other prototype supplies, still answers; a
 *  polluted `Object.prototype` supplies nothing.
 *  @internal */
export function callerField<O extends object, K extends keyof O & string>(
  o: O | null | undefined,
  k: K,
): O[K] | undefined {
  return o != null && definesBelowObjectPrototype(o, k) ? o[k] : undefined;
}

/** A public boundary's one read of a caller's settings: each of `keys` that
 *  {@link callerField} answers, read once in order through `o` (a class
 *  getter runs with `o` as `this`), into a prototype-free record that leaves
 *  out an `undefined` value. Keys outside `keys`, symbols included, are not
 *  read.
 *  @internal */
export function callerFields<O extends object, K extends keyof O & string>(
  o: O | null | undefined,
  keys: readonly K[],
): Partial<Pick<O, K>> {
  const out = Object.create(null) as Partial<Pick<O, K>>;
  if (o == null) {
    return out;
  }
  for (const k of keys) {
    if (definesBelowObjectPrototype(o, k)) {
      const v = o[k];
      if (v !== undefined) {
        out[k] = v;
      }
    }
  }
  return out;
}

/** `fn` called with `receiver` as `this`, so a caller's hook read off its
 *  object keeps the receiver a method call would give it; `undefined` stays
 *  `undefined`.
 *  @internal */
export function boundTo<A extends unknown[], R>(
  fn: ((...args: A) => R) | undefined,
  receiver: object,
): ((...args: A) => R) | undefined {
  return fn === undefined ? undefined : (...args: A): R => Reflect.apply(fn, receiver, args);
}
