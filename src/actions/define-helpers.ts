/** Errors are caught and logged; never disrupts the dispatch lifecycle. */
export function safeInvoke(actionName: string, hookName: string, fn: () => void): void {
  try {
    fn();
  } catch (e) {
    console.error(`[actions] ${hookName} callback for ${actionName} threw`, e);
  }
}

// Symbols with the same description are distinct values but String(sym) is
// identical, so each unique symbol needs its own stable numeric id.
let _symbolCounter = 0;
const _symbolMap = new Map<symbol, number>();
export function symbolId(sym: symbol): number {
  let id = _symbolMap.get(sym);
  if (id === undefined) {
    id = ++_symbolCounter;
    _symbolMap.set(sym, id);
  }
  return id;
}

export function _resetSymbols(): void {
  _symbolCounter = 0;
  _symbolMap.clear();
}

/** Falls back to String(args) on cycles or non-serializable values. */
export function safeStringify(args: unknown): string {
  if (args === undefined) {
    return "undefined";
  }
  if (args === null || typeof args === "number" || typeof args === "boolean") {
    return String(args);
  }
  if (typeof args === "string") {
    return JSON.stringify(args);
  }
  if (typeof args === "bigint") {
    return `${String(args)}n`;
  }
  if (typeof args === "symbol") {
    return `@@sym${String(symbolId(args))}`;
  }
  try {
    const out = JSON.stringify(args, (_key, value: unknown) =>
      value === undefined ? "__undef__" : value,
    );
    // A bare function makes JSON.stringify return `undefined` rather than throw,
    // so the catch never fires; coerce so distinct functions don't collide on
    // one dedupe key.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional fallback for non-serializable values
    return typeof out === "string" ? out : String(args);
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-base-to-string -- intentional fallback for cyclic objects
    return String(args);
  }
}

/** "chat.delete" -> "Delete failed". */
export function defaultErrorPrefix(name: string): string {
  const parts = name.split(".");
  const tail = parts[parts.length - 1] ?? name;
  const readable = tail.replace(/[_-]/g, " ");
  return readable.charAt(0).toUpperCase() + readable.slice(1) + " failed";
}

/** A new `FormData` with `f`'s entries in order, repeated names and files included. */
export function copyForm(f: FormData): FormData {
  const out = new FormData();
  for (const [name, value] of f) {
    out.append(name, value);
  }
  return out;
}

/** `b` as it is now, so a later change to the caller's object reaches no send. A `Blob` and a
 *  string cannot change; a view keeps exactly its bytes. */
export function copyBody(b: XMLHttpRequestBodyInit): XMLHttpRequestBodyInit {
  if (b instanceof ArrayBuffer) {
    return b.slice(0);
  }
  if (ArrayBuffer.isView(b)) {
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength).slice();
  }
  if (b instanceof URLSearchParams) {
    return new URLSearchParams(b);
  }
  if (b instanceof FormData) {
    return copyForm(b);
  }
  return b;
}
