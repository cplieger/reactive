/**
 * Internal test helper for the browser's own focus moves.
 */

// Captured at import, before a test fakes the timers, so the fallback below runs on real time.
const realSetTimeout = globalThis.setTimeout;

/** Resolves when the browser fires `blur` on `el`. Chromium 153 queues the
 *  blur that a `disabled` write causes, later than a `MessageChannel` task
 *  (https://issues.chromium.org/issues/519062393), so the event is the only
 *  reliable signal. Attach BEFORE the disabling write: Chromium 152 and
 *  earlier fire the blur from inside it. WebKit runs the focus fixup rule only
 *  when it updates the rendering of the test frame, which it can skip for
 *  seconds (https://html.spec.whatwg.org/multipage/interaction.html#focus-fixup-rule),
 *  so after 250ms the helper applies the rule itself, to a disabled `el` only,
 *  as the rule does. */
export function blurredOff(el: HTMLElement): Promise<void> {
  return new Promise<void>((resolve) => {
    el.addEventListener(
      "blur",
      () => {
        resolve();
      },
      { once: true },
    );
    realSetTimeout(() => {
      if (document.activeElement === el && el.matches(":disabled")) {
        el.blur();
      }
    }, 250);
  });
}
