# Upgrading

This page lists, newest first, what each change to `@cplieger/reactive` asks you to edit, one section per change. To see the steps between your pin and the new one, diff this page between the two tags, for example `git diff v3.0.0-dev.9..v3.0.0-dev.11 -- docs/migrating.md`.

Each of these sections is a breaking change since 2.4, newest first. An app that upgrades from 2.4 makes the edits of each:

- [A write sends itself again](#a-write-sends-itself-again)
- [An API has a version number in place of a fingerprint](#an-api-has-a-version-number-in-place-of-a-fingerprint)
- [A read the page starts on its own can say so](#a-read-the-page-starts-on-its-own-can-say-so)
- [A resent write stays may-have-run until an answer settles it](#a-resent-write-stays-may-have-run-until-an-answer-settles-it)
- [Route codecs read values as httpwire's server binds them](#route-codecs-read-values-as-httpwires-server-binds-them)
- [`withAsyncFeedback` moves to `/dom` under one rule for every control](#withasyncfeedback-moves-to-dom-under-one-rule-for-every-control)
- [`@cplieger/httpwire` is an optional peer](#cpliegerhttpwire-is-an-optional-peer)
- [`withAsyncFeedback` draws nothing of its own](#withasyncfeedback-draws-nothing-of-its-own)
- [`@cplieger/httpwire` is a peer dependency](#cpliegerhttpwire-is-a-peer-dependency)
- [`transportAction` lists name the codes that ran nothing](#transportaction-lists-name-the-codes-that-ran-nothing)
- [The library writes no words a person reads, and `transportAction` gains a typed result](#the-library-writes-no-words-a-person-reads-and-transportaction-gains-a-typed-result)
- [An enveloped refusal's notification](#an-enveloped-refusals-notification)
- [The transport owns the account change](#the-transport-owns-the-account-change)
- [A keyed write that may have run is replayed inside its window](#a-keyed-write-that-may-have-run-is-replayed-inside-its-window)
- [A failed write is resent or rolled back only when it ran nothing](#a-failed-write-is-resent-or-rolled-back-only-when-it-ran-nothing)

## A write sends itself again

`clientRequest` sends a write whose spec has `replay` again by itself when its answer does not come, under httpwire's rules. See [A write that is sent again](transport.md#a-write-that-is-sent-again).

1. **A call can take longer.** It is sent for up to half of the key's window, or 2 minutes under a tag, where it ended with the first lost answer before. Edit: pass `onAgain` and say "No connection, trying again", and pass a `signal` where the person can leave.
2. **Each failure has `mayHaveRun`.** Edit: where you worked that out from `sent`, `noEffect` and the failure's name, read it instead. A test that compares a whole failure gets the field.
3. **`key` is gone from the options, and `onAgain` is new.** The library makes a key for each call. Edit: remove `key`, and generate the client again with the wiregen whose release note names both. A client of an older wiregen still takes a `key`, which is ignored, and has no `onAgain`. An action whose `run()` calls `clientRequest` sets no `replayUntil`, since its Retry would be a new write under a new key.
4. **`keyedAction`, `KeyedAction`, `KeyedOutcome` and `KeyedSaved` are gone.** Edit: call `clientRequest` once for each press. After `mayHaveRun`, read what is there now in place of a second press under the same key. Nothing is kept over a reload of the page.
5. **A `DELETE` with `gone` declares an answer without a body,** such as 204. Without one the call is `invalid`. Edit: none with httpwire's own table, which asks for it.

## A call can be known again by its tag

`EndpointSpec.replay` is `{ windowMs }` or, on a call with `If-Match`, `{ tag: true }` for a `PUT` and `{ tag: true, gone }` for a `DELETE`. Edit: only where your own code reads `spec.replay` or passes it on. Its `windowMs` may be `undefined` now, so test for that first. The type is exported as `Replay`.

## An API has a version number in place of a fingerprint

httpwire names an API's version `3.4` where it sent 16 hex digits, and `clientRequest`, `createFetch` and `apiAction` follow its rule: a server serves a page when the first number is the same and the server's second number is not lower. Before, every change of the API made each open page old. Now only a change that an open page cannot live with does.

1. **`@cplieger/httpwire` 1.0.0-dev.106 or later.** Every app that uses `/fetch` or `/actions` needs it, also one without `wireVersion`. Edit: raise the peer, and update httpwire's Go module and wiregen in the same change.
2. **`wireVersion` and a spec's `wire` are a version such as `3.4`.** Before, they were 16 lowercase hex digits, which `createFetch` now refuses with a `TypeError` and `clientRequest` with `invalid`. Edit: generate the client again. Both come from its `WIRE_VERSION`. A test with a version of its own writes one such as `"3.4"`.
3. **You raise the number.** The fingerprint changed by itself with every change of the API. The number changes only when you raise `Table.Version`, as [httpwire's page](https://github.com/cplieger/go/blob/dev/httpwire/docs/api-version.md) says for each kind of change. Forget it, and an old page goes on writing to a server that no longer fits it, and nothing tells the person.
4. **A newer server's answer to a write is an ordinary one.** Before, any other version made it `unexpected`. Now a server at `3.5` answers a page built for `3.4` as its own server would. A server at `4.0`, or at `3.3`, is what another version was. Edit: none.
5. **`onWireChanged` is called for fewer versions.** It hears only a version that does not serve the page. Edit: none where it offers to load the page again.

**Once, at this update:** a page that was open before it knows neither the number nor the rule. It reads every answer as `unexpected`, and its `onWireChanged` stays silent, so your offer to load the page again does not come. The same happens to a new page when you take the server back to a version before this one. Release the server together with the page built for it, and write into the release note that people reload each open tab by hand. A save from such a tab was refused and did not run, although the tab says that it may have, so they copy text they have not saved before they reload.

## A read the page starts on its own can say so

A read can now carry `Wire-Passive: ?1`, the mark httpwire names `PASSIVE_HEADER`. A server that tracks a person's activity does not count a read with it, so an open tab does not keep its session from idling out. A request that sets `Wire-Version`, `Wire-Passive` or `Account-Expect`, or an action that sets its `Idempotency-Key` or `idempotency_key`, which the library sets itself, is now refused instead of sent. Each change below names what was before, what is now, and the edit, if any.

1. **`passive: true` on `clientRequest` and `createFetch`.** New. It marks a GET or HEAD on either. On a write, or as any value but `true`, the request is `invalid` and nothing is sent. Edit: pass `passive: true` on the reads your page starts on its own, such as a feed's re-read or catch-up. Leave a view's first read and a read the person asks for unmarked. `apiAction` has no such option, so send such a read through `createFetch` or `clientRequest`. A cross-origin instance needs the other origin to allow the header, see [One instance per backend](requests.md#one-instance-per-backend).
2. **A row header named `Wire-Passive` is refused.** Before, `clientRequest` sent such a header from a row's `headers`. Now the request is `invalid`, as for the other headers the library sets. Edit: remove it from the row, and pass `passive: true` on the call when it is a GET or HEAD the page starts on its own.
3. **`createFetch` refuses the library's three headers from a request.** Before, a request's `headers` or `prepareHeaders` could set `Wire-Version`, `Wire-Passive` or `Account-Expect`. The library replaced the value on a write under `wireVersion` and on a request with `expect`, and sent it as it was otherwise. Now the request is `invalid` and nothing is sent, as on `clientRequest`. Edit: remove the header and use the option that sets it. `wireVersion` on the instance sends the header on writes and checks the version of every answer. `expect` and `passive` go on the request.
4. **Actions refuse the headers and the field the library sets.** Before, `apiAction` sent an `Idempotency-Key` from a spec's `headers` or `prepareHeaders` on an unkeyed action, and replaced it on a keyed one. `transportAction` did the same with a command's own `idempotency_key`. Now such a header, or `Wire-Version`, `Wire-Passive` or `Account-Expect`, and such a field fail the dispatch with the code `invalid`, keyed or not. Nothing is sent, and a spec's header is refused before the hook runs. Edit: remove them. Use the action's `idempotencyKey`, `configureApi({ wireVersion })` and the request spec's `expect`, unquoted.
5. **`prepareHeaders`' result is copied.** Before, `createFetch` set its own headers in the `Headers` the hook returned, or in the one it received when it returned nothing. A hook that kept that object and handed it back carried them into later requests. Now the library copies that object as soon as the hook gives it, and sets its own headers in the copy. Edit: a `fetchFn` that finds a request by the identity of that object, such as a `WeakMap` key, or reads the library's headers from the object the hook kept, reads `init.headers` instead, which is now a copy.

## A resent write stays may-have-run until an answer settles it

After a copy of a keyed write that may have run, a refusal no longer settles the write, in `keyedAction` and `/actions` alike. Only a success settles it, and a 409 `action_unresolved` from an API with `wireVersion`. Each change below names what was before, what is now, and the edit, if any.

1. **A later copy's no-effect refusal stays may-have-run.** Before, a resend after a lost reply that the server refused with a `noEffect` code, such as `stale_version` or `store_unavailable`, settled `notRun`: `keyedAction` ended the intent, and `/actions` rolled back and cleared `mayHaveRun`. Now it stays `mayHaveRun`, because such an answer does not show that no copy under the key ran, and `store_unavailable` answers a read that failed. Edit: none, unless your words for such a refusal say that nothing ran. Word them from `mayHaveRun`.
2. **A later copy's other refusals stay may-have-run in `keyedAction`.** Before, a resend after a lost reply that the server refused with a code of the app's own settled `done`, whatever its status, a 5xx included. In v3.0.0-dev.13, so did a code the row lists in `preLookup` without `noEffect`. Now each stays `mayHaveRun` until the window ends, a final refusal that came after the server read the key included, because the client cannot tell it from a refusal sent before that read. Edit: keep the saved intent and show your words for a write that may have run beside the refusal, instead of dropping the key.
3. **A later `action_unresolved` from a plain API or a transport stays may-have-run.** Before, `/actions` settled a resend's 409 `action_unresolved` as not run from any API: it rolled back and resolved `waiting`. Now that holds on a first copy and, after a copy that may have run, only from an API with `wireVersion`. From a plain `apiAction` or a `transportAction`, such a resend keeps the dispatch may-have-run. Its error reaches `decodeError`, and it gets the retry button as any may-have-run failure does while the window lasts. Edit: none, unless such a server sends `action_unresolved` to a resend. Then read the act's status before the person resends.
4. **`preLookup` is deprecated on `/actions`.** Before, `apiAction`'s request and `transportAction`'s definition read `preLookup` beside `noEffect`. Now it changes no verdict, and a list that is not strings still fails. Its removal is decided at reactive's next breaking release. Edit: none yet. `EndpointSpec.preLookup` stays.
5. **The resend window also ends on the monotonic clock.** Before, `keyedAction` and a person's resend in `/actions` measured the window on `Date.now()` alone, so a clock set back reopened it. The automatic replay's half-window cutoff already used `performance.now()`. Now the window also ends on `performance.now()` and stays ended in the page. A restored intent whose saved time is ahead of the wall clock is past its window. An `/actions` failure that arrives after the window ended on `performance.now()` is final, with no retry button. A reload counts a restored intent's window on the wall clock again. A retry button's `until` stays a wall-clock time, so a click after the window ended on `performance.now()` sends nothing and fails with `replay_window_ended`. Edit: an app that saves intents marks an entry check-only once `canSend()` reads false, as the next step says.
6. **The reload example saves the whole request.** Before, the example "Keeping an intent across a reload" compared the operation and the draft's body alone, and kept the entry after a send that sent nothing. Edit: an app that copied it builds the spec once from a copy of the draft. It saves and compares the spec's operation, path, query, headers and body, the body as the JSON text it is sent as. It drops the entry whenever the outcome is not `mayHaveRun`. It marks the entry check-only wherever the page reads `canSend()` as false with no send in flight. An entry saved by the earlier example compares as another request: keep it, never send it, and ask the person to check what the earlier write did, as for an edited draft.

## Route codecs read values as httpwire's server binds them

`codec.text` bounds a value in UTF-8 bytes, as httpwire's binder does, and a route refuses to write a value with a lone surrogate. [Codecs](router.md#codecs) lists every codec, the new `codec.bool()` and `queryAll(codec, { ordered: true })` included.

1. `codec.text({ max })` is removed. Before, `max` counted UTF-16 code units, so `é` counted 1 and an emoji 2. Now `minBytes` and `maxBytes` count UTF-8 bytes, inclusive, so `é` counts 2 and an emoji 4. Edit: replace `max: n` with `maxBytes: n` where the server's limit is in bytes, and recheck `n` for text outside ASCII. TypeScript can miss `max` on an options object built elsewhere, so search those too.
2. A value with a lone surrogate is refused. Before, `codec.text`, `codec.oneOf` and `codec.localPath` took one, and `href` threw `URIError` for one in a path or wrote it in the query as U+FFFD. Now those codecs refuse it, `defineRoutes` throws `TypeError` for one in a path or query key, and `href` throws `TypeError` for one in any value it writes. Edit: an app that cuts user text into a route value cuts it at code points, for example with `Array.from(text).slice(0, n).join("")`.

## `withAsyncFeedback` moves to `/dom` under one rule for every control

`withAsyncFeedback` moves to `/dom` and follows one rule for every control: the button stays enabled and keeps focus, `busy` shows only past 150 milliseconds, a failure passes through to the caller, and the host draws each state from `data-async-status` or `draw`. [Button feedback with withAsyncFeedback](dom.md#button-feedback-with-withasyncfeedback) has the rule. Each change below names what was before, what is now, and the edit.

1. **`withAsyncFeedback` moves to `@cplieger/reactive/dom`.** Before, it and `AsyncFeedbackOptions` were exported from `@cplieger/reactive/actions`. Now they are exported from `@cplieger/reactive/dom` and the package root, beside the new `AsyncStatus` type and `ASYNC_TIMING`, and `/actions` no longer exports them. Edit: import them from `@cplieger/reactive/dom`. An app that imported `/actions` only for the cycle, and imports neither `/fetch` nor `/actions/testing`, can drop `@cplieger/httpwire` from its dependencies.
2. **`renderPending` is removed.** Before, its node replaced the button's content from the press until `fn` settled. Now the cycle changes no content: the state is `pending` from the press and `busy` once the work has run 150 milliseconds, held at least 400 milliseconds once shown. Edit: style `[data-async-status="busy"]` in CSS, or pass `draw` and put the node in when it receives `"busy"` and take it out on any other status.
3. **`renderSuccess` is removed.** Before, its node replaced the content after a success. Edit: style `[data-async-status="success"]`, or put the node in from `draw` on `"success"` and take it out on any other status.
4. **`renderError` is removed, and a failure rejects.** Before, a rejection from `fn` showed the error node, `data-async-status` was `error`, and the call resolved. Now the button goes back to rest at once, `error` is never written, and the call rejects with the same reason. Edit: catch the rejection at every call, since a `void withAsyncFeedback(...)` now leaves it unhandled, and show the error in text where the app shows its other errors. Delete any style or test for `[data-async-status="error"]`.
5. **`keepLabel` is removed.** Before, `keepLabel: true` put the pending node before the label. Edit: put the node beside the label from `draw`.
6. **`target` is removed.** Before, `target` ran the cycle on one child element. Edit: change that child from `draw`.
7. **`resetMs` is removed.** Before, the outcome node stayed `resetMs` milliseconds, 1200 by default, and a value of 0 or less kept it with `data-async-status` left on the button. Now `success` shows for `successHold` milliseconds, 1600 by default, and a value of 0 or less goes straight to rest. Edit: rename `resetMs` to `successHold`. A caller that kept the outcome up with 0 or less keeps its done look itself once the call resolves `true`.
8. **The button stays enabled and keeps focus.** Before, it was disabled while `fn` ran, and focus went back to it at the end only when nothing else had taken it. Now the cycle never sets `disabled` or `aria-disabled` and never moves focus, and a press while `pending` or `busy` still does nothing. Edit: a style or test that read `disabled` or `:disabled` reads `data-async-status` instead.
9. **`aria-busy` is set only while `busy`.** Before, `aria-busy="true"` was set from the press until `fn` settled. Now it is set from 150 milliseconds, while the state is `busy`. Edit: code that reads `aria-busy="true"` to tell a button mid-run reads `data-async-status`, which is set from the press.
10. **The call resolves a boolean.** Before, it resolved `undefined` once the outcome showed. Now it resolves `true` once the work succeeded, after any busy hold, and `false` when the press was ignored. Edit: none, unless the caller needs to know whether the work ran.

## `@cplieger/httpwire` is an optional peer

1. **`@cplieger/httpwire` is an optional peer.** Before, it was a required peer, so npm 7 and later installed it for every app, whatever subpaths it imported. Now only `@cplieger/reactive/fetch`, `/actions` and `/actions/testing` read it, and npm installs it only when the app lists it. Edit for an app that imports one of those subpaths and does not list httpwire: add `@cplieger/httpwire` to its `dependencies` at the version `npm ls @cplieger/httpwire` shows before the upgrade, 1.0.0-dev.20 or later. An app that imports only the root, `/signal`, `/dom` or `/router` stops installing httpwire and edits nothing.

## `withAsyncFeedback` draws nothing of its own

1. **`withAsyncFeedback` draws nothing of its own.** Before, it drew a default pending `<span class="spinner-sm btn-async-spinner">`, a check mark and a cross (`svg.btn-async-glyph`), and said the outcome through its own live region in the `announce` words. Now `renderPending`, `renderSuccess` and `renderError` are required, a call where one is missing rejects with a `TypeError` before the button changes, and `announce` is gone. The states, their timings, the focus rule, `aria-busy` and `data-async-status` are unchanged. Edit: pass `renderSuccess` and `renderError` beside `renderPending`, and drop `announce`. A caller that relied on the default spinner, glyphs or live region now draws them: its renderers return its own nodes, and it says the outcome through its own live region, for example from `renderSuccess` and `renderError`.

## `@cplieger/httpwire` is a peer dependency

1. **`@cplieger/httpwire` is a peer dependency**, `^1.0.0-dev.20`, so an app holds one copy of it. Before, reactive pinned its own copy, and an app that pinned another version installed two. An app that does not list httpwire gets it installed as a peer by npm 7 and later. An app that pins one below 1.0.0-dev.20 gets a peer conflict, which npm 7 and later reports as `ERESOLVE` and refuses to install. Edit for such an app: move its pin to 1.0.0-dev.20 or later.

## `transportAction` lists name the codes that ran nothing

1. **`transportAction` lists.** Before, a definition with `noEffect` or `preLookup` was read as an httpwire server's: an unlisted 4xx may have run, and only the retry button resent a failure. Now lists name the codes that ran nothing, and every other failure follows the plain rule. Edit: none unless a transport talks to an httpwire server. Move such a command to `apiAction` with `wireVersion`.
2. **`keepalive` on `createFetch`.** New. Nothing changes unless you set it.

## The library writes no words a person reads, and `transportAction` gains a typed result

The library writes no words a person reads: an error notice carries the failure and the definition's own words, and the app words the rest from its table. `transportAction` gains a typed result. Each change below names what was before, what is now, and the edit, if any.

1. **Error notices.** `configure({ error })` now receives one `ErrorNotice` (`action`, `error`, `words`, `retry`) instead of `(message, retry)`. Edit: `error: (msg, retry) => show(msg, retry)` becomes `error: (n) => show(n.words ?? wordsFor(n.action, n.error), n.retry)`, where `wordsFor` reads your words table by `n.error.code` and `n.error.mayHaveRun`.
2. **A string `error` is shown as given.** Before, it became `"<string>: <message>"`. Edit: none for a string that says enough. Word the code in a function where the person needs the reason.
3. **No default words.** A definition with no `error` gives a notice without `words`. Edit: your notifier words it (step 1).
4. **No may-have-run sentence in `message`.** Before, a write that may have run ended its message with `it may already be saved; check before sending it again`. Edit: delete any string matching on it, and word the doubt from `error.mayHaveRun`.
5. **`replay_window_ended`.** A keyed resend at or past its replay window fails with this code, `mayHaveRun` and `final`. Edit: add a row to your words table.
6. **An enveloped refusal's message is the envelope's `message`.** Before, it was "The server refused the request". Edit: never show `error.message`. Word `error.code` instead.
7. **A definition `timeout` ends with code `timeout` and status 0 on every definition.** Before, it was `cancelled` whenever the run worded its own abort (both builders, `classifyFetchError`, a run rejecting with an `AbortError`). Such a failure now passes `retryNetwork`, which refuses `cancelled` and accepts `timeout`, so with `retryable: retryNetwork` its notice now carries a Retry button where `shouldRetry` allows one: a failure that ran nothing, or a keyed write that may have run and is not `final`. Nothing retries automatically after a timeout, as before. Edit: a check for `cancelled` after a definition timeout reads `timeout`. An app that words its own timeout from `signal.reason` can drop that code.
8. **`transportAction<TArgs, TResult, TOp>`.** The type parameters gain `TResult` in second place. Edit: `transportAction<A, Op>` becomes `transportAction<A, void, Op>`. A result comes from `decode`, with the result type given beside the args (`transportAction<A, Result>`) or no type argument at all, since `transportAction<A>` with a value-returning `decode` is a compile error. A wrapper types its definition with the exported `TransportActionDefinition` and passes `{ ...def, command }`.
9. **`TransportSendResult.body`.** Edit: a send function that parses the answer returns its body as `body` for `decode`, `decodeError` and `action_unresolved`.
10. **`ErrorDecision`.** `ApiErrorDecision` is renamed. Edit: rename the import.
11. **`withAsyncFeedback` needs `announce`.** A call without it, or with a malformed one, now rejects with a `TypeError` before the button changes. A rejection from `fn` and a renderer that throws still resolve. Edit: pass `{ success, error }` in your words, or `false`.
12. **A throwing notifier.** It no longer rejects the dispatch. Edit: none.

## An enveloped refusal's notification

1. **An enveloped refusal's notification.** Before, an `apiAction` refusal whose body was an error envelope (a string `code` and `message`, with no `error` field) had the error message `HTTP <status>`, so the default notification read `Delete failed: HTTP 409`. Now its message is `The server refused the request`, and an envelope that also carries an `error` field gets the same sentence. The envelope's `message` is kept on the fetch layer's new `ApiErr.serverMessage` for developers and never shown. Edit: word each code the person can meet through an `error` function that reads `err.code`, or through `decodeError`. A write's code that ends its key, such as `account_mismatch`, never reaches `decodeError`, so word it in the `error` function.

## The transport owns the account change

The transport owns the account change, through the new `accountChanged()` and `onAccountChanged()` in `/fetch` ([An account change](transport.md#an-account-change)). One existing behaviour changes:

1. **`onAuthLost`.** Before, each `clientRequest` answer whose code `authLostCodes` lists called `onAuthLost`, so several requests refused together called it several times. Now, once the session was seen signed in since the last account change, in this tab or another, the first such refusal calls `accountChanged()` and then `onAuthLost`. That is one account change per loss. The answers to the requests in flight at the loss are `cancelled` with `sent: true` and call neither, except a write's refusal, which keeps only its status, code and flags. The hook is called again for each later refusal on the signed-out page, such as a listener's reload, and on a page that was never seen signed in each such refusal calls only `onAuthLost`, as before. Edit: none for a hook that sends the person to sign in. A hook that shows a notice shows it once, however often it is called.

## A keyed write that may have run is replayed inside its window

A keyed `apiAction` or `transportAction` write that may have run, and whose request declares `replay: { windowMs }`, is now resent automatically under its key, as a read is. That holds on a plain API, an httpwire API and a transport, with lists or without. Before, it was delivered at once with its retry button. Edit: none. A server that declares `replay` must answer every resend under the key from its record for the whole window, after a 5xx and across its own restart. A server that keeps only some answers must not declare `replay`.

- A replay is sent only while `retryable` allows it, the dispatch has attempts left under `retry`, and less than half the window has passed since the first send, on `performance.now()`.
- The dispatch stays pending and keeps its optimistic state, and nothing is shown or called until it settles. A replay that succeeds is a success.
- When the attempts run out or half the window passes, nothing more is sent. The error shows with its retry button while the window lasts, and is `final` after it.
- A refusal is never replayed, and a first send's refusal of such a write is no longer retried automatically. A refusal is any answer of 400 or more, except a 5xx that is not the API's own and the codes `internal_error`, `timeout`, `outcome_unknown` and `idempotency_in_flight`.
- An unkeyed write, a keyed write without `replay`, a `defineAction` `run()` and a sensitive action are still never resent automatically once it may have run.
- httpwire's 409 `action_unresolved`, listed in `noEffect` or not, now settles the outcome `{ status: "waiting", code, detail, retryAfterMs }`, as [A write waiting on an earlier one](lifecycle.md#a-write-waiting-on-an-earlier-one) says. It is rolled back with no notification, retry button, automatic retry or `onError`. Edit: show the waiting outcome as the act in progress.
- `keyedAction` answers an `http` or `refused` 409 `action_unresolved` `notRun`, so `canSend()` is false.
- `pollAction` stops on a `waiting` outcome.
- A failed answer whose error body cannot be read, or runs over `maxResponseBytes`, keeps its status with no code, or `unexpected` with `wireVersion` set. It was status 0 `network`, so a write refused that way is no longer retried as a lost reply.
- `ActionOutcome` gains the `waiting` arm, and `ActionWaiting` is exported. Edit: a `switch` over `outcome.status` that must be exhaustive handles `waiting`.

## A failed write is resent or rolled back only when it ran nothing

A failed write is now resent automatically or rolled back only when its failure proves it ran nothing. A retry button is offered for such a failure, and for a keyed write that may have run while the server still replays its key. Each change below names what was before, what is now, and the edit, if any.

1. **`apiAction` on a plain API.** Before, a write answered by a 5xx, a page with no code, a 413 `upload_over_cap` or a 2xx that `decode` refused was a plain error: rolled back, and retried or offered a retry button. Now it fails `mayHaveRun`: no automatic retry, no rollback, and a retry button only on a keyed dispatch inside its replay window. Another 4xx is a refusal that ran nothing, as before.
2. **`apiAction` on an httpwire API.** Before, a code in an error envelope was a plain error unless it was one of a few the library knew. Now it is read from the request's `noEffect` and `preLookup` lists: a code in `noEffect` ran nothing and is rolled back, with a retry button. A code in both did so on the first send only. Any other code but `wire_mismatch` fails `mayHaveRun`. Without lists that includes `rate_limited`, `maintenance`, `account_mismatch` and every app code. Edit: pass `noEffect: SPEC.noEffect, preLookup: SPEC.preLookup` from the row's generated spec, or from the app's `ERROR_CODES` record, in each write's `request`.
   - httpwire's 409 `action_unresolved` is the exception. Listed or not, it is rolled back with no retry button and settles a waiting outcome, as the next section says.
3. **`decodeError`.** Before, it ran before a failure was classified, and a replacement error that was not an `ActionError` lost every flag. Now it runs after: a replacement error keeps the classified `mayHaveRun`, `final` and `manualRetry`, and so does a hook that throws. Returning `success` still resolves the dispatch.
4. **`invalid` is final.** A key outside httpwire's form, a malformed `expect`, `replay` or list, a body with no JSON form, or a `ReadableStream` `rawBody` now fails with no retry and no retry button.
5. **`transportAction`.**
   - Before, `command(args)` was called on every attempt. Now it is called once per dispatch, and every retry and the retry button send a copy taken then.
   - Before, a `timeout` or `network` result was retried. Now a failure with status 0 fails `mayHaveRun` unless the send function returns `sent: false`, which it does when it knows the command was not sent. Edit: return `sent: false` from the send function for a failure before `fetch` was called.
   - A 4xx is a refusal and a 5xx `mayHaveRun`. A command to an httpwire server passes its row's `noEffect` and `preLookup` on the definition.
   - A keyed transport action whose server replays a key gives `replay: { windowMs }` to keep its retry button after a lost reply. Without it the failure is final.
   - A command that cannot be copied, holding a function for example, makes every failure of its dispatch final.
   - `transportAction` throws a `TypeError` at definition for a `replay.windowMs` that is not a positive integer or a list that is not an array of strings.
   - With lists, no failure is resent automatically. Only the retry button resends one, as on an httpwire `apiAction`.
   - Before, a retry and the retry button called the send function configured when they ran. Now they call the one configured when `dispatch()` was called, and each send gets its own copy of the command.
   - Before, a result that landed as the dispatch was aborted read as `cancelled`. Now its own status and code decide whether it may have run. A status-0 `invalid` result or a code that ends the key is final.
6. **A keyed `defineAction` `run()`** that throws `mayHaveRun` now gets a retry button only when the error carries `replayUntil`, the `Date.now()` before which the server replays the key. Edit: set it, for example with `new ActionError(message, { mayHaveRun: true, replayUntil })`.
7. **The retry button** carries `until`, when it stops sending. A notification adapter may read `retry.until` to retire the button.
8. **`rawBody`** is copied when the request is built, so a later change to the value passed changes no send.
9. **The retry button of an unkeyed dispatch** is sent through the API layer of the dispatch that failed, not the one in force when it is clicked, and makes its own send while a dispatch with the same `dedupe` key is in flight.
10. **A `run()` that resolves after its dispatch was cancelled.** Before, its result was discarded, `rollback` ran and the outcome was `cancelled`. Now it is a success: no rollback, the handle resolves to the result, the outcome is `success`, a dispatch that joined it through `dedupe` gets the success, and the success notification, the definition's `onSuccess` and the `onSettled` callbacks run. Only the `onSuccess` passed to the cancelled `dispatch()` call is skipped.
11. **A cancelled write that may have run** gives a dispatch that joined it through `dedupe` the outcome `{ status: "cancelled", mayHaveRun: true }`, as it gives its own.
12. **A keyed write that may have run and is delivered past its replay window** is `final`, as its error notification, `onError` and a dispatch that joined it through `dedupe` all see.
13. **An unkeyed `apiAction` dispatch** builds its request once, as a keyed one does: every retry and the retry button send the URL, headers and bytes of the first build. Before, a retry called `request(args)` and `prepareHeaders` again. A relative path is resolved against the page's base URL then, so `fetch` receives an absolute URL. A test that asserted a relative URL now sees it resolved. A `FormData` `rawBody` is encoded once, and every send carries the same multipart bytes.
14. **Hooks.** An asynchronous `decode` or `decodeError` is awaited inside the classification: a rejected `decode` on a write fails `mayHaveRun`. A thrown plain object or `Error` keeps its own `mayHaveRun`, `final` and `manualRetry`.
15. **Redirects.** A write's error answer that `fetch` reached by following a redirect fails `mayHaveRun`, whatever its status.
16. **httpwire error bodies.** With `wireVersion` set, an error answer counts only when it is a JSON httpwire error envelope. A code-only body, or an envelope under another media type, fails with the code `unexpected`. `onWireChanged` and `onAuthLost` run after the answer is read. Edit: none for an httpwire server. A test fixture that answers `{"code": ...}` alone needs the envelope's `message`, `remediation` and `request_id`.
17. **`upload_over_cap`** fails `mayHaveRun` even when a request lists it in `noEffect`.
18. **The retry button of a write that may have run** keeps the dispatch's optimistic value: `optimistic` is not called again, and `rollback` receives the first value. A click whose callbacks carry it past the replay window sends nothing.
19. **`dedupe: true`** keys on the API layer or transport adapter too, so a dispatch never joins one sent through another configuration, and it does not dedupe arguments holding something serialization drops or reads as `{}`: a function, a symbol value or key, or an object that is not plain, such as a `FormData` or a `File`.
20. **A key function that throws** fails the dispatch `final`, its handle resolves `null`, and a dispatch that joined it gets the same error. Before, the leader's handle rejected.
21. **`pollAction`** stops when a poll's failure may have run a write.
22. **A custom `run()`** must reject on a failed or abandoned write: one that returns early on abort, or returns a failed `apiPost()`'s `null`, reports the write as done.
23. **`keyedAction`** answers `store_unavailable` on a first copy `notRun`, as httpwire's catalog flags the code as answered before the key lookup.

## Subpath imports and the `@cplieger/reactive:` error prefix

The package root exports the same names, and they behave the same. Two things changed:

- The signal and DOM functions are also importable from `@cplieger/reactive/signal` and `@cplieger/reactive/dom`, and the package adds `/fetch`, `/actions` and `/actions/testing`.
- The errors the package throws begin with `@cplieger/reactive:` instead of `reactive:`.

## The app foundation moves out of `@cplieger/ui` 1.x

`@cplieger/reactive` 2.4 holds the app foundation that `@cplieger/ui` 1.x carried beside its widgets: signals, the DOM helpers, typed requests and server actions. This section is for code that imports them from `@cplieger/ui`.

| Earlier import | Import from |
| --- | --- |
| `@cplieger/ui` | `@cplieger/reactive` |
| `@cplieger/ui/signal` | `@cplieger/reactive/signal` |
| `@cplieger/ui/dom` | `@cplieger/reactive/dom` |
| `@cplieger/ui/fetch` | `@cplieger/reactive/fetch` |
| `@cplieger/ui/actions` | `@cplieger/reactive/actions` |
| `@cplieger/ui/actions/testing` | `@cplieger/reactive/actions/testing` |

The exported names are the same, and so is their behaviour, with two exceptions:

- The errors the package throws, and the message it logs when an `onError` callback throws, begin with `@cplieger/reactive:` instead of `@cplieger/ui:`.
- `withAsyncFeedback` always resolves and gives the button back when a renderer throws, and a button that `fn` removes from the page, or that leaves it during the hold, comes back enabled. It puts the button's own child nodes back rather than copies, so their listeners and bindings survive, and it leaves content the app wrote over the outcome alone. A call made while the previous outcome is still up starts from the button's own content. It draws nothing of its own, as [`withAsyncFeedback` draws nothing of its own](#withasyncfeedback-draws-nothing-of-its-own) says.

The widgets, icons and stylesheets stay in `@cplieger/ui`.

`@cplieger/ui` 1.x carries its own copy of the signal engine, and its widgets bind to that copy, not to this one. In an app that runs both:

- Move every `/signal`, `/dom` and `/actions` import to `@cplieger/reactive` in one change, so the app's own code shares one graph.
- A ui 1.x widget created under a `@cplieger/reactive` owner, such as a `createRoot` or a `bindList` row, does not end when that owner is disposed. Create it under ui 1.x's `createRoot`, or dispose it yourself.
- ui 1.x's `untracked` does not shield reads of `@cplieger/reactive` signals, and its `isSignal` returns false for them.
