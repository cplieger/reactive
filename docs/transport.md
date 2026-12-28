# The client transport

This page covers `clientRequest`, `configureClient`, `accountChanged`, `onAccountChanged` and `parseRetryAfter` from `@cplieger/reactive/fetch`, for a developer whose front end calls a Go API built on [httpwire](https://github.com/cplieger/go/tree/dev/httpwire). A typed client that [wiregen](https://github.com/cplieger/go/blob/dev/wiregen/docs/http-client.md) generates calls `clientRequest` for every operation, and you can also write a request's spec by hand. `createFetch` stays the way to call any other JSON API.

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
| `replay` | How the server knows the call when it is sent again. `{windowMs}` on a write with a key: it keeps the answer that long. `{tag: true}` on a `PUT` or `DELETE` whose `If-Match` is one strong tag, which takes no `setsAccount` and no body of bytes. A `DELETE` also names in `gone` the one of `codes` that says on a repeat that it is done, such as `{tag: true, gone: "job_missing"}`, and declares an answer without a body. See [A write that is sent again](#a-write-that-is-sent-again) |
| `ifNoneMatch` | A validator for a conditional GET. A 304 then answers `{ok: true, status: 304, notModified: true}` |

| Option | Meaning |
| --- | --- |
| `signal` | Your `AbortSignal`. Aborting it gives `cancelled` |
| `timeoutMs` | The time limit for this call, `API_TIMEOUT_MS` (30,000 ms) by default. It covers the body read too. 0 gives `timeout` without sending |
| `onAgain` | Called with the failure before each pause after which a write is sent again |
| `expect` | The account hint the page last received, unquoted, `""` when signed out, sent as `Account-Expect`. See [The account](#the-account) |
| `keepalive` | `true` to send the request with `keepalive`, so it still reaches the server after the page closes, such as a last report as the person signs out. The body may be at most 64 KiB (65,536 bytes), the limit browsers set for these requests. The browser counts every keepalive body still in flight against it, and fails a request past it as `network` with `sent: true` |
| `passive` | `true` sends `Wire-Passive: ?1` on a GET or HEAD, the mark for a read the page starts on its own, such as a feed's re-read or catch-up. A server that tracks a person's activity does not count such a read, so an open tab does not keep its session from idling out. Leave a view's first read and a read the person asks for unmarked |

## What it sends

Every request uses `mode: "same-origin"`, `cache: "no-store"`, `credentials: "same-origin"` and `redirect: "manual"`, so a redirect is never followed. The library sets these headers, and a spec's `headers` may not carry any of them:

- `Accept`: each declared `bytes` type, then `application/json` for the error body.
- `Content-Type` from the body.
- `Wire-Version`, the spec's `wire`, on every method but GET and HEAD.
- `Idempotency-Key` with a new key for each call whose `replay` has a window, `Account-Expect` from `opts.expect` and `If-None-Match` from `ifNoneMatch`, the first two as RFC 9651 Strings.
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

Each failure also has `mayHaveRun`: whether the write may have run all the same. See [A write that is sent again](#a-write-that-is-sent-again).

## Bodies

- A `none` answer must have an empty body, and gives `data: undefined` without calling `decode`.
- A `json` answer needs the media type `application/json`, and a `bytes` answer one of its `types`. Types compare without case and without parameters, so `text/plain; charset=utf-8` matches `text/plain`. An empty `json` body is `decode`, and a zero-byte download is a success.
- JSON is read as bytes and decoded as UTF-8, and a byte sequence that is not UTF-8 is `decode`. An object that names a member twice is refused, and so is a number that JavaScript cannot hold exactly, such as `9007199254740993`.
- An error answer, 4xx or 5xx, is read as httpwire's error envelope, its bytes handed to httpwire's `decodeEnvelope`. The read stops at `MAX_ENVELOPE_BYTES`, and a longer body is `truncated`. An HTML page, an empty body or JSON that is not an envelope makes it `unexpected`, and so does a member named twice, a byte order mark or an integer that would round.

## Retry-After

`retryAfterMs` is the envelope's `retry_after_ms`, else the `Retry-After` header as `parseRetryAfter` reads it, uncapped. It is absent when neither is there.

`parseRetryAfter(value, { capMs, now })` reads a `Retry-After` value you hold yourself, such as a `Response`'s or a failure's `headers.get("Retry-After")`. It gives the delay-seconds in milliseconds, or the time from `now` (`Date.now()` by default) to an HTTP date, a past date giving 0. It reads the three date forms of [RFC 9110 section 5.6.7](https://www.rfc-editor.org/rfc/rfc9110#section-5.6.7). An RFC 850 date's two-digit year is read by that section's 50-year rule, on the full timestamp, and a leap second, `23:59:60`, is read one second past `23:59:59`. `null`, an empty string and any other text give `undefined`, including an ISO date or another string `Date.parse` accepts.

Delay-seconds give at most `Number.MAX_SAFE_INTEGER` milliseconds, however large the number. Beyond that, the wait is capped only when you pass `capMs`, a number of 0 or more. A screen that shows the wait shows the server's, and a retry loop passes `RETRY_AFTER_CAP_MS` (60,000 ms) so a far-off date cannot stall it. `now` is a time in epoch milliseconds that a Date can hold, at most 8.64e15 from the epoch.

A code whose catalog entry has a delay (`store_unavailable`, `accounts_unavailable`, `idempotency_store_full`, `sealing_key_unavailable`) carries it as `retryAfterMs`, and so does `idempotency_in_flight`. A [write that is sent again](#a-write-that-is-sent-again) waits that long. A read is not sent again on its own.

## Requests that are never sent

A request answers `invalid`, with nothing sent, when:

- the path does not start with a single `/`, as a URL or a scheme-relative path does, holds a tab or a newline, or does not match `route` once resolved. A HEAD request matches its GET route
- the method is unknown, a GET or HEAD request has a body, the JSON body cannot be serialized, or an upload body is not a `Blob` with a type
- a header name or value is refused, a header is named twice, or it is one the library sets, `Wire-Passive` included
- `ifNoneMatch` is on another method than GET, or an answer status is outside 2xx
- `setsAccount` is on a `replay` write, or `replay` is on a read, an upload or a write that answers bytes
- `keepalive` is set and the body is over 65,536 bytes, its JSON counted as UTF-8
- `passive` is set on a write
- `expect` holds a character outside printable ASCII, or `signal`, `timeoutMs`, `keepalive` or `passive` is malformed.

## A write that is sent again

A connection can break after the server ran a write and before its answer arrives. Then nobody at the page knows whether it was saved. A write whose spec has `replay` is sent again by itself until an answer says how it ended. The server knows the repeat and runs the write at most once: by an idempotency key, which `clientRequest` makes for each call, or by the tag in `If-Match`. The rules are the API's own, in httpwire's [Sending a write again](https://github.com/cplieger/go/blob/dev/httpwire/docs/concepts/resend.md).

```typescript
const res = await clientRequest(spec, decodeNote, {
  expect: view.expect,
  onAgain: () => show("No connection, trying again"),
});
if (res.ok) {
  showSaved(res.data);
} else if (res.mayHaveRun) {
  show("It is not certain whether this was saved");
  void reload();
} else {
  showRefusal(res);
}
```

- Every sending is the same request: the same address, headers, body and key.
- It is sent again when no answer came, when an answer broke off, when a proxy answered 502, 503 or 504 on its own, and when the server says that it cannot tell yet or cannot take the write now. Any other answer ends it.
- The pause is 1 second and doubles each time. It is longer when the answer asks for more. `onAgain` is called before each pause with what the last sending came back with.
- It is sent for at most half of `replay.windowMs` under a key, and for 2 minutes under a tag, counted from the first sending. When the next sending would come later than that, the write ends at once. The last sending still has its own time limit, `timeoutMs`.
- A `DELETE` that finds the thing gone when it is sent again is a success, with the declared status that has no body and `data` `undefined`.
- It ends when you abort `signal`, with `cancelled`, and when the account changes, with `cancelled` or the last refusal. What is on its way to the server then still arrives.
- A write without `replay`, such as a sign-in or an upload, is sent once.

`mayHaveRun` is on every failure. `false` is certain: nothing was sent, or each sending was refused with a code that `noEffect` lists, other than `idempotency_in_flight`. `true` means that the write may have run, also when the last sending was refused, because the refusal says nothing about the one before it. Say so, and read what is there now before the person acts again. On a read it is always `false`.

One call is one press. Disable the button until the call has ended, so that a second press is not a second write.

`newIdempotencyKey()` makes a key of the same kind for code that sends requests of its own. It works outside a secure context.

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

A write passes its view's `expect`. The server refuses it with `account_mismatch`, and runs nothing, when the expected account check fails: another account is signed in, or the write sent no `expect` or a malformed one. On that refusal, stop the view from sending, read who is signed in once however many writes were refused, without the stale `expect`, and replace the identity and the view's data together. Drop a refusal or an answer that arrives for a view already replaced. The library does not send the write again.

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
- keeps a write's refusal begun before it with only what settles it: an `http` result its `status`, `code`, `noEffect` and `preLookup`, a `refused` one its `status` and `code`. Its envelope keeps the code and no text, and its `headers` are empty. Its `mayHaveRun` is right, and none of the earlier account's message, detail, upstream or `Account-Hint` reaches the page
- calls each `onAccountChanged` listener with the generation

A write in flight is not aborted, because aborting cannot unsend it: it runs on the server as the account that sent it, and only its answer is refused. A refused success has `mayHaveRun` `true`. A write that waits to be sent again ends, because it belongs to the account that began it.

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
- the codes after which a write is sent again, which follow httpwire's rules
- `accountChanged`, `onAccountChanged` and the generation's form
