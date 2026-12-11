import type { ActionErrorLike } from "./types.js";

/** Retry button descriptor passed with an error notice. */
export interface NotifierRetry {
  readonly onClick: () => void;
  /** The `Date.now()` at which a click stops resending, so the button can be retired. */
  readonly until?: number;
}

/** One failed dispatch, for the app to word from its own table.
 *
 *  SECURITY: `words` and `error.message` can carry server-controlled text (a definition's words
 *  may quote the server's sentence). Render them as TEXT, never innerHTML. */
export interface ErrorNotice {
  /** The definition's `name`. */
  readonly action: string;
  /** The failure. Word it from `code`, `status` and `mayHaveRun`; `message` is developer text. */
  readonly error: ActionErrorLike;
  /** The definition's own words for this failure, from its `error` spec, as given. */
  readonly words?: string;
  readonly retry?: NotifierRetry;
}

/** Consumer-provided notification adapter, wired via `configure()`. Both methods
 *  optional; unset ones drop silently. */
export interface Notifier {
  success?(words: string): void;
  error?(notice: ErrorNotice): void;
}

let _notifier: Notifier = {};
let _configured = false;
let _warnedUnconfigured = false;

/** Configure the global notifier adapter. `configure({})` is the explicit
 *  headless opt-in — silent, no unconfigured-drop warning. */
export function configure(notifier: Notifier): void {
  _notifier = notifier;
  _configured = true;
}

/** Warn once on the first notification dropped because configure() was never called. */
function warnUnconfiguredDrop(kind: string): void {
  if (_configured || _warnedUnconfigured) {
    return;
  }
  _warnedUnconfigured = true;
  console.warn(
    `[actions] ${kind} notification dropped — configure() was never called. Wire a notifier at boot, or call configure({}) for intentional headless silence. This warning fires once.`,
  );
}

/** @internal Emit a success notification. */
export function notifySuccess(words: string): void {
  if (_notifier.success === undefined) {
    warnUnconfiguredDrop("success");
    return;
  }
  _notifier.success(words);
}

/** @internal Emit an error notice. */
export function notifyError(notice: ErrorNotice): void {
  if (_notifier.error === undefined) {
    warnUnconfiguredDrop("error");
    return;
  }
  _notifier.error(notice);
}

/** @internal Test-only: reset the notifier to the default no-op. */
export function _resetNotifierForTest(): void {
  _notifier = {};
  _configured = false;
  _warnedUnconfigured = false;
}
