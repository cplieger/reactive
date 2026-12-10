# HTTP and streaming actions

This page covers `apiAction` and `transportAction`, for developers who connect actions to an HTTP API or to a streaming command channel.

## Configuring the HTTP layer

`configureApi` sets up the HTTP layer every `apiAction` uses. Call it once at startup. A later call replaces the whole configuration instead of merging into it, for dispatches made after it. It reads each setting once, at that call, so a later change to the object passed changes no setting. A dispatch keeps the fetch layer and `prepareHeaders` in force when `dispatch()` was called, through its scope queue, its `optimistic` callback, its registry listeners and every retry. Without it, `apiAction` uses the global `fetch` with the paths as written.

```typescript
import { configureApi } from "@cplieger/reactive/actions";

configureApi({
  baseUrl: "https://api.example.com/v1",
  credentials: "include",
  prepareHeaders: (headers, { spec }) => {
    headers.set("Authorization", `Bearer ${getToken()}`);
    headers.set("X-CSRF-Token", getCsrfToken());
  },
});
```

The options follow [RTK Query's `fetchBaseQuery`](https://redux.js.org/toolkit/rtk-query/api/fetchBaseQuery):

- `baseUrl` goes before every `RequestSpec.path`. It and every other setting count only as the config's own properties, as [Settings objects](security-model.md#settings-objects) explains.
- `prepareHeaders(headers, { spec })` sets headers for each request. It may be async, and a `Headers` object it returns replaces the one it received. It is called as a method of the object passed to `configureApi`. A JSON body's `Content-Type` is set before the hook runs, so the headers it leaves or returns are the ones sent: a JSON body whose `Content-Type` the hook removes is sent with none. A dispatch calls the hook in force when `dispatch()` was called, once, when it builds its request, and every retry and the retry button send the headers it left, keyed or not. A token it reads is the token of that moment: a backend switch or a sign-in since reaches only later dispatches.
- `credentials` is the `RequestInit.credentials` mode, for example `"include"` to send cookies. The browser attaches the cookies it holds when each attempt is sent, so a retry in backoff after a sign-in as another account is sent as that account. A write that must run only as the account its screen was built for carries `expect` in its `RequestSpec`, sent as `Account-Expect`, which the server checks.
- `redirect` is `"follow"` or `"error"`, as on [a fetch instance](requests.md#redirects). A refused redirect fails the dispatch with status 0 and the code `redirect`, which `retryNetwork` does not retry. With `wireVersion` set, every write is sent as `"error"`, so a proxy's redirect can neither carry the body to another handler nor answer a write with a read. A write's error answer that `fetch` reached by following a redirect may have run, whatever its status. With `wireVersion` set, an error answer counts as the API's only when it is a JSON httpwire error envelope; any other body fails with the code `unexpected`, and `onWireChanged` and `onAuthLost` run once the answer has been read. The mode is set here only: a `redirect` field in the spec an action's `request` callback returns is ignored.
- `fetchFn` replaces `fetch`, for server-side rendering or tests.
- `wireVersion`, `onWireChanged`, `authLostCodes` and `onAuthLost` go to the layer's fetch instance as they are; see [The wire version](requests.md#the-wire-version). An answer not from the API fails the dispatch with its status and the code `unexpected`.

Each request has a 30-second limit, `API_TIMEOUT_MS` from `@cplieger/reactive/fetch`.

## Request paths

Write `RequestSpec.path` as a relative path.

- With `baseUrl` set, the configured scheme and host always come first. An absolute path such as `https://...` or a protocol-relative path such as `//host` stays a path segment and cannot change the origin.
- With `baseUrl` unset, `path` goes to `fetch()` unchanged. The caller owns the full URL, so never pass untrusted input, such as a string from the server, as the whole path.

## Request bodies and headers

`body` is sent as JSON with `Content-Type: application/json`. `headers` on a request adds headers for that request only:

```typescript
const createItem = apiAction({
  name: "items.create",
  request: (item) => ({
    method: "POST",
    path: "/items",
    body: item,
    headers: { "X-Request-Id": crypto.randomUUID() },
  }),
});
```

For a body that is not JSON, `rawBody` takes a pre-encoded `BodyInit` and sends it as it is, with no JSON encoding. The library adds no `Content-Type` for it, but `fetch` infers one when the headers have none: `text/plain;charset=UTF-8` for a string, the form type for `URLSearchParams` or `FormData`, and a `Blob`'s own type. Set the type in `headers`:

```typescript
const saveConfig = apiAction<string, unknown>({
  name: "config.save",
  request: (yaml) => ({
    method: "PUT",
    path: "/api/config",
    rawBody: yaml,
    headers: { "Content-Type": "text/yaml" },
  }),
});
```

`body` and `rawBody` are mutually exclusive: a spec with both fails the dispatch with the code `invalid` before `prepareHeaders` runs, and nothing is sent. A `GET` or `HEAD` request carries neither. `rawBody` is copied when the request is built, before `prepareHeaders` runs, so a later change to the buffer, form or parameters passed changes no send. A `FormData` is encoded once then, and every send carries the same bytes under the same multipart `Content-Type`. A relative path is resolved against the page's base URL once, so a resend goes to the same URL after navigation. A `ReadableStream` fails the dispatch with the code `invalid`, as a stream can be sent only once.

A write's `noEffect` and `preLookup` list the codes its row answers with no effect, and those answered before the key lookup, as its generated spec does. They decide whether a failure [may have run](lifecycle.md#writes-that-may-have-run).

## Decoding responses

By default, any 2xx response is a success and its parsed body is the result, and any failure becomes an `ActionError`. Two optional hooks change that for servers with their own envelopes.

`decode(data, { status, spec })` runs on every 2xx response and returns the result. A throw sends the dispatch to the error branch, with the error notification and an error entry in the action log. On a read, `rollback` runs. On a write, the server answered success, so the write [may have run](lifecycle.md#writes-that-may-have-run): no rollback, and no automatic retry unless the write is keyed with `replay` and `retryable` allows it. Use it for a server that answers HTTP 200 for failures too:

```typescript
const stage = apiAction<{ repo: string }, { output?: string }>({
  name: "git.stage",
  request: (args) => ({ method: "POST", path: "/api/git/stage", body: args }),
  // The server replies HTTP 200 for both outcomes, and a non-empty
  // `error` field is the failure signal.
  decode: (data) => {
    if (hasErrorString(data) && data.error !== "") {
      throw new ActionError(data.error, { code: "git" });
    }
    return data as { output?: string };
  },
});
```

`decodeError(info, { spec })` runs on every failure that produced a real HTTP response. `info` carries `status`, `message`, `code`, the parsed JSON `body` and `headers`, the last three when present. The hook returns one of three values:

- `{ kind: "success", value }` resolves the dispatch as a success, for example a 409 whose body is a meaningful payload. It does so for a write that may have run too, and sends nothing again.
- `{ kind: "error", error }` replaces the default error's message, status, code and cause.
- `undefined` keeps the default error.

On a write, whether the failure [may have run](lifecycle.md#writes-that-may-have-run) is decided before the hook runs. A replacement error can add `mayHaveRun`, `final` or `manualRetry`, never remove them, and a hook that throws fails the dispatch with its error and the same flags. A code that ends the key, such as `idempotency_record_expired`, never reaches the hook.

```typescript
const deleteTool = apiAction<{ name: string }, DeleteToolResult>({
  name: "tools.delete",
  request: ({ name }) => ({ method: "DELETE", path: `/api/tools/${name}` }),
  error: false, // a 409 is a normal flow here, handled by the caller
  decodeError: (info) =>
    info.status === 409
      ? { kind: "success", value: (info.body ?? {}) as DeleteToolResult }
      : undefined,
});
```

An error envelope's `message` is the server's text for a developer, kept on the fetch layer's [`serverMessage`](results.md#error-responses) and never shown. The default error of an enveloped refusal says `The server refused the request`, so its notification reads `Delete failed: The server refused the request`. To show the app's own words for a code, return them from `decodeError` as `{ kind: "error", error: { message, code } }`, or from an `error` function that reads `err.code`. In `decodeError`, the envelope's developer text is `info.body.message`, and a raw `requestRaw` result has it as `serverMessage`, for a log or the console.

A network failure, a timeout, a cancellation or a refused redirect has status 0 and never reaches `decodeError`, so the hook cannot change how `retryNetwork` classifies a failure or how cancellation behaves. `info.body` comes from the server, so check its shape before you read a field.

A wire format beyond these hooks still fits a plain `defineAction`, whose `run()` can do anything.

## Streaming commands

`transportAction` sends a command through a channel you supply, such as a command endpoint whose replies arrive later over server-sent events. Connect the channel once with `configureTransport`:

```typescript
configureTransport(async (cmd, { signal }) => {
  const res = await fetch("/api/commands", { method: "POST", body: JSON.stringify(cmd), signal });
  return { ok: res.ok, status: res.status };
});

const stop = transportAction({
  name: "session.stop",
  command: (id: string) => ({ type: "stop", id }),
});
```

- `cmd` always has a `type` field. `command(args)` builds it once per dispatch, and every retry and the retry button send a copy taken then. A command that cannot be copied, holding a function for example, makes every failure of its dispatch final.
- The send function returns `{ ok, status, error?, code?, sent? }`. `ok: false` sends the dispatch to the error branch. A failure with status 0 [may have run](lifecycle.md#writes-that-may-have-run) unless it carries `sent: false`, which the send function returns when it knows the command never left the page, for example before it called `fetch`. A throw from it may have run too.
- With no lists, a 4xx is a refusal that ran nothing and a 5xx may have run. A command to an httpwire server must pass its row's lists on the definition, `noEffect` and `preLookup`, since an httpwire handler's 4xx can follow an effect; its failures are then read as an httpwire write's, and unless the command is keyed with `replay`, only the retry button resends one, as on an httpwire `apiAction`. `transportAction` throws a `TypeError` for a list that is not an array of strings.
- A dispatch sends through the send function configured when `dispatch()` was called, its retries and retry button included, and each send gets its own copy of the command. A result the send function returns as a timeout or cancellation lands still read by its own status and code; a result with a status and no code that an abort cut short may have run. A status-0 `invalid` result or a code that ends the key is final.
- `replay: { windowMs }` is the server's replay window for a keyed command, as [Idempotency keys](lifecycle.md#idempotency-keys) says. `transportAction` throws a `TypeError` unless it is a positive integer.
- The action's result is `void`, because any reply arrives later through your own channel.
- `configureTransport` is needed only when you use `transportAction`. Without it, a `transportAction` dispatch fails with the code `transport_not_configured`.
