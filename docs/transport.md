# The client transport

This page covers `clientRequest`, `configureClient`, `accountChanged`, `onAccountChanged`, `keyedAction` and `parseRetryAfter` from `@cplieger/reactive/fetch`, for a developer whose front end calls a Go API built on [httpwire](https://github.com/cplieger/go/tree/dev/httpwire). A typed client that [wiregen](https://github.com/cplieger/go/blob/dev/wiregen/docs/http-client.md) generates calls `clientRequest` for every operation, and you can also write a request's spec by hand. `createFetch` stays the way to call any other JSON API.

This part of the library is new since 2.4 and follows a contract that is still settling. [What may still change](#what-may-still-change) lists the parts that can move before 3.0.0.

## Setting up

Each spec carries the `WIRE_VERSION` of the client that built it as `wire`, so two generated clients, such as a product's and its host's, can share one page. `configureClient` only sets the hooks. Call it at most once, at startup. A second call throws. Without it the transport uses the global `fetch` and calls no hook.

```typescript
import { configureClient } from "@cplieger/reactive/fetch";

configureClient({
  onWireChanged: () => showReloadBanner(),
  onAuthLost: () => location.assign("/login"),
  authLostCodes: AUTH_LOST_CODES,
});
```

| Key | Default | Description |
| --- | --- | --- |
| `onWireChanged` | _(unset)_ | Called as `onWireChanged(specWire, answerWire)` once for each spec version and each `Wire-Version` of an answer that does not serve it, the cue to reload the page |
| `authLostCodes` | _(unset)_ | The error codes that mean the session is gone, such as access's `AUTH_LOST_CODES` |
| `onAuthLost` | _(unset)_ | Called with a refusal's code when `authLostCodes` lists it, for a request begun since the last account change. When this tab or another saw the lost session signed in since that change, the transport calls [`accountChanged()`](#an-account-change) first. A bare 401 without an error body never calls it |
| `fetchFn` | the global `fetch` | Another `fetch`, for tests. It returns the `Response` it got, or its `clone()`. A built `Response` loses the type that marks a stopped redirect |

In tests, `resetActionFramework` from `@cplieger/reactive/actions/testing` undoes the call. Each setting is read once, as an own property of the object you pass. A malformed setting throws a `TypeError`. A throw from `onWireChanged` or `onAuthLost` is logged with `console.error`, and the result it came with stands.

## A request

```typescript
import { clientRequest } from "@cplieger/reactive/fetch";

const res = await clientRequest(spec, decodeNote, { signal, expect: accountHint });
if (res.ok) render(res.data);
else if (res.failure === "http") showError(res.code);
```

`clientRequest(spec, decode, opts?)` sends one request and resolves to a `ClientResult`. It never throws. `decode(value, status)` turns the body into your type. It gets the parsed JSON for a `json` answer and a `Blob` for a `bytes` answer. A throw from it gives a `decode` result.

The spec, an `EndpointSpec<S, M>` or a `ConditionalSpec<S>`, describes the request and what its operation declares. `S` is the declared success statuses and `M` the method, as literals, so `ClientResult<T, E, S>` narrows. A generated client builds it for you. A builder answers `undefined` for arguments it cannot send, and `clientRequest` answers that `invalid`, sending nothing. A spec typed as either kind answers `NotModified` too.

| Field | Meaning |
| --- | --- |
| `method` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE` |
| `wire` | The `WIRE_VERSION` of the API document the client was generated from, such as `3.4`. Sent as `Wire-Version` on a write. The version of a write's answer has to serve it: the same first number, and the second not lower |
| `path` | The path on the page's own origin, arguments percent-encoded and the query included. Never a URL |
| `operation` | The operation's id, such as `notes.read` |
| `route` | The method and path pattern, such as `POST /api/notes/{id}`, in the syntax of Go's `http.ServeMux` |
| `headers` | The operation's own headers, such as `If-Match`, already formatted |
| `body` | `{kind: "json", value}`, or `{kind: "bytes", value: Blob, type}` for an upload |
| `answers` | Each declared success status, all 2xx, with its body: `{body: "none"}`, `{body: "json"}` or `{body: "bytes", types}` |
| `codes` | Every error code the operation can answer |
| `noEffect` | The codes of `codes` that mean the request had no effect |
| `preLookup` | The codes of `codes` the server answers before it reads the idempotency key's record |
| `setsAccount` | `true` on a request whose answer can sign in or out |
| `replay` | How the server knows the call when it is sent again. `{windowMs}` on a write with a key: it keeps the answer that long, and the call needs `opts.key`. `{tag: true}` on a `PUT` or `DELETE` whose `If-Match` is one strong tag, which takes no key, no `setsAccount` and no body of bytes. A `DELETE` also names in `gone` the one of `codes` that says on a repeat that it is done, such as `{tag: true, gone: "job_missing"}`. `clientRequest` itself sends once |
| `ifNoneMatch` | A validator for a conditional GET. A 304 then answers `{ok: true, status: 304, notModified: true}` |

| Option | Meaning |
| --- | --- |
| `signal` | Your `AbortSignal`. Aborting it gives `cancelled` |
| `timeoutMs` | The time limit for this call, `API_TIMEOUT_MS` (30,000 ms) by default. It covers the body read too. 0 gives `timeout` without sending |
| `key` | The idempotency key of a `replay` call. See [Keyed writes](#keyed-writes) |
| `expect` | The account hint the page last received, unquoted, `""` when signed out, sent as `Account-Expect`. See [The account](#the-account) |
| `keepalive` | `true` to send the request with `keepalive`, so it still reaches the server after the page closes, such as a last report as the person signs out. The body may be at most 64 KiB (65,536 bytes), the limit browsers set for these requests. The browser counts every keepalive body still in flight against it, and fails a request past it as `network` with `sent: true` |
| `passive` | `true` sends `Wire-Passive: ?1` on a GET or HEAD, the mark for a read the page starts on its own, such as a feed's re-read or catch-up. A server that tracks a person's activity does not count such a read, so an open tab does not keep its session from idling out. Leave a view's first read and a read the person asks for unmarked |

## What it sends

Every request uses `mode: "same-origin"`, `cache: "no-store"`, `credentials: "same-origin"` and `redirect: "manual"`, so a redirect is never followed. The library sets these headers, and a spec's `headers` may not carry any of them:

- `Accept`: each declared `bytes` type, then `application/json` for the error body.
- `Content-Type` from the body.
- `Wire-Version`, the spec's `wire`, on every method but GET and HEAD.
- `Idempotency-Key` from `opts.key`, `Account-Expect` from `opts.expect` and `If-None-Match` from `ifNoneMatch`, the first two as RFC 9651 Strings.
- `Wire-Passive: ?1` from `opts.passive`, on a GET or HEAD.

`Authorization`, `Proxy-Authorization` and `Cookie` are refused in `headers` too. The browser sends the session cookie itself.

## Results

`ok` is `true` for a declared success, with `status`, `data` and `headers`. Each failure has a `failure` field. The library checks an answer in this order, and the first match decides:

| `failure` | When | Fields |
| --- | --- | --- |
| `invalid` | The request breaks a rule below, so nothing was sent | `status` 0 |
| `cancelled`, `timeout`, `network` | No answer arrived. Your abort is `cancelled`, the time limit `timeout`, anything else `network` | `status` 0, `sent`: whether `fetch` was called |
| `unexpected` | A redirect, or an answer without one well-formed `Wire-Version`, such as a proxy's login page. On a write, also an answer under a version that does not serve it, except a 409 with one well-formed version and an error envelope with the code `wire_mismatch`, which is `http` with `noEffect` and `preLookup` | `status` (0 for a redirect), `headers`, `retryAfterMs` |
| `decode` | An undeclared success status, a body off its declared shape or media type, invalid JSON, or a throw from `decode` | `status`, `headers`, `reason`: what did not fit, for a log and never for a reader. It is the message `decode` threw, or the library's own words, which quote nothing of the body |
| `http` | An error body whose code `codes` lists | `status`, `code`, `noEffect`, `preLookup`, `envelope`, `headers`, `retryAfterMs`, and the envelope's `upstream` and `detail` when it has them |
| `refused` | An error body whose code `codes` does not list, such as a newer server's | `status`, `code`, `envelope`, `headers`, `retryAfterMs` |
| `truncated` | The body read failed after the headers arrived, or an error body ran past httpwire's `MAX_ENVELOPE_BYTES` (65,536 bytes) | `status`, `headers`, `retryAfterMs` |

An answer counts as the API's own only when it carries one `Wire-Version` such as `3.4`. A read answered under a version that does not serve its spec's `wire` still succeeds, and `onWireChanged` hears that pair once.

A 304 counts as `notModified` only on a conditional GET, and is `decode` anywhere else. A 3xx other than a redirect is `decode` too.

On a write, a result with `sent: true`, `unexpected`, `decode`, `truncated` and `refused` all leave unknown whether the write ran, and so does an `http` result with the code `outcome_unknown`, `internal_error` or `timeout`, keyed or not. `noEffect` never lists these three. A 409 `action_unresolved` is the one exception: as `http` or `refused`, it ran nothing. Any other `http` result on an unkeyed write ran nothing when `noEffect` is true, and otherwise is the server's answer. Nothing resends an unkeyed write on its own. Show a write that may have run as "may have run", and let the person read its result before sending it again.

## Bodies

- A `none` answer must have an empty body, and gives `data: undefined` without calling `decode`.
- A `json` answer needs the media type `application/json`, and a `bytes` answer one of its `types`. Types compare without case and without parameters, so `text/plain; charset=utf-8` matches `text/plain`. An empty `json` body is `decode`, and a zero-byte download is a success.
- JSON is read as bytes and decoded as UTF-8, and a byte sequence that is not UTF-8 is `decode`. An object that names a member twice is refused, and so is a number that JavaScript cannot hold exactly, such as `9007199254740993`.
- An error answer, 4xx or 5xx, is read as httpwire's error envelope, its bytes handed to httpwire's `decodeEnvelope`. The read stops at `MAX_ENVELOPE_BYTES`, and a longer body is `truncated`. An HTML page, an empty body or JSON that is not an envelope makes it `unexpected`, and so does a member named twice, a byte order mark or an integer that would round.

## Retry-After

`retryAfterMs` is the envelope's `retry_after_ms`, else the `Retry-After` header as `parseRetryAfter` reads it, uncapped. It is absent when neither is there. The library never retries on its own.

`parseRetryAfter(value, { capMs, now })` reads a `Retry-After` value you hold yourself, such as a `Response`'s or a failure's `headers.get("Retry-After")`. It gives the delay-seconds in milliseconds, or the time from `now` (`Date.now()` by default) to an HTTP date, a past date giving 0. It reads the three date forms of [RFC 9110 section 5.6.7](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.7). An RFC 850 date's two-digit year is read by that section's 50-year rule, on the full timestamp, and a leap second, `23:59:60`, is read one second past `23:59:59`. `null`, an empty string and any other text give `undefined`, including an ISO date or another string `Date.parse` accepts.

Delay-seconds give at most `Number.MAX_SAFE_INTEGER` milliseconds, however large the number. Beyond that, the wait is capped only when you pass `capMs`, a number of 0 or more. A screen that shows the wait shows the server's, and a retry loop passes `RETRY_AFTER_CAP_MS` (60,000 ms) so a far-off date cannot stall it. `now` is a time in epoch milliseconds that a Date can hold, at most 8.64e15 from the epoch.

A code whose catalog entry has a delay (`store_unavailable`, `accounts_unavailable`, `idempotency_store_full`, `sealing_key_unavailable`) carries it as `retryAfterMs`, and so does `idempotency_in_flight`. A read may be sent again after it. A write is shown to the person, who resends it, a keyed one under the same key while `canSend()` allows it.

## Requests that are never sent

A request answers `invalid`, with nothing sent, when:

- the path does not start with a single `/`, as a URL or a scheme-relative path does, holds a tab or a newline, or does not match `route` once resolved. A HEAD request matches its GET route
- the method is unknown, a GET or HEAD request has a body, the JSON body cannot be serialized, or an upload body is not a `Blob` with a type
- a header name or value is refused, a header is named twice, or it is one the library sets, `Wire-Passive` included
- `ifNoneMatch` is on another method than GET, or an answer status is outside 2xx
- `setsAccount` is on a `replay` write, or `replay` is on a read, an upload or a write that answers bytes
- a `replay` call has no `key`, a call without `replay` has one, or the key is not 22 to 255 characters of letters, digits, `-` and `_`
- `keepalive` is set and the body is over 65,536 bytes, its JSON counted as UTF-8
- `passive` is set on a write
- `expect` holds a character outside printable ASCII, or `signal`, `timeoutMs`, `keepalive` or `passive` is malformed.

## Keyed writes

A write whose spec has `replay` is keyed. When the server's handler runs a request under its idempotency key and keeps its answer, the server holds that answer for at least `replay.windowMs`. A later request with the same key, credential and request gets the kept answer when the server reads it, or `idempotency_in_flight` while the first runs, so the handler does not run again.

Some answers come without that read: a `preLookup` code comes before it, and `store_unavailable` answers a read that failed. Such an answer says nothing about a copy sent before, which may have run and may still hold the key. After the window the client can no longer count on a replay, because the server may run a request under the key as new.

`keyedAction(windowMs)` holds one intent, the thing the person asked for once. Build the request once per intent, with the account hint of the view it acts on read when the person presses, and send that same request every time. A resend after an account change then carries the earlier account's hint, and the server refuses it with `account_mismatch` instead of running it as the new account:

```typescript
import { clientRequest, keyedAction } from "@cplieger/reactive/fetch";

const intent = keyedAction(spec.replay.windowMs);
const expect = view.expect;
const request = (key: string) => clientRequest(spec, decodeNote, { key, expect });
const res = await intent.send(request);
if (intent.outcome === "mayHaveRun") showMayHaveRun(intent.canSend());
```

- `key` is a random UUIDv4, minted once. Every send of the intent uses it. A changed request is a new intent with a new key.
- `outcome` is `done` when the server gave its final answer: a success, or a final refusal of the app's own to the first copy. It is `notRun` when the write did not run and the intent ends, and `mayHaveRun` when a copy may have run and no answer since has settled it. It is `mayHaveRun` while a copy is in flight, and `undefined` before the first send.
- `canSend()` is true when nothing is in flight, no answer was `idempotency_credential_changed` or `account_mismatch`, and either nothing was sent yet or the outcome is `mayHaveRun` within `windowMs` of the first send. After either code the intent sends no more, because the key's answer is another sign-in's or the server's check of the expected account failed. The outcome stays as that answer settled it.
- The window ends on the wall clock or on `performance.now()`, whichever comes first, and stays ended in this page. `performance.now()` counts from the first send, or for a restored intent from its restore, at the age the wall clock gave it then. A restored intent whose saved time is ahead of the wall clock is past its window. Past the window a resend could run the write again, so `canSend()` is false: read what the write did before the person acts again.
- `firstSentAt` is the `Date.now()` at which the first copy that may have been sent started, `undefined` before it.
- `send` returns `invalid`, sending nothing, when `canSend()` is false. A result that sent nothing leaves the state as it was. A throw from your callback is rethrown and counts as `mayHaveRun`.
- Your callback returns the result of `clientRequest`, or of a wiregen client, unchanged. `keyedAction` reads its codes and flags as httpwire's.

Whenever `outcome` is `mayHaveRun`, show the app's words for a write that may have run, whether or not `canSend()` allows a resend. Nothing resends on its own: only the person sends it again.

### Keeping an intent across a reload

A draft kept across reloads saves its intent in `sessionStorage`, one entry per draft, which a reload keeps and another tab does not see. Save it inside the callback, which `send` calls after it set `firstSentAt` and before the request goes out. A tab opened from this one starts with a copy of its `sessionStorage`. That copy is the same draft until the person starts a new one.

Save with the intent the account the view was filled as, and what the request was. That is everything the server compares on a resend: its operation, path and query, headers such as `If-Match`, and body. Read them from the spec the intent sends, built once from a copy of the draft, never from the draft, which can differ from what was sent. Save the body as the JSON text it is sent as.

```typescript
interface SavedIntent {
  readonly key: string;
  readonly firstSentAt: number;
  readonly account: string;
  readonly request: string;
  readonly checkOnly?: boolean;
}

const entry = `intent:${draft.id}`;
const expect = view.expect;
const body = JSON.stringify(spec.body.value);
const sent = JSON.stringify([spec.operation, spec.path, spec.headers ?? {}, body]);
const request = (key: string) => {
  sessionStorage.setItem(
    entry,
    JSON.stringify({ key, firstSentAt: intent.firstSentAt, account: expect, request: sent }),
  );
  return clientRequest(spec, decodeNote, { key, expect });
};
const res = await intent.send(request);
if (intent.outcome !== "mayHaveRun") {
  sessionStorage.removeItem(entry);
} else if (!intent.canSend()) {
  markCheckOnly(entry);
}
```

An outcome other than `mayHaveRun` drops the entry, a send that sent nothing included. Mark the entry check-only, too, wherever the page reads `canSend()` as false while the outcome is `mayHaveRun` and no send of the intent is in flight, such as when it draws the draft. While a send is in flight, `canSend()` is false though the window may be open. A reload counts the window from the saved `firstSentAt` on the wall clock alone, so a window this page saw end on `performance.now()` would open again.

On reload, restore the entry only when it is this request and this account's:

```typescript
const saved = JSON.parse(sessionStorage.getItem(entry) ?? "null") as SavedIntent | null;
const foreign = saved !== null && saved.account !== view.expect;
const same = !foreign && saved?.request === sent;
const intent = same ? keyedAction(spec.replay.windowMs, saved) : undefined;
const checkOnly = same && saved?.checkOnly === true;
```

- `keyedAction(windowMs, saved)` restores `{key, firstSentAt}` as `mayHaveRun`, so the person's resend carries the same key and `canSend()` still ends at the saved window. A saved key that is not 22 to 255 letters, digits, `-` and `_`, or a `firstSentAt` that is not a finite number, throws a `TypeError`.
- An entry saved under another account is that account's: neither show its draft nor send it, and keep it until that account is signed in again. Use the saved request, with its saved `account` as `expect`, when it is.
- An entry marked check-only is never sent: show the draft and ask the person to check what the write did.
- An entry of this account for another request, such as a draft edited since, is never sent either. Keep it, and ask the person to check what the earlier write did before the draft is sent as a new intent.
- An entry past its window restores with `canSend()` false. Drop its key but keep the draft: a new send of it is a new intent. The earlier write may have run, so ask the person to check what it did before the draft is sent again.

These results settle `mayHaveRun`:

- no answer after `fetch` was called, `unexpected`, `decode`, `truncated` and `refused`
- on any copy after the first, every failure but a 409 `action_unresolved`, since none of them shows that no copy under the key ran
- an `http` result with the code `internal_error`, `timeout`, `outcome_unknown`, `idempotency_in_flight`, `idempotency_key_reused` or `idempotency_credential_changed`
- an `http` result with another of httpwire's own codes that `noEffect` does not list, such as `not_found` or `host_not_allowed`, which a handler can answer too

An `http` or `refused` result with status 409 and the code `action_unresolved` is `notRun` on any copy, whether or not `noEffect` lists it, so `canSend()` is false. On the first copy, another `http` result is `notRun` when `noEffect` lists its code, and `done` when its code is the app's own and no rule above names it.

So after a lost reply, every refusal of a resend leaves the intent `mayHaveRun`, a final refusal of the app's own included. That holds even when the refusal is the answer the server kept for the key, because the client cannot tell it from a refusal sent before the server read the key. The app shows its words for a write that may have run until the window ends. Only a success and a 409 `action_unresolved` settle a copy sent before.

`newIdempotencyKey()` mints the same kind of key for code that keeps its own state. It works outside a secure context.

## The account

An httpwire answer names its account in the `Account-Hint` header as an RFC 9651 String once the server has resolved who sent the request, so a refusal before that carries none. A public row's answer carries none either, except a sign-in or sign-out answer, which names the account it leaves signed in. `accountHintOf(res.headers)` reads it unquoted, the form `expect` takes, and gives `undefined` when the header is absent or malformed. Passing the raw header quotes it twice, and the server refuses every write.

Keep the hint with the data it came with, never in one variable the whole page shares: a read in the background after another tab signed in as someone else would relabel a form still showing the first account's data.

```typescript
import { accountHintOf } from "@cplieger/reactive/fetch";

const read = await clientRequest(readSpec, decodeNote);
if (read.ok) {
  view = { note: read.data, expect: accountHintOf(read.headers) ?? "" };
}
```

A write passes its view's `expect`. The server refuses it with `account_mismatch`, and runs nothing, when the expected account check fails: another account is signed in, or the write sent no `expect` or a malformed one. On that refusal, stop the view from sending, read who is signed in once however many writes were refused, without the stale `expect`, and replace the identity and the view's data together. Drop a refusal or an answer that arrives for a view already replaced. The library does not replay the write.

```typescript
let reread: Promise<void> | undefined;
function onAccountMismatch(from: View): Promise<void> {
  if (from !== view) {
    return Promise.resolve(); // already replaced
  }
  view.suspended = true;
  return (reread ??= reload().finally(() => (reread = undefined)));
}
```

## An account change

A sign-in, a sign-out and a lost session each change who the page reads as. `accountChanged()` tells every tab of the origin, this one included, and returns the new account generation: 32 random lowercase hex digits, minted in the tab that calls it. Call it after a sign-in or sign-out succeeds, and after a single sign-on redirect once the server confirms that a different person is signed in, before any private read applies.

The transport calls it itself for a session loss, before `onAuthLost`, on the first refusal whose code `authLostCodes` lists once the session was seen signed in since the last change, in this tab or another, and returns that refusal as it came. A session is seen signed in when an answer names its account in `Account-Hint`, or when a successful sign-in answer (a `setsAccount` request) named one before the `accountChanged()` that followed it. An API key names no account, so a key is seen signed in when a read or write on a row whose `codes` include a code `authLostCodes` lists succeeds. Two keys both name no account, so the transport cannot tell one key from another: a page that changes its key calls `accountChanged()` itself. A signed-out page's refusals call only `onAuthLost`, so a listener that reloads after a loss or a sign-out does not change the account again, and a signed-out read refused during a sign-in does not refuse the sign-in's answer. A refusal to a request begun before the last change is refused like any late answer and calls neither.

In every tab, an account change:

- aborts each read (`GET` or `HEAD`) that `clientRequest` has in flight, its body included, which answers `cancelled` with `sent: true`
- refuses every answer to a request begun before it as `cancelled` with `sent: true`, except a write's refusal. It is checked when the headers arrive, before your `decode` runs and before the result is returned, so neither `decode`, `onWireChanged` nor your code sees the earlier account's answer
- keeps a write's refusal begun before it with only what settles it: an `http` result its `status`, `code`, `noEffect` and `preLookup`, a `refused` one its `status` and `code`. Its envelope keeps the code and no text, and its `headers` are empty. `keyedAction` settles it as it would any answer, and none of the earlier account's message, detail, upstream or `Account-Hint` reaches the page
- calls each `onAccountChanged` listener with the generation

A write in flight is not aborted, because aborting cannot unsend it: it runs on the server as the account that sent it, and only its answer is refused. `keyedAction` counts a refused success as `mayHaveRun`.

```typescript
import { accountChanged, onAccountChanged } from "@cplieger/reactive/fetch";

const off = onAccountChanged((generation) => {
  notes.clear();
  feed.reset(generation);
  void reloadNotes();
});

const res = await signIn(credentials);
if (res.ok) accountChanged();
```

`onAccountChanged(listener)` returns the function that removes that subscription. The listener runs in the calling tab before `accountChanged()` returns. In every other tab it runs when the announcement arrives through a `BroadcastChannel`, or when that tab's transport first finds the change in `localStorage`, whichever is first. Each tab calls it at most once per generation, and a later change supersedes an earlier one: a listener that calls `accountChanged()` itself, directly or from an abort it caused, stops the earlier generation reaching the listeners after it. A listener subscribed while a generation is delivered first hears the next one. A throw from a listener is logged with `console.error`, and the other listeners still run. A listener that is not a function throws a `TypeError`.

### Other tabs

`accountChanged()` stores the generation in `localStorage` before it posts it, and every tab's transport reads the stored generation before it hands an answer to `decode` or to you. A tab takes a stored generation it has not heard on that read, on the `storage` event, on the message and on `pageshow`, so a page restored from the back/forward cache catches up when it is shown. When two tabs change the account at the same moment, every tab ends on the generation stored last and calls its listeners for it. A tab can skip the generation it superseded. Without `BroadcastChannel` a tab hears the change through `localStorage` alone, and without both only the calling tab hears it.

The browser gives no order across tab processes: the HTML standard "does not define the interaction with other agent clusters in a multiprocess user agent" and tells authors to "assume that there is no locking mechanism" ([Web storage](https://html.spec.whatwg.org/multipage/webstorage.html#dom-localstorage)). So across tab processes, an answer begun under the earlier account can be applied in another tab until that tab receives the change, and the change then clears it. That tab was already showing the earlier account, and its listeners clear what it applied. In the same window, a session-loss refusal begun before the change can also land before that tab has the change, and it changes the account once more, so every tab resets and reloads once. To keep the earlier account's screen out of the back/forward cache too, clear private DOM on `pagehide` and, on a `pageshow` whose `persisted` is true, check who is signed in before showing it again.

Keep private API answers out of a service worker's cache: a cached answer reaches a new account's read without the server. The order of generations holds within a tab only: never compare generations across tabs, only test them for equality.

The generation is the transport's alone: requests through `createFetch` and the actions' `apiAction` layer are not aborted by it.

## What may still change

The 3.0.0-dev releases follow httpwire's client contract while it settles. These parts can change before 3.0.0:

- the `EndpointSpec` fields `route`, `setsAccount`, `preLookup` and `replay`, until wiregen generates them
- the result arms and fields beyond `ok`, `http`, `unexpected`, `decode` and the no-answer arms: `refused`, `truncated`, `sent`, `noEffect`, `preLookup` and `retryAfterMs`
- the codes that settle `mayHaveRun`, which follow httpwire's error codes
- the shape of `keyedAction` and its outcomes
- `accountChanged`, `onAccountChanged` and the generation's form
