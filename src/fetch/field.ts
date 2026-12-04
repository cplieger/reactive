/** `o[k]`, read once, or `undefined` when the first object on `o`'s
 *  prototype chain that holds `k` is `Object.prototype`. An own field, or one a
 *  class or other prototype supplies, still answers; a polluted
 *  `Object.prototype` supplies nothing. */
export function callerField<O extends object, K extends keyof O & string>(
  o: O,
  k: K,
): O[K] | undefined {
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
