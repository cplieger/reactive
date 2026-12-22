# Dispatch lifecycle

This page describes what happens between `dispatch()` and its result, for developers who tune notifications, retry, concurrency or cancellation on an action.

## Order of a dispatch

A dispatch that runs gets its own id, cancellation signal and entry in the action log. A call that joins a dispatch in flight through `dedupe` reuses that dispatch's promise and gets none of the three. A dispatch runs in this order:

1. With `dedupe` set, a dispatch whose key matches one already in flight joins that dispatch and stops here.
2. With `scope` set, the dispatch waits for earlier dispatches with the same scope key.
3. `optimistic` runs synchronously.
4. `run()` runs, and runs again for each retry the settings allow.
5. On success, the success notification and the success callbacks fire, also for a `run()` that resolves after its dispatch was cancelled, except then the `onSuccess` passed to that `dispatch()` call. On an error, `rollback` runs, then the error notification and the error callbacks fire. On a cancellation, only `rollback` runs. A write that may have run keeps its optimistic state, as [Writes that may have run](#writes-that-may-have-run) says.
6. `onSettled` fires in every case.

`dispatch()` resolves to the result, or to `null` after a failure or a cancellation. It rejects in two cases, both caused by code you pass in. An `idempotencyKey` function that throws rejects the dispatch, and so does a thrown value whose `message` cannot be read. In both cases `handle.outcome` of that dispatch never settles. A dispatch that joined it through `dedupe` resolves to `null`, runs its `onSettled`, and its outcome is an error carrying the thrown value. A `scope` or `dedupe` function that throws makes `dispatch()` itself throw.

A throw from `onSuccess`, `onError`, `onSettled`, `rollback`, a `success` or `error` words function or the notifier's `error` is logged to the console and leaves the outcome unchanged. A throw from `optimistic` fails the dispatch before `run()` starts, with the code `optimistic_failed` unless the thrown error carries its own code.

## Notifications

`configure({ success, error })` connects your display. Both methods are optional. The library composes no text for either: every word a person reads comes from your app.

- Before `configure` is called, notifications are dropped, and the first drop logs one console warning.
- `configure({})` turns notifications off on purpose, for tests or a headless page, and never warns.
- `success` on a definition sets the success words, a string as given or a function's return, and the notifier's `success(words)` receives them. With no `success`, nothing is shown.
- The notifier's `error(notice)` receives one `ErrorNotice` per failed dispatch: `action`, the definition's `name`; `error`, the failure; `words`, the definition's own words for it, when it has some; and `retry`, when the failure may be resent. Word a notice without `words` from your own table, by `error.code`, `error.status` and `error.mayHaveRun`. `error.message` is developer text: the server's or the thrower's words as given, or the library's own diagnostic. A failure the library detects itself always carries a `code`. A failed transport send result with no `code` keeps only its `status`, under the diagnostic `send failed with status N`.
- `error` on a definition sets the notice's `words`. A string is passed as given. A function is called as a method of the definition with the arguments and the error, and its return is passed when it is a string. A function that throws is logged, and it gives a notice without `words`, as a return that is not a string does. `false` sends no notice. With no `error`, the notice carries no `words`.
- When the error passes the action's `retryable` classifier and may be resent, the notice also carries `retry`. `retry.onClick()` runs the failed dispatch's attempt again with the same arguments, through the API layer that dispatch used, and joins no other dispatch; a keyed one resends the request it prepared, under its key. `retry.until`, when set, is the `Date.now()` at which a click stops sending, so the display can retire the button. [Writes that may have run](#writes-that-may-have-run) and [Sensitive actions](#sensitive-actions) list the errors that get none.
- The notifier's `error` is called once per notice. A throw from it is logged with `console.error`, and the dispatch's handle, outcome and callbacks are what they would be without the throw.
- `dispatch(args, { silent: true })` skips the success notification for one call. Errors still show.

A notice's `words` and its error's `message` can carry text from the server's response, so render them as text, never as HTML.

## Optimistic updates and rollback

`optimistic(args)` runs before `run()` and returns any value. `rollback(args, value, error)` receives that value back.

`rollback` runs on an error and on a cancellation. It never runs on success, a `run()` that resolves after a cancellation included, nor for [a write that may have run](#writes-that-may-have-run). On the cancellation path, `error` is `{ message: "cancelled", code: "cancelled" }`.

## Retry

Retry needs two settings. `retryable(error)` decides whether a failure may be retried, and `retry` says how often and how long to wait. With `retry` and no `retryable`, the action never retries.

- `retry.count` is the number of extra attempts, so `count: 2` means up to three runs.
- A number `retry.delay` is the first wait in milliseconds. Each later wait is multiplied by `retry.factor`, 2 by default, up to 5 seconds.
- A function `retry.delay(attempt, error)` returns each wait itself.
- `RETRY_STANDARD` is `{ count: 2, delay: 300 }`.
- `retryNetwork` retries network failures, timeouts of the HTTP request, and the statuses 408, 429, 502, 503 and 504. A write answered 502, 503 or 504 with no code, or a code its request does not list in `noEffect`, or with no answer after it was sent, [may have run](#writes-that-may-have-run). Such a write is retried only as a keyed replay. A keyed write whose request declares `replay` is not retried after a [refusal](#writes-that-may-have-run), its first send's 408 or 429 included. It never retries a cancellation, a failure with status 0 and any other code (a refused redirect, for example), or a real HTTP answer outside those statuses, whatever code its body carries. Only a redirect the library observes is refused: a cross-origin redirect that CORS hides fails as a network failure, which is retried on a read and, on a write, [may have run](#writes-that-may-have-run).
- With no `retry`, an action makes one automatic attempt per dispatch. With no `retryable`, its error notification also has no retry button. A server effect that must happen at most once needs server-side deduplication or equivalent semantics: no `retryable` predicate can tell a write the server never received from one a gateway answered for after its upstream committed it.
- No automatic retry resends a write that may have run, whatever `retryable` says, unless an `apiAction` or `transportAction` sends it under a key whose request declares `replay`. Without `replay`, no automatic retry resends any failed write to an httpwire API (`wireVersion` set). Only the person resends such a write, from the error notification's retry button. [Writes that may have run](#writes-that-may-have-run) says how a keyed write with `replay` is replayed.
- With `networkMode: "online"`, the default, a retry waits until the browser reports it is back online. `networkMode: "always"` retries without waiting.

## Concurrency

Three settings answer three different questions.

- `scope` serializes. Dispatches with the same scope key run one after the other, in dispatch order. A string gives every dispatch the same key, and a function derives the key from the arguments.
- `dedupe` collapses. A dispatch whose key matches one in flight resolves with that dispatch's result and sends no request of its own. `dedupe: true` keys on the serialized arguments and the API layer or transport adapter the dispatch sends through, and does not dedupe arguments holding something serialization drops or reads as `{}`: a function, a symbol value or key, or an object that is not plain, such as a `FormData`, a `File` or a `Map`. A function returns the key. A joined dispatch runs its own callbacks, and its outcome carries no `attempts`.
- `handle.abort()` or the dispatch's `signal` cancels one dispatch, and `action.cancel()` cancels every dispatch of that action in flight. On a dispatch that joined through `dedupe`, either one ends that call alone as cancelled, and the dispatch it joined keeps running. Once a dispatch that runs is cancelled, a later dispatch with its `dedupe` key runs fresh instead of joining it, even before the cancelled run settles.

## Cancellation and timeouts

Cancellation is cooperative. `abort()`, `cancel()` and `timeout` abort the `AbortSignal` passed to `run(args, signal)`, and nothing more. A `run()` that ignores the signal runs to completion, and a result it returns counts as a success: what it did is done, so `rollback` does not run, the handle resolves to the result and a dispatch that joined it through `dedupe` gets the success too. After `abort()` or `cancel()`, only the `onSuccess` passed to that `dispatch()` call is skipped, as the view that made it may be gone.

```typescript
const handle = action.dispatch(args);
handle.abort(); // cancels this dispatch only
const result = await handle; // null
```

`dispatch(args, { signal })` ties a dispatch to an `AbortSignal` you own, such as the signal of the view that started it. Aborting the signal does what `handle.abort()` does:

- A dispatch still waiting for an earlier one with the same `scope` key ends as cancelled at once. Its `run()` and `optimistic` never run, and the dispatches behind it keep their order.
- A dispatch whose `run()` is in flight aborts the signal passed to `run()`, with your signal's reason, and ends as cancelled. `rollback` runs, unless `run()` resolves anyway, which is a success.
- A signal that is already aborted cancels the dispatch before anything runs.

`onSettled` fires once in each case. The dispatch stops listening to your signal when it settles.

`timeout` on a definition is a limit in milliseconds for every run and retry wait of a dispatch. It starts after any wait for an earlier dispatch with the same `scope` key. When the signal stops `run()`, or the time runs out during a retry wait, the dispatch is not retried and ends as an error with the code `timeout` and status 0. A `run()` that throws a `cancelled`-coded error on the abort, as the builders and `classifyFetchError` do, ends with `timeout` and status 0 too, keeping its message and `mayHaveRun`, so a `run()` never reads the signal's reason. An error with any other code keeps its code and status. `abort()`, `cancel()` and the dispatch's `signal` still end it as cancelled. The one exception is a replay's wait: a write that may have run ends with its last attempt's error, often `network`, and keeps its uncertainty and its retry button.

```typescript
const slow = defineAction({
  name: "slow.op",
  timeout: 5000,
  run: async (args, signal) => fetch(url, { signal }),
});
```

Every action is registered for page unload, so a `beforeunload` event cancels all dispatches in flight.

An [account change](transport.md#an-account-change) does not cancel a dispatch. A `run()` that calls `clientRequest` gets `cancelled` with `sent: true` for a request begun before the change, except a write's refusal, which keeps only its status, code and flags, and returns or throws as it does for any other failure. To end the dispatches of the earlier account as `abort()` does, give them a signal the change aborts:

```typescript
let account = new AbortController();
onAccountChanged(() => {
  account.abort();
  account = new AbortController();
});
const handle = save.dispatch(args, { signal: account.signal });
```

## Callbacks

`onSuccess`, `onError` and `onSettled` on the definition fire on every dispatch, in the shape of [TanStack Query's mutation callbacks](https://tanstack.com/query/latest/docs/framework/react/guides/mutations):

```typescript
const save = defineAction({
  name: "doc.save",
  run: async (id: string) => api.save(id),
  onSuccess: (result, id) => invalidateCache(id),
  onError: (err, id) => trackError("save", id, err),
  onSettled: (id) => console.log("save settled for", id),
});
```

`dispatch(args, { onSuccess, onError, onSettled })` adds callbacks for one call. They fire after the notification, and `onSettled` fires for a cancellation too.

## The typed outcome

The handle resolves to `TResult | null`, so a result that is legitimately `null` looks the same as a failure. `handle.outcome` never rejects, and for a dispatch that ends it tells the endings apart:

```typescript
const outcome = await action.dispatch(args).outcome;
switch (outcome.status) {
  case "success":
    use(outcome.value); // TResult, including a legitimate null
    break;
  case "error":
    show(wordsFor(outcome.error)); // from your table, by code, status and mayHaveRun
    break;
  case "cancelled":
    break; // abort() or action.cancel()
  case "waiting":
    showInProgress(outcome.detail.since, outcome.retryAfterMs);
    break; // an earlier press of the act is unresolved
}
```

`outcome.attempts` is the number of runs, retries included, when the dispatch ran itself. The callbacks and the plain result stay the main way to read a dispatch. Use `.outcome` where a call site needs the ending inline.

## Writes that may have run

`apiAction` and `transportAction` decide whether a failed write may have run before any hook sees the failure. A failure proves that its own copy ran nothing in these cases, which settles that the write ran nothing when no earlier copy may have run:

- Nothing was sent: the code `invalid`, or a network failure, timeout or cancellation before `fetch` was called. A transport's send function says so with `sent: false`.
- The code is in the request's `noEffect` list, or is httpwire's 409 `wire_mismatch`. A 409 `action_unresolved` proves more, as [A write waiting on an earlier one](#a-write-waiting-on-an-earlier-one) says: no copy under the key ran.
- On a plain API (no `wireVersion`), or any `transportAction`: a 4xx answer other than 413 `upload_over_cap`, which can follow a partly written upload, and other than the codes below that describe the key's earlier copy.

Every other failure may have run. That is no answer after sending, a refused redirect, a 2xx that `decode` refuses, an answer that is not the API's, any other 5xx (a gateway's HTML page included) and `upload_over_cap`. It is the codes `outcome_unknown`, `internal_error` and `timeout`, and `idempotency_in_flight`, `idempotency_key_reused` and `idempotency_credential_changed`, which describe the key's earlier copy. On an httpwire API it is every code outside the request's `noEffect`.

Once a copy may have run, every later failure of that dispatch may have run too, until a success settles it, or a 409 `action_unresolved` from an API with `wireVersion`. No other answer shows that no copy under the key ran.

A code in `noEffect` or a 4xx can come before the server reads the key, and `store_unavailable` answers a read that failed. `idempotency_key_reused` and `idempotency_credential_changed` come after the read but say nothing of what the earlier copy did. A plain API or a transport may send `action_unresolved` without reading the key. So after a lost reply, a refused resend stays may-have-run, even when its refusal is the answer the server kept.

On an httpwire API, pass each write's `noEffect` in `request`, from its generated spec or the app's `ERROR_CODES` record: `noEffect: SPEC.noEffect`. Without it every code but `wire_mismatch` and a 409 `action_unresolved` may have run. A list that is not an array of strings fails the dispatch with the code `invalid`. `preLookup` is deprecated: it changes no verdict and is still checked. Its removal is decided at reactive's next breaking release.

Such a failure carries `mayHaveRun: true`:

- `rollback` does not run, so the optimistic state stays on screen.
- Only a keyed dispatch inside its replay window is resent, under the same key. Its error carries `replayUntil`, the first send's time plus the window. A keyed failure delivered with no `replayUntil`, or at or past it, is `final`, with no retry button.
- An `apiAction` or `transportAction` dispatch whose request declares `replay` is first replayed automatically, under `retry` and `retryable` as a read is. That holds on a plain API, an httpwire API and a transport alike. The dispatch stays pending and shows nothing until it settles. A replay that succeeds is the dispatch's success.
- A replay is sent only before half the window has passed since the first send, on `performance.now()`, checked as the last step before each send. The server keeps the key's record for the window from when it took the first copy, which comes after the send, so a later replay could outlive the record.
- A refusal is never replayed. A refusal is any answer of 400 or more, except a 5xx that is not the API's own and the codes `internal_error`, `timeout`, `outcome_unknown` and `idempotency_in_flight`, whose outcome is still to come. An answer whose body fails to arrive is still the refusal its status says. A refused attempt is delivered at once and keeps what it proved about the write.
- When the attempts run out, or half the window passes during a wait, nothing more is sent and the error shows. It has a retry button while the window lasts, the person's resend, and is `final` after it. A cancellation during a replay sends nothing more and resolves `{ status: "cancelled", mayHaveRun: true }`. A `timeout` delivers the last attempt's error.
- A click at or past `retry.until`, or a resend that reaches its send at or past the window's end, sends nothing, applies no optimistic state, and fails the dispatch with the code `replay_window_ended`, `mayHaveRun` and `final`.
- A `defineAction` `run()` that throws `mayHaveRun` on a keyed dispatch sets `replayUntil` itself to keep its retry button. It is never replayed automatically, because only `apiAction` and `transportAction` hold the request they resend. A thrown plain object or `Error` keeps its own `mayHaveRun`, `final` and `manualRetry` too.
- A custom `run()` must reject on a failed or abandoned write: one that returns early on abort, or returns the `null` of a failed `apiPost()`, reports the write as done, and `rollback` does not run.
- The retry button keeps the dispatch's optimistic value: its resend does not call `optimistic` again, and `rollback` receives the first value.
- A failure that may have run stays may-have-run until a success settles it, or a 409 `action_unresolved` from an API with `wireVersion`, whatever a later attempt's refusal says.
- A cancellation of such a write resolves its outcome as `{ status: "cancelled", mayHaveRun: true }`, for a dispatch that joined it through `dedupe` too, and the error notification still shows.

## A write waiting on an earlier one

An httpwire server answers 409 `action_unresolved` when it refuses a press because an earlier press of the same act has not settled. The refused press ran nothing. `apiAction` and `transportAction` recognise the code from any API on a first copy, whether or not the request's `noEffect` lists it. After a copy that may have run, they recognise it only from an API with `wireVersion`, and from any other API the write stays [may-have-run](#writes-that-may-have-run). An app code that looks alike, such as `action_running`, is read as any other code.

- `rollback` runs, the action log records an error entry and `onSettled` fires. No notification, retry button, automatic retry, replay or `onError` follows.
- The handle resolves `null`. Its outcome, and that of a dispatch that joined it through `dedupe`, is `{ status: "waiting", code: "action_unresolved", detail, retryAfterMs }`.
- `detail` holds the answer's `action_id` and `since`, each only when it is a string. `retryAfterMs` is the body's `retry_after_ms`, else the `Retry-After` header, and is absent when neither is given. A transport result gives them from its `body` and carries no headers, so with no `body` its `detail` is empty.
- Show it as the act in progress, never as an error. `pollAction` stops on it: observe the earlier act through a status read.

## Idempotency keys

`idempotencyKey: true` generates a key once per dispatch, a random UUIDv4, and every retry of that dispatch reuses it. A key function that throws fails the dispatch `final` before anything is sent.

An `apiAction` dispatch, keyed or not, builds its request once: its absolute URL, body and headers, with `prepareHeaders` called once, or again only on an attempt after a build that failed and sent nothing. A `rawBody` is read into bytes then, a form with its boundary included, and each send, `fetchFn` included, gets its own copy of those bytes. A `ReadableStream` `rawBody` fails the dispatch with the code `invalid`. Every retry and the error notification's retry button send that same request under the same key, never a request `request(args)` would build now. The retry button works once and joins no other dispatch.

Within the row's replay window, which the spec gives as `replay: { windowMs }`, a server that may have run the write replays its answer rather than running it again. A server that declares `replay` holds an answer its handler kept under the key for the whole window, after a 5xx and across its own restart. It answers a resend with the same credential and request from that answer when it reads it.

A `preLookup` code comes before the server reads the key and `store_unavailable` answers a read that failed, so such an answer says nothing about a copy sent before. A server that keeps only some answers must not declare `replay`. The window is as long as the client can count on that replay. After it the server may run a request under the key as new, so the retry button's `until` is the window's end, as [Writes that may have run](#writes-that-may-have-run) says.

A keyed write whose spec has no `replay` is never resent once it may have run, and its notification has no retry button. One with `replay` is replayed automatically before half the window has passed, then offers its retry button while the window lasts.

No new key is minted on its own: a write the person sends again after checking is a new dispatch. A `dispatch()` that gives a key the server has seen starts that key's window again on the client, which then counts from a later send than the server does. Resend a failed write through its retry button, which keeps the key's first send time, and give a new dispatch a new key. A function returns the key from the arguments. `run()` reads it as `ctx.idempotencyKey`.

- `apiAction` sends it in the `Idempotency-Key` header, exported as `IDEMPOTENCY_HEADER`, as an RFC 9651 String: `"<key>"`, set after `prepareHeaders`. A spec or hook that sets `Idempotency-Key` itself fails the dispatch with code `invalid`, keyed or not, and nothing is sent. A key that is not 22 to 255 letters, digits, `-` and `_`, the form httpwire takes, fails the dispatch with code `invalid`, `final`, and nothing is sent. On `idempotency_credential_changed` and `account_mismatch` the dispatch sends no more and fails `final` before `decodeError` runs, because the key's answer is another sign-in's or the server's check of the expected account failed. `idempotency_credential_changed` may have run, whatever the lists say. Whether an `account_mismatch` may have run is read from the request's `noEffect`, as for any code, so a listed one on a first send ran nothing.
- `transportAction` adds it to the command as `idempotency_key`, exported as `IDEMPOTENCY_COMMAND_FIELD`. It does not check the key's form, which is the transport server's. A command that sets `idempotency_key` itself fails the dispatch with code `invalid`, keyed or not, and nothing is sent. The command is built once per dispatch, and every retry and the retry button send a copy taken then. A command that cannot be copied, or that holds a `SharedArrayBuffer`, is never resent. A send result with `sent: false` and no earlier copy sent leaves the window unstarted. A keyed transport action whose server replays a key gives `replay: { windowMs }` to have a lost reply replayed and keep its retry button. Without it such a failure is final.

Import the two constants in a custom `run()` instead of copying the strings.

## Sensitive actions

Set `sensitive: true` on an action whose arguments or result carry a password, a key, a token or personal data.

- The action log and every `subscribeToActions` and `subscribeByName` listener get each of its entries without `args`, `result` and `error`, marked `sensitive: true`. Status, timings and the attempt count are kept. The error is dropped because its message or cause can quote the arguments.
- The result reaches only the dispatch's handle, its `outcome`, the `onSuccess` callbacks and a `success` words function. The error reaches only the handle's `outcome`, the `onError` callbacks, an `error` words function and the error notice, which carries the error as `onError` receives it. Set `error: false` when your notifier would show or log something the error can quote.
- `defineAction` throws a `TypeError` when the definition also sets `retry` or `retryable`, because the error notice's retry button would keep the arguments in memory. A definition that gains either after it is built is still never retried and its error notification has no retry button.

```typescript
const setPassword = defineAction({
  name: "account.set_password",
  sensitive: true,
  run: async (args: { password: string }, signal) => auth.setPassword(args.password, { signal }),
});
```

Your own callbacks, words functions and notifier still receive the arguments, the result and the error, so keep the secret out of what they log or show.

## Action names

Give every action a unique name, such as `items.delete`. A second definition with the same name logs one console warning, and the action log, `isPending`, `subscribeByName` and `bindLoadingState` then count both definitions as one. `dedupe` never joins dispatches across two definitions.
