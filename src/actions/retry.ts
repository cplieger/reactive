/** Abort-aware sleep. Rejects with AbortError if the signal fires
 *  before the timeout elapses. Resolves immediately for ms <= 0. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new DOMException("aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait for the browser to come back online, or for the signal to abort.
 *  Resolves immediately unless the platform positively reports being offline. */
export function waitForOnline(signal: AbortSignal): Promise<void> {
  // Node ships a `navigator` with no `onLine`; testing for `false` (not for the
  // object's presence) avoids reading that absence as "offline".
  const onLine = (globalThis as { readonly navigator?: Navigator }).navigator?.onLine;
  if (onLine !== false) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(new DOMException("aborted", "AbortError"));
  }
  return new Promise<void>((resolve, reject) => {
    const onOnline = (): void => {
      cleanup();
      resolve();
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException("aborted", "AbortError"));
    };
    function cleanup(): void {
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
      }
      signal.removeEventListener("abort", onAbort);
    }
    if (typeof window !== "undefined") {
      window.addEventListener("online", onOnline, { once: true });
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Attach attempt count to a thrown error (non-enumerable property). */
export function attachAttempts(e: unknown, attempts: number): void {
  if (typeof e === "object" && e !== null) {
    try {
      Object.defineProperty(e, "_attempts", { value: attempts, configurable: true });
    } catch {
      /* frozen/sealed object — skip */
    }
  }
}

/** Read the attempt count attached by runWithRetry, or undefined. */
export function readAttempts(e: unknown): number | undefined {
  try {
    if (typeof e === "object" && e !== null && "_attempts" in e) {
      const val = (e as { readonly _attempts: unknown })._attempts;
      return typeof val === "number" ? val : undefined;
    }
  } catch {
    /* Proxy or getter threw — skip */
  }
  return undefined;
}

/** The longest delay a timer keeps: past a signed 32-bit delay, `setTimeout` fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** `signal`, also aborted once `performance.now()` reaches `bound`. The timer is re-armed in
 *  integer steps no longer than {@link MAX_TIMER_MS}; `dispose` clears it and the listener. */
export function untilMono(
  signal: AbortSignal,
  bound: number,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const out = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = (): void => {
    dispose();
    out.abort(signal.reason);
  };
  const dispose = (): void => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  };
  const arm = (): void => {
    const left = bound - performance.now();
    if (left <= 0) {
      dispose();
      out.abort(new DOMException("replay bound reached", "TimeoutError"));
      return;
    }
    timer = setTimeout(arm, Math.min(Math.ceil(left), MAX_TIMER_MS));
  };
  if (signal.aborted) {
    out.abort(signal.reason);
  } else {
    signal.addEventListener("abort", onAbort, { once: true });
    arm();
  }
  return { signal: out.signal, dispose };
}
