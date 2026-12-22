# Base URLs and untrusted responses

This page covers what the library guards against when a path or a response comes from someone else, and which settings it reads only from your own object. It is for a developer who builds paths from user input or calls a server they do not control.

## Paths and base URLs

`path` is meant to be relative. With an absolute `baseUrl`, one with a scheme and host, the configured scheme and host always come first:

- An absolute path such as `https://other.example/x` or a protocol-relative path such as `//host/x` is kept as a path segment and cannot change the origin.
- A `..` or `.` segment, including its percent-encoded forms, is encoded so it cannot climb out of the base path. Backslashes and tab, line feed and carriage return characters in the path are encoded too.
- The query string and fragment are sent as written.
- A trailing slash on `baseUrl` and a leading slash on `path` join as one slash.

The protection needs a `baseUrl` with a scheme and host. With an empty or relative `baseUrl`, a protocol-relative path can still reach another origin.

With no `baseUrl`, `path` goes to `fetch()` unchanged. Your code then owns the whole URL, so never pass untrusted input, such as a string from a server, as the whole path.

## Response size cap

`maxResponseBytes` caps the response body, read as JSON or as a `Blob`. It is unset by default, which means no limit, and `Infinity` means the same. With a cap, a response whose `content-length` is over it, or whose streamed body grows past it, is refused instead of buffered. A response with no body, such as a `HEAD` reply advertising the length of the matching `GET`, reads as empty whatever its `content-length`. This guards a server-side caller against a hostile upstream.

A 2xx body over the cap gives `code: "network"` with `status` 0. An error body over the cap is dropped, and `error` falls back to `HTTP <status>`.

`createFetch` throws a `TypeError` for a cap of `NaN`, which is what `Number(process.env.MAX_BYTES)` gives when the variable is unset. A `NaN` cap would never be reached, so the body would be read without a limit while the code looks capped. It throws for a negative cap too, which would refuse every body that is not empty. A cap of 0 accepts only empty bodies.

## Server-controlled fields

`ApiErr.error`, `ApiErr.code` and `ApiErr.body` come from the server on a non-2xx response. Validate `body` before you read a field, and render any text from it with `textContent`, never `innerHTML`.

A server can send a `code` that matches one of the library's own, such as `timeout`. The library's codes carry `status` 0, except `decode`, which carries the 2xx status. A server's code always carries its non-2xx status. So check `status` before you act on `code`.

## Settings objects

The library trusts the code that calls it and the page's own JavaScript realm, a polluted `Object.prototype` included, with one exception. Every setting of `createFetch` or `configureApi` counts only as the config's own enumerable property, and a request's `headers`, `redirect`, `expect` and `passive` count only as its own property, enumerable or not. A polluted `Object.prototype` therefore cannot make the library send a request, or the credentials it carries, to another origin or through another `fetchFn`, add headers to it, change its credentials or redirect mode, or run a `prepareHeaders` hook. Every other request option is read as a plain property.

Settings and configs are plain data: the library copies them, keeping only own enumerable properties, so a non-enumerable setting is dropped. Each `configureApi` call takes its config's values, `prepareHeaders` included, as they are at that call, so a later change to that object changes no setting. The hook is still called as a method of that object, so state it reads through `this` is read when it runs.

The guarantee covers the library's own reads. `configureApi`'s `prepareHeaders` hook receives the original `spec` and the headers the library already merged, and the library sends a copy of the `Headers` object it returns, as `createFetch` does with its own hook. A hook that builds new headers should start from that `headers` argument, as in `(headers) => new Headers(headers)`. A hook that reads the original `spec.headers` itself applies the own-property rule itself: it checks `Object.hasOwn(spec, "headers")` before it reads the field.
