/**
 * Internal test helper: the renderers `withAsyncFeedback` requires.
 */

/** A renderer whose node carries `cls`, so a test can tell which one is up. */
function mark(cls: string): () => Node {
  return () => {
    const node = document.createElement("i");
    node.className = cls;
    return node;
  };
}

/** Renderers drawing `<i class="pending">`, `<i class="done">` and `<i class="failed">`. */
export const FEEDBACK = {
  renderPending: mark("pending"),
  renderSuccess: mark("done"),
  renderError: mark("failed"),
} as const;
