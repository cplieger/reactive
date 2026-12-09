import { callHook } from "./request.js";

const CHANNEL = "@cplieger/reactive/fetch:account";
const GENERATION = /^[0-9a-f]{32}$/;

/** @internal The account generation a request began under. */
export interface Generation {
  /** Aborts at the next change. */
  readonly signal: AbortSignal;
  /** Whether an answer under this generation named a signed-in account. */
  signedIn: boolean;
}

interface Account {
  controller: AbortController;
  /** Every request captures the one current at its start. */
  current: Generation;
  generation: string | undefined;
  readonly listeners: Set<{ readonly listener: (generation: string) => void }>;
  readonly channel: BroadcastChannel | undefined;
}

let account: Account | undefined;

// Opened on first use, not at import: the package is free of side effects.
function state(): Account {
  if (account !== undefined) {
    return account;
  }
  const Channel = (globalThis as { readonly BroadcastChannel?: typeof BroadcastChannel })
    .BroadcastChannel;
  const channel = Channel === undefined ? undefined : new Channel(CHANNEL);
  const controller = new AbortController();
  const s: Account = {
    controller,
    current: { signal: controller.signal, signedIn: false },
    generation: undefined,
    listeners: new Set(),
    channel,
  };
  channel?.addEventListener("message", (e: MessageEvent<unknown>) => {
    if (typeof e.data === "string" && GENERATION.test(e.data)) {
      apply(s, e.data);
    }
  });
  // Node's BroadcastChannel keeps the process alive until closed or unref'd:
  // https://nodejs.org/api/worker_threads.html#broadcastchannelunref
  (channel as { readonly unref?: () => void } | undefined)?.unref?.();
  account = s;
  return s;
}

function apply(s: Account, generation: string): void {
  s.generation = generation;
  s.controller.abort();
  s.controller = new AbortController();
  s.current = { signal: s.controller.signal, signedIn: false };
  // A listener subscribed during delivery did not exist when the change was made.
  for (const entry of [...s.listeners]) {
    // A listener's own accountChanged() has already delivered a later generation.
    if (s.generation !== generation) {
      return;
    }
    if (s.listeners.has(entry)) {
      callHook("onAccountChanged listener", entry.listener, generation);
    }
  }
}

/**
 * Announce a sign-in, a sign-out or a lost session to every tab of the origin, this one first:
 * mint a new account generation, 32 random lowercase hex digits, and return it. In each tab, the
 * reads `clientRequest` has in flight are aborted, every answer begun before the change is
 * refused as `cancelled` except a write's `http` refusal with `noEffect`, and each
 * {@link onAccountChanged} listener is called with the generation. Without `BroadcastChannel`,
 * only this tab hears it.
 */
export function accountChanged(): string {
  const s = state();
  const generation = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  s.channel?.postMessage(generation);
  apply(s, generation);
  return generation;
}

/**
 * Call `listener` with each account generation this tab hears after it subscribes, at most once
 * each and never one that a later change has superseded: in the tab that called
 * {@link accountChanged} before it returns, in every other tab when the announcement arrives. A throw is logged with
 * `console.error`. Returns the function that removes this subscription. Throws a `TypeError`
 * when `listener` is not a function.
 */
export function onAccountChanged(listener: (generation: string) => void): () => void {
  if (typeof listener !== "function") {
    throw new TypeError("onAccountChanged: listener must be a function");
  }
  const { listeners } = state();
  const entry = { listener };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

/** @internal The current generation, whose signal the next account change aborts. */
export function currentGeneration(): Generation {
  return state().current;
}

/** @internal Test-only. */
export function _resetAccountForTest(): void {
  account?.channel?.close();
  account = undefined;
}
