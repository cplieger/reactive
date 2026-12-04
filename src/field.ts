/** `o[k]`, read once, or `undefined` when `o` is `null` or `undefined` or the
 *  first object on `o`'s prototype chain that holds `k` is `Object.prototype`.
 *  An own field, or one a class or other prototype supplies, still answers; a
 *  polluted `Object.prototype` supplies nothing.
 *  @internal */
export function callerField<O extends object, K extends keyof O & string>(
  o: O | null | undefined,
  k: K,
): O[K] | undefined {
  if (o == null) {
    return undefined;
  }
  for (let p: object | null = o; p !== null; p = Object.getPrototypeOf(p) as object | null) {
    if (p === Object.prototype) {
      return undefined;
    }
    if (Object.hasOwn(p, k)) {
      return o[k];
    }
  }
  return undefined;
}
