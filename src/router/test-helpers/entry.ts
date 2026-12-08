let marks = 0;

/**
 * Marks the current history entry and returns whether the page is still on it.
 * Chromium and Firefox keep at most 50 session history entries, and the test
 * files sharing a tab fill them, so history.length cannot count a push.
 */
export function markEntry(): () => boolean {
  marks += 1;
  const mark = marks;
  const own: unknown = history.state;
  history.replaceState({ ...(typeof own === "object" ? own : {}), entryMark: mark }, "");
  return () => (history.state as { entryMark?: unknown } | null)?.entryMark === mark;
}
