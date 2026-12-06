/**
 * Test-only resets: return the notifier, api, transport, client, define, registry and cleanup
 * slots to their unconfigured state, so one test's `configure*()` calls and registered actions
 * do not leak into the next. Import it from test code only: clearing the slots at runtime drops
 * the adapters every dispatch depends on.
 *
 * @module
 */

import { _resetForTest as resetDefine } from "./define.js";
import { _resetForTest as resetRegistry } from "./registry.js";
import { cancelTracked, _resetForTest as resetCleanup } from "./cleanup.js";
import { _resetApiConfigForTest as resetApi } from "./api.js";
import { _resetTransportForTest as resetTransport } from "./transport.js";
import { _resetNotifierForTest as resetNotifier } from "./notifier.js";
import { _resetClientForTest as resetClient } from "../fetch/client.js";

/** Cancel every dispatch still in flight, then reset every framework state
 *  slot. Call from `beforeEach()`. */
export function resetActionFramework(): void {
  cancelTracked();
  resetDefine();
  resetRegistry();
  resetCleanup();
  resetApi();
  resetTransport();
  resetNotifier();
  resetClient();
}
