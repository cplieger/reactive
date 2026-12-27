# Requests, timeouts and runtimes

This page covers how to set up an instance and shape each request, for a developer wiring the library into an app. It also lists the runtime versions the library needs.

## Instance settings

`createFetch(config?)` copies the settings and freezes them, so nothing changes them later. Every setting counts only as the config's own property, as [Settings objects](security-model.md#settings-objects) explains. It returns a `FetchInstance` with `requestRaw`, `request` and the twelve verb helpers.

| Key | Default | Description |
| --- | --- | --- |
| `baseUrl` | _(unset)_ | Put before every path. Must be an absolute URL for the [path rules](security-model.md#paths-and-base-urls) to hold |
| `credentials` | _(unset)_ | The `RequestInit.credentials` mode for every request, such as `"include"` for cookies |
| `redirect` | _(unset)_, `"follow"` | What every request does on a redirect: `"follow"` or `"error"`. A request's own `redirect` wins. See [Redirects](#redirects) |
| `prepareHeaders` | _(unset)_ | A hook that sets headers on every request. See below |
| `fetchFn` | the global `fetch` | Another `fetch` implementation, for server-side rendering or tests |
| `maxResponseBytes` | _(unset)_, no limit | A cap on the response body size. See [the size cap](security-model.md#response-size-cap) |
| `onError` | _(unset)_ | A hook that sees every failure. See [Observing failures](#observing-failures) |
| `wireVersion` | _(unset)_ | The API's `WIRE_VERSION`, such as `3.4`. See [The wire version](#the-wire-version) |
| `onWireChanged` | _(unset)_ | Called once per instance with each `Wire-Version` an answer carries that does not serve `wireVersion`. See [The wire version](#the-wire-version) |
| `authLostCodes` | _(unset)_ | The error codes that mean the session is gone, such as access's `AUTH_LOST_CODES`. Copied when the instance is created |
| `onAuthLost` | _(unset)_ | Called with a failure's code when `authLostCodes` lists it. A throw is logged with `console.error` |

## One instance per backend

Instances are cheap and share nothing. Create one per origin, credential set or tenant, or one per request in server-side rendering:

```typescript
import { createFetch } from "@cplieger/reactive/fetch";

const tenantA = createFetch({ baseUrl: "https://a.example.com", credentials: "include" });
const tenantB = createFetch({ baseUrl: "https://b.example.com" });

const [a, b] = await Promise.all([tenantA.apiGet<User>("/me"), tenantB.apiGet<User>("/me")]);
```

A request to another origin with a header outside the few the browser deems safe, such as `Authorization`, `Wire-Version`, `Wire-Passive` or `Account-Expect`, needs a CORS preflight, which the browser may cache: the other origin must list the header in `Access-Control-Allow-Headers` (and, for cookies, answer with `Access-Control-Allow-Credentials: true` and the page's origin in `Access-Control-Allow-Origin`), or the request fails as `network`.

To change a setting, create a new instance, for example `createFetch({ ...oldConfig, ...changes })`. In tests, create a fresh instance with a stub `fetchFn` for each test. There is no global state to reset.

## Headers per request

`prepareHeaders` runs on every request once its options and its own `headers` pass their checks and its body is prepared, so its values win over the request's own `headers`. Read state that changes after startup, such as a token, inside the hook. The hook can change the `Headers` it receives, or return a `Headers` object that then replaces them. Returning nothing, or `null` from JavaScript, keeps them. Either way the library sends a copy of the result, taken when the hook returns or, for an `async` hook, when its promise settles, and sets its own headers in the copy, so they never reach an object the hook keeps. A JSON body whose `Content-Type` the hook removes is sent with none. It can be `async`. If it throws, the request fails with `code: "invalid"`, or `cancelled` when your signal was already aborted, as [Error codes](results.md#error-codes) says, and nothing is sent.

Three headers are the library's own: `Wire-Version` from `wireVersion`, `Account-Expect` from `expect` and `Wire-Passive` from `passive`, set after the hook. A request whose own `headers`, or the headers its hook leaves or returns, carry one of them, in any letter case, is `invalid` and nothing is sent.

The request timeout starts after the hook returns, so it does not bound the hook. A hook that can hang, such as a token refresh over the network, needs its own time limit.

## Observing failures

`onError(err, req)` runs once for every failure the instance returns, from the plain, `*Raw` and typed helpers alike. `err` is the `ApiErr` the caller receives, with `code`, `requestId` and `body` already read from the response. `req` holds the request's `method` and its `path` as you passed it, before the `baseUrl` join. It never runs for a success.

Use it for one policy across every call, such as a sign-in redirect on an expired session or failure logging. Check `status` before you act on `code`, as [Results and errors](results.md#error-responses) explains:

```typescript
const api = createFetch({
  onError: (err, req) => {
    if (err.status === 401 && err.code === "session_expired") location.assign("/login");
    else if (err.status >= 500) console.warn(req.method, req.path, err.requestId);
  },
});
```

The hook's return value is ignored, and a throw or a rejected promise cannot replace the result. The library logs it with `console.error`, and the caller still gets its failure. A returned promise is not awaited, so a slow hook does not delay the caller. `err` is the same object the caller receives, so treat it as read-only. A `decode` failure on a 2xx response reaches the hook too, since the caller gets an error.

## Request options

Every helper takes a last `RequestOptions<T>` argument, or `BlobRequestOptions` to read the body with `as: "blob"`. `apiGetTyped` and `apiPostTyped` take `RequestOptions<T>` only. Options are plain data, so give each one as the object's own property. A helper copies them with object spread, which drops an inherited or non-enumerable one. `apiGetTyped` and `apiPostTyped` run their positional decoder and ignore `opts.decoder`. Every other JSON helper, plain or raw, takes its `decoder` in the options, so `apiPut(path, body, { decoder })` validates a PUT's answer as `apiPostTyped` does a POST's. The `apiPost`, `apiPut` and `apiPatch` helpers take the body as their second argument.

| Option | Description |
| --- | --- |
| `body` | Sent as JSON with `Content-Type: application/json`, on any method except GET and HEAD |
| `rawBody` | A pre-encoded `BodyInit`, sent as it is on any method except GET and HEAD. The library adds no `Content-Type`, but `fetch` infers one when the headers have none, such as `text/plain;charset=UTF-8` for a string. Set the type in `headers`. Not allowed with `body` |
| `signal` | Your `AbortSignal`, combined with the timeout |
| `headers` | A plain object or `Headers`, merged before `prepareHeaders`. Read only as the options' own property |
| `decoder` | Validates a 2xx body. See [Decoders](results.md#decoders) |
| `timeoutMs` | Overrides the 30,000 ms default for this request. Must be a finite number from 0 to `Number.MAX_SAFE_INTEGER` |
| `ignoreBody` | Skips reading a 2xx body. `data` is `undefined` and the decoder is not called. Error bodies are still read |
| `as` | `"json"`, the default, or `"blob"`. See [Binary responses](#binary-responses) |
| `redirect` | `"follow"` or `"error"` for this request, over the instance's `redirect`. See [Redirects](#redirects) |
| `expect` | The account hint the page last received, unquoted as `accountHintOf(res.headers)` reads it, `""` when signed out, sent as `Account-Expect` in RFC 9651 String form. A value outside printable ASCII is `invalid`. Read only as the options' own property |
| `passive` | `true` sends `Wire-Passive: ?1` on a GET or HEAD, the mark for a read the page starts on its own, such as a feed's re-read. A server that tracks a person's activity does not count such a read. The library sets it after `prepareHeaders`, like `Account-Expect`, so it is never set in `headers`. On a write, or as a value other than `true`, the request is `invalid` and nothing is sent. Read only as the options' own property |
| `keepalive` | `true` sends the request with `keepalive`, so it still reaches the server after the page closes, such as a last report as it unloads. The body may be at most 64 KiB (65,536 bytes), the browsers' limit: a larger body, a `ReadableStream`, or a value other than `true` is `invalid` and nothing is sent. The browser counts every keepalive body still in flight against the limit, and fails a request past it as `network` with `sent: true` |

```typescript
const controller = new AbortController();
const res = await api.apiGetRaw("/slow", {
  signal: controller.signal,
  timeoutMs: 5_000,
  headers: { "X-Request-Id": crypto.randomUUID() },
});
```

## Binary responses

`as: "blob"` reads a 2xx body as a `Blob` instead of JSON, for an image, a subtitle file or any other body you hand to the browser. The result's `data` is typed `Blob`:

```typescript
const res = await api.apiGetRaw("/posters/42", { as: "blob" });
if (res.ok) img.src = URL.createObjectURL(res.data);
```

The `Blob`'s `type` is the response's `Content-Type`, lowercased, or empty when there is none or it holds a character outside printable ASCII. An empty body and a 204 both give an empty `Blob`. `maxResponseBytes` caps the body as it does for JSON. A non-2xx response is still read as JSON, so its `code` and `body` reach you as with any other request.

The compiler refuses a `decoder` or `ignoreBody` with `as: "blob"`, and a type argument other than `Blob`. From JavaScript, either option with `as: "blob"` is an `invalid` request and is not sent. `apiGetTyped` and `apiPostTyped` always read JSON.

## Redirects

A request follows a redirect unless `redirect` says otherwise. On a 307 or 308 the browser sends the same method and body again to the new location, so a write that meets one reaches a URL the caller never chose. Set `redirect: "error"` on a request, or on the instance for every request, to refuse it:

```typescript
const api = createFetch({ redirect: "error" });
const res = await api.apiPostRaw("/password", { password });
if (!res.ok && res.status === 0 && res.code === "redirect") console.warn("refused a redirect");
```

A refused redirect fails with status 0, code `redirect` and the message `redirect refused`. The browser stops at the 3xx response and never contacts its target. That holds only where the transport and any service worker honour `RequestInit.redirect` `"manual"`. A polyfill that runs on `XMLHttpRequest`, such as `whatwg-fetch`, follows the redirect anyway, and a service worker that controls the page may rebuild the request and follow it. `retryNetwork` does not retry a refused redirect, and an `onError` hook sees it like any other failure.

Only a refusal the library observes stops a retry. A cross-origin redirect whose 3xx response has no `Access-Control-Allow-Origin` header fails as `network`, and a timeout before the 3xx arrives fails as `timeout`. Such a write may have run, so an action resends it on its own only as a keyed replay inside its replay window. A read under `retryNetwork` is sent again to its original URL. The fetch instance never retries on its own. An action with no `retry` makes one automatic attempt per dispatch, and with no `retryable` its error notification has no retry button either. A server effect that must happen at most once needs server-side deduplication or equivalent semantics, as [Retry](lifecycle.md#retry) describes.

The library asks `fetch` for this with `RequestInit.redirect` set to `"manual"`, the mode in which a browser stops at the redirect, so a custom `fetchFn` sees `"manual"` when a request asks for `"error"`. A `fetchFn` that returns the 3xx response itself, as Node's `fetch` does, is refused the same way. A custom `fetchFn` must return the `Response` it got from `fetch`, or that response's `clone()`: the library recognises a stopped redirect by its `type` `"opaqueredirect"` or its 3xx status, and an object it built itself with `ok: false` and `status: 0` reads as a network failure that `retryNetwork` retries. `"follow"` is passed as it is, and with no mode set, `redirect` is left out of the request. Any other mode, such as `"manual"`, is outside the library's contract and is passed to `fetch` unchanged. A value `fetch` does not know makes it throw, and the request fails as `network`.

## The wire version

An instance given `wireVersion` speaks the httpwire wire contract. Every request other than GET and HEAD sends that version as `Wire-Version`, which the library sets after `prepareHeaders`, as [Headers per request](#headers-per-request) says. An answer counts as the API's own only when it carries one `Wire-Version` such as `3.4`, and on a write only when that version serves the instance's: the first number is the same and the second is not lower. So a server at `3.5` is an ordinary answer for a page built for `3.4`. One refusal is read all the same: a 409 with one version of this form and an httpwire error envelope with the code `wire_mismatch`, which httpwire gives before anything has run. Any other answer, such as a sign-in proxy's login page or a gateway's HTML 502, fails with code `unexpected`, its real status and headers, and no `body`, so a write it answered may have run. A read answered under a version that does not serve still succeeds. Each such version is passed once to `onWireChanged`, the cue to reload the page. A throw from it is logged with `console.error`. A refused redirect fails as `redirect` before the version is read.

## Timeouts

Each request has a timeout of `API_TIMEOUT_MS`, 30,000 ms, unless `timeoutMs` sets another. The timeout covers the request on the network, not the `prepareHeaders` hook. When you pass a `signal`, the library combines it with the timeout, and whichever fires first stops the request. Your abort gives `code: "cancelled"` and the timeout gives `code: "timeout"`.

`withTimeout(signal, ms)` is the function that combines them, exported for your own `fetch` calls.

## Runtimes

The library needs `AbortSignal.timeout`, which Chrome 103, Safari 16, Firefox 100 and Node 18 and later have. `withTimeout` combines your signal with the timeout through `AbortSignal.any`, which Chrome 116, Safari 17.4, Firefox 124 and Node 20.3 and later have. On an older runtime it uses its own listeners instead, so your abort cancels the request on every supported runtime.

`@cplieger/reactive/fetch` is TypeScript source and ESM only. Your bundler compiles it, and it needs TypeScript 6 or later. The test suite runs in headless Chromium, against the browser's own `fetch`, `Headers`, `URL` and `AbortSignal`.

## Cookies and credentials

The `credentials` mode is set on a request only when the instance configures one, so an instance without it behaves the same on every runtime. It is passed to a custom `fetchFn` too.

A browser's `fetch` acts on it. Node's built-in `fetch` accepts the field and ignores it, attaching no cookies and raising no error, and a Workers runtime has no cookie store. So with the built-in `fetch` of Node or Workers, a cookie login set up with `credentials: "include"` stops working without an error. Server-rendered code that needs cookie auth can pass the incoming request's cookie in `headers`, or supply a `fetchFn` that manages cookies.
