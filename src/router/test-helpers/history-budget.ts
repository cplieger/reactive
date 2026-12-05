import { beforeEach } from "vitest";

// WebKit throws SecurityError past 100 pushState and replaceState calls in 10 s
// (History.cpp, perStateObjectTimeSpanLimit), Firefox past 200, and the count
// spans the test files that share one page, so the writes are logged in
// sessionStorage, which those files share.
const LIMIT = 100;
const SPAN_MS = 10_000;
const KEY = "router-test:state-writes";

// Captured before any test fakes the clock.
const now = Date.now.bind(Date);
const wait = setTimeout.bind(globalThis);

function recent(): number[] {
  const raw = sessionStorage.getItem(KEY);
  const at = now();
  return raw === null ? [] : (JSON.parse(raw) as number[]).filter((t) => at - t < SPAN_MS);
}

for (const name of ["pushState", "replaceState"] as const) {
  const write = History.prototype[name];
  History.prototype[name] = function (this: History, ...args: Parameters<History["pushState"]>) {
    sessionStorage.setItem(KEY, JSON.stringify([...recent(), now()]));
    write.apply(this, args);
  };
}

/** Waits until `needed` more state writes fit under the limit. */
export async function historyBudget(needed: number): Promise<void> {
  const writes = recent();
  const over = writes.length + needed - LIMIT;
  const expires = writes[over - 1];
  if (over <= 0 || expires === undefined) {
    return;
  }
  await new Promise((resolve) => wait(resolve, expires + SPAN_MS - now() + 50));
}

beforeEach(() => historyBudget(30), SPAN_MS + 5_000);
