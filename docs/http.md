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
- `prepareHeaders(headers, { spec })` sets headers for each request. It may be async, and a `Headers` object it returns replaces the one it received. Returning nothing, or `null` from JavaScript, keeps it. It is called as a method of the object passed to `configureApi`. A JSON body's `Content-Type` is set before the hook runs, so the headers it leaves or returns are the ones sent, with the library's own added after it: a JSON body whose `Content-Type` the hook removes is sent with none. The library sets `Idempotency-Key`, `Wire-Version`, `Wire-Passive` and `Account-Expect` itself. When a spec's `headers`, or the headers the hook leaves or returns, carry one of them, the dispatch fails with the code `invalid`, keyed or not, and nothing is sent. A spec's is refused before the hook runs. A dispatch calls the hook in force when `dispatch()` was called once, when it builds its request, and again only on an attempt after a build that failed, and every retry and the retry button send the headers it left, keyed or not. A token it reads is the token of that moment: a backend switch or a sign-in since reaches only later dispatches.
- `credentials` is the `RequestInit.credentials` mode, for example `"include"` to send cookies. The browser attaches the cookies it holds when each attempt is sent, so a retry in backoff after a sign-in as another account is sent as that account. A write that must run only as the account its screen was built for carries `expect` in its `RequestSpec`, sent as `Account-Expect`, which the server checks.
- `redirect` is `"follow"` or `"error"`, as on [a fetch instance](requests.md#redirects). A refused redirect fails the dispatch with status 0 and the code `redirect`, which `retryNetwork` does not retry. With `wireVersion` set, every write is sent as `"error"`, so a proxy's redirect can neither carry the body to another handler nor answer a write with a read. A write's error answer that `fetch` reached by following a redirect may have run, whatever its status. With `wireVersion` set, an error answer counts as the API's only when it is a JSON httpwire error envelope. Any other body fails with the code `unexpected`, and `onWireChanged` and `onAuthLost` run once the answer has been read. The mode is set here only: a `redirect` field in the spec an action's `request` callback returns is ignored.
- `fetchFn` replaces `fetch`, for server-side rendering or tests.
- `wireVersion`, `onWireChanged`, `authLostCodes` and `onAuthLost` go to the layer's fetch instance as they are. See [The wire version](requests.md#the-wire-version). An answer not from the API fails the dispatch with its status and the code `unexpected`.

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

For a body that is not JSON, `rawBody` takes a pre-encoded `BodyInit` and sends it as it is, with no JSON encoding. The library adds no `Content-Type` of its own. A string is sent as `text/plain;charset=UTF-8` when the headers have no type. A `URLSearchParams`, `FormData` or `Blob` gets the type it names, a form's boundary included, before the spec's `headers` and `prepareHeaders`, which can replace it. Set the type in `headers`:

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

A write's `noEffect` lists the codes its row answers with no effect, as its generated spec does. It decides whether a failure [may have run](lifecycle.md#writes-that-may-have-run). `preLookup` is deprecated and changes no verdict.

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

`decodeError(info, { spec })` runs on a failure that produced a real HTTP response, except the few the end of this section names. `info` carries `status`, `message`, `code`, the parsed JSON `body` and `headers`, the last three when present. The hook returns one of three values:

- `{ kind: "success", value }` resolves the dispatch as a success, for example a 409 whose body is a meaningful payload, and sends nothing again. A `success` settles the dispatch even after a copy that may have run, so on a keyed write return it only for an answer that shows the write took effect.
- `{ kind: "error", error }` replaces the default error's message, status, code and cause.
- `undefined` keeps the default error.

A return that is none of the three fails the dispatch as a throw does, with the code `bad_decision`. `apiAction` throws a `TypeError` at definition when `decode` or `decodeError` is present and not a function.

On a write, whether the failure [may have run](lifecycle.md#writes-that-may-have-run) is decided before the hook runs. A replacement error can add `mayHaveRun`, `final` or `manualRetry`, never remove them, and a hook that throws fails the dispatch with its error and the same flags. A code that ends the key, such as `account_mismatch`, never reaches the hook, nor does a 409 `action_unresolved` that settles the dispatch waiting, or an aborted request.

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

An enveloped refusal's error has the envelope's `message` as its `message`, and without an envelope the fetch layer's `error` text, such as `HTTP 409`. Either is developer text, kept as the server gave it for a log or the console, and the library never shows it. The person reads the words your notifier gives the notice: the definition's own `error` words, or your table's words for `err.code` ([Notifications](lifecycle.md#notifications)). A raw `requestRaw` result keeps the envelope's text as [`serverMessage`](results.md#error-responses).

A network failure, a timeout, a cancellation or a refused redirect has status 0 and never reaches `decodeError`, so the hook cannot change how `retryNetwork` classifies a failure or how cancellation behaves. `info.body` comes from the server, so check its shape before you read a field.

A wire format beyond these hooks still fits a plain `defineAction`, whose `run()` can do anything.

## Streaming commands

`transportAction` sends a command through a channel you supply, such as a command endpoint whose replies arrive later over server-sent events. Connect the channel once with `configureTransport`:

```typescript
configureTransport(async (cmd, { signal }) => {
  const res = await fetch("/api/commands", { method: "POST", body: JSON.stringify(cmd), signal });
  const body: unknown = await res.json().catch(() => undefined);
  return { ok: res.ok, status: res.status, body };
});

const stop = transportAction({
  name: "session.stop",
  command: (id: string) => ({ type: "stop", id }),
});

const open = transportAction<string, Tab>({
  name: "tabs.open",
  command: (path) => ({ type: "open", path }),
  decode: (body) => tabFrom(body), // checks the body's shape, throws when it is wrong
});
```

- `cmd` always has a `type` field. `command(args)` builds it once per dispatch, and every retry and the retry button send a copy taken then. A command that is not an object with a string `type`, or that sets `idempotency_key` itself, fails the dispatch with the code `invalid`, `final`, and nothing is sent. A command that cannot be copied, holding a function for example, makes every failure of its dispatch final.
- The send function returns `{ ok, status, error?, code?, sent?, body? }`. `ok: false` sends the dispatch to the error branch. A failure with status 0 [may have run](lifecycle.md#writes-that-may-have-run) unless it carries `sent: false`, which the send function returns when it knows the command never left the page, for example before it called `fetch`. A throw from it may have run too, and so does a result that is not an object, which fails with the code `bad_result`.
- `body` is the answer's parsed body, a success's or a failure's. A failure is classified from its `status`, `code`, `sent` and `body` as an `apiAction` failure is from the same answer. That covers whether a body is present, and httpwire's 409 `action_unresolved` facts (`detail.action_id`, `detail.since`, `retry_after_ms`). When the code answers a first copy, those facts give the [waiting outcome](lifecycle.md#a-write-waiting-on-an-earlier-one). `body` comes from the server, so check its shape before you read a field.
- `noEffect` lists the codes the server answers when the command ran nothing. While no earlier copy may have run, a failure `noEffect` lists is rolled back and retried under `retry` and `retryable`, except on a keyed command with `replay`, where only the retry button resends a refusal. While no earlier copy may have run, a failure outside `noEffect` follows [the plain rule](lifecycle.md#writes-that-may-have-run): a 4xx ran nothing and a 5xx, with a code or without, may have run. After a copy that may have run, every failure keeps the command may-have-run and nothing is rolled back, a listed code and a 409 `action_unresolved` included. A transport's answer does not show that no copy under the key ran. `preLookup` is deprecated: it changes no verdict, and a list that is not strings still throws. No list overrides the codes that rule says may have run, such as `upload_over_cap`, `outcome_unknown`, `idempotency_in_flight`, `idempotency_key_reused` and `idempotency_credential_changed`. A status cannot be listed, since a gateway's 5xx can follow the write: a server whose 5xx ran nothing answers it with a code. `transportAction` reads every server by these rules. An httpwire endpoint is called through `apiAction` with `wireVersion`, or `clientRequest`, which check its answers. `transportAction` throws a `TypeError` for a list that is not an array of strings.
- A dispatch sends through the send function configured when `dispatch()` was called, its retries and retry button included, and each send gets its own copy of the command. A result the send function returns as a timeout or cancellation lands still read by its own status and code. A result with a status and no code that an abort cut short may have run. A status-0 `invalid` result or a code that ends the key is final.
- `replay: { windowMs }` is the server's replay window for a keyed command, as [Idempotency keys](lifecycle.md#idempotency-keys) says. `transportAction` throws a `TypeError` unless it is a positive integer.
- `decode(body, { status })` runs on a successful send, as a method of the definition, and its return is the action's result. It may be async. A throw fails the dispatch with its message and `mayHaveRun`, since the server answered success: no rollback. Without `decode` the result is `void`. Give the result type beside the args (`transportAction<Args, Result>`), or no type argument at all, so it is inferred from `decode`. A result type without `decode` does not compile, nor does `transportAction<Args>` with a `decode` that returns a value. A `decode` that only checks the body and returns nothing does.
- `decodeError(info)` runs, as a method of the definition, on a failure with a real answer, after the failure is classified, with `info` holding the result's own `status`, `error`, `code` and `body`. It returns `{ kind: "success", value }` to resolve the dispatch, for a refusal that is an answer, `{ kind: "error", error }` to replace the error, or `undefined` to keep it, as on [`apiAction`](#decoding-responses). A replacement or a throw keeps the classified `mayHaveRun`, `final` and `manualRetry`, adding never removing. A `success` settles the dispatch even after a copy that may have run, so on a keyed command return it only for an answer that shows the write took effect. A status not above 0, an aborted send, a code that ends the key and a 409 `action_unresolved` that settles the dispatch waiting never reach it.
- `transportAction` throws a `TypeError` at definition when `decode` or `decodeError` is present and not a function.
- A wrapper types its definition with the exported `TransportActionDefinition<TArgs, TResult, TOp>` and passes `{ ...def, command }`. A wrapper that destructures the rest out of the definition needs a cast.
- `configureTransport` is needed only when you use `transportAction`. Without it, a `transportAction` dispatch fails with the code `transport_not_configured`.

## Writes that are more than one request

A `defineAction` `run()` is your code, so the library cannot tell whether its failed write may have run. A write that makes more than one request, or streams one, states it on the error it throws, by these two rules.

### More than one request

Send each request as a child builder action (`apiAction` or `transportAction`) with `error: false`, dispatched with the parent's `signal`. A child has run when it succeeded, or when it failed or was cancelled with `mayHaveRun`. A child that succeeded is a write that landed, so once any child has run, the parent's failure carries `mayHaveRun: true`: its `rollback` then keeps the optimistic state, as [Writes that may have run](lifecycle.md#writes-that-may-have-run) requires, and neither an automatic retry nor a retry button resends the children that landed. A `waiting` child ran nothing. A sequential parent rebuilds a child's failure field by field, keeping its message, `status`, `code`, `cause`, `final` and `manualRetry`, and its `mayHaveRun` while no earlier child has run. Once one has, the rebuild sets `mayHaveRun: true`. Either kind checks its own signal first, since a child whose dispatch the parent's signal stopped ends `cancelled`:

```ts
const ran = (o: ActionOutcome<unknown>): boolean =>
  o.status === "success" ||
  (o.status === "error" && o.error.mayHaveRun === true) ||
  (o.status === "cancelled" && o.mayHaveRun === true);

// Fan-out: every request in flight together.
const outcomes = await Promise.all(names.map((n) => remove.dispatch(n, { signal }).outcome));
if (signal.aborted) {
  throw new ActionError("cancelled", { code: "cancelled", mayHaveRun: outcomes.some(ran) });
}
const failed = outcomes.filter((o) => o.status !== "success");
if (failed.length > 0) {
  throw new ActionError(`${failed.length} of ${outcomes.length} failed`, {
    code: "partial",
    mayHaveRun: outcomes.some(ran),
  });
}

// Sequential: each request after the one before it succeeded.
const done: ActionOutcome<unknown>[] = [];
for (const step of steps) {
  const o = await step.dispatch(args, { signal }).outcome;
  if (o.status === "success") {
    done.push(o);
    continue;
  }
  const before = done.some(ran);
  if (signal.aborted) {
    throw new ActionError("cancelled", { code: "cancelled", mayHaveRun: before || ran(o) });
  }
  const e: ActionErrorLike =
    o.status === "error"
      ? o.error
      : {
          message: o.status,
          code: o.status === "waiting" ? "action_unresolved" : "cancelled",
          mayHaveRun: ran(o),
        };
  throw new ActionError(e.message, {
    ...(e.status !== undefined && { status: e.status }),
    ...(e.code !== undefined && { code: e.code }),
    ...(e.cause !== undefined && { cause: e.cause }),
    final: e.final === true,
    manualRetry: e.manualRetry === true,
    mayHaveRun: before || e.mayHaveRun === true,
  });
}
```

- A parent never carries a child's `replayUntil`. The parent's retry runs every child again under new keys, so its failure must be final once a child may have run, and the rebuild never copies the window. Do not rethrow `o.error` or spread it into the parent's error.
- The parent words every abort of its signal `cancelled` and never reads the reason. When its own definition `timeout` fired, the dispatch ends it `{ status: "error", error: { code: "timeout", status: 0, mayHaveRun } }`. When `handle.abort()`, `cancel()` or the dispatch signal stopped it, the outcome is `{ status: "cancelled", mayHaveRun: true }` once a child may have run.

### A streamed request or response

The `run()` states what it knows, by the first of these that applies:

1. A throw before the request was handed to `fetch` or the XHR carries no flag.
2. An answer that reports what landed, as a batch the server writes in part and does not roll back, decides alone, whatever its status: `mayHaveRun: true` when the report names anything, no flag when it names nothing.
3. An answer the server gives before it starts the effect carries no flag. On an httpwire API that is a code in the row's `noEffect`. On a plain API it is a 4xx from a handler that refuses before it writes. A handler that can refuse after it has written part must report what landed, and rule 2 decides.
4. Every other failure carries `mayHaveRun: true`: no answer, a 5xx, a stream cut short or ended without its final verdict, or an abort after the send.

A hand-written `run()` is never replayed automatically, so a keyed one that sets `mayHaveRun` without `replayUntil` is `final`.
