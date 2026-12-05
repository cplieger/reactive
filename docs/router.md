# Routes and the router

This page covers `@cplieger/reactive/router`, for a developer wiring screens to the address bar. The route table and its codecs run anywhere, except `codec.localPath`, which needs a page's `location`; `startRouter` needs a browser.

In 2.6.0-dev, `loadScreen` and the codec set may still change.

## Declaring routes

`defineRoutes(defs)` takes one entry per screen. Each entry has a `path` and, when it needs them, `params`, `query`, `document` and `invalid`:

```typescript
import { codec, defineRoutes, query } from "@cplieger/reactive/router";

const shows = ["all", "unread"] as const;

export const routes = defineRoutes({
  home: { path: "/" },
  messages: {
    path: "/messages/:conversation?",
    params: { conversation: codec.text({ max: 64, pattern: /^[a-z0-9-]+$/ }) },
    query: { show: query(codec.oneOf(shows), "all"), problems: query(codec.flag()) },
    invalid: "drop",
  },
  signIn: { path: "/sign-in", query: { next: query(codec.localPath(), "/") }, document: true },
});

export type Route = Parameters<typeof routes.href>[0];
```

- A path is literal segments and `:name` parameters. Only the last parameter may be optional (`:name?`). Each parameter needs exactly one codec in `params`, and a table it cannot read throws `TypeError`.
- `query(codec)` reads a key as its value or `null`. `query(codec, fallback)` reads an absent or refused key as `fallback`, and `href` leaves a value equal to the fallback out of the address.
- `queryAll(codec)` reads a repeatable key, such as `?status=new&status=grabbed`, as a list of every value the codec takes, without repeats and ordered by formatted value, and an absent key as `[]`. `href` writes one `key=value` per member and nothing for `[]`.
- `document: true` marks a route the browser loads in full, such as a sign-in page served by the server. A link to it, and `router.go`, load it in full after the guards say yes.
- `invalid: "drop"` reads a refused optional parameter as `null`. By default a refused parameter makes the address not-found.

The route values are typed from the table: `{ name: "messages", params: { conversation: string | null }, query: { show: "all" | "unread"; problems: true | null } }`, and `{ name: "not-found", path }` for an address no route answers.

## Codecs

A codec's `parse` returns `undefined` for a value it refuses, and its `format` writes what `parse` reads back.

| Codec | Takes |
| --- | --- |
| `codec.oneOf(values)` | exactly the listed strings |
| `codec.text({ max, pattern })` | a string of at most `max` UTF-16 code units that `pattern` matches. A `g` or `y` flag is ignored |
| `codec.int({ min, max })` | a safe integer in canonical decimal (`7`, `-3`, never `07` or `+7`), within `min` and `max` inclusive |
| `codec.flag()` | `"1"` only, so the field reads `true` or `null` |
| `codec.localPath()` | a path on this page's origin, such as a `next=` value. `//host`, `\\host` and `/\t/host` are refused. Needs a page's `location`: elsewhere it refuses every value |

An app's own codec is any object with `parse` and `format`, such as one that reads a comma list (`kind=pass,grab`) as a set and formats it in one order.

## Reading and writing an address

`routes.parse(pathname, search)` returns `{ route, dropped }` and never throws. `dropped` lists what the table did not take: an unknown query key, a repeated key (or a repeated member of a `queryAll` key) and a refused value, as `key=value` or `key`, and a dropped parameter as `name value`. A path with a malformed escape (`%`, `%zz`, cut UTF-8) is not-found.

`routes.href(route)` returns the canonical address, so `parse(href(r)).route` deep-equals `r`, unless a path parameter's value is the literal a more specific route has in its place (below). It throws `TypeError` for a name the table does not hold.

When more than one route matches a path, a route that reads every parameter outranks one that drops one, and then, at the first segment where the two differ, a literal outranks a parameter, whatever order the table declares them in: `/messages/new` beats `/messages/:id`. `defineRoutes` throws `TypeError`, naming both, for two routes with the same literals in the same places and parameters elsewhere, such as `/agents/:name?` beside `/agents`, because neither outranks the other.

## Starting the router

```typescript
import { leavePage } from "@cplieger/ui/form";
import { effect } from "@cplieger/reactive";
import { startRouter } from "@cplieger/reactive/router";

const life = new AbortController();
const router = startRouter({ routes, confirmLeave: leavePage, signal: life.signal });

effect(() => {
  const { route } = router.current.value;
  const root = render(route); // the app's own screens
  router.shown({ root, title: titleOf(route) });
});
```

- `router.current` is a signal of `{ route, dropped, cause, scroll, focus, hash }`. `cause` is `"load"`, `"push"`, `"replace"` or `"pop"`.
- On load, and on Back or Forward, a non-canonical address is replaced in place by the canonical one, so a refused query value never stays in the address bar. An address no route answers is left as it is.
- `router.go(route, { replace, hash })` pushes the route, or replaces the entry with it. A document route is loaded in full with `location.assign`, or `location.replace` for `replace`, after the same questions, and `current` stays as it is. A move to the current address does nothing. It resolves `false` when a guard refused or the router ended.
- The router takes a plain primary click on a same-origin link to one of its routes, an SVG link or a link inside an open shadow root included. A plain click on another http(s) link (another origin, a document route, a path no route answers) is asked about like a move, then loaded in full; with no guard and no `confirmLeave`, it is left to the browser. The router also leaves to the browser a click with a modifier key or another button, a link with `download` or a `target` other than `_self` (its own or the `<base>` element's), another scheme such as `mailto:`, and a fragment of the current page. It calls `preventDefault()` only on a click it takes, and never stops the click's propagation.
- Aborting `signal` removes every listener and gives `history.scrollRestoration` back its old value, and `go` then resolves `false`.

## Asking before a move

Every move to another page, whether `go`, a link (one leaving the app included), Back or Forward, asks each guard registered with `router.guard(ask, lifetime)` in order, then `confirmLeave`. The first no stops the move. A move to a fragment of the current page asks nothing.

Pass ui's `leavePage` as `confirmLeave`, so a form with unsaved changes asks once. ui's own link guard re-clicks a link after the reader discards, and by then `leavePage` answers yes at once, so each move asks one question. Register a guard for work that is not a form, such as an upload in progress.

A refused Back or Forward returns to the entry the reader left with `history.go`, so no entry is added and Forward still works. A guard that throws rejects `go`; for a link or Back the error goes to `reportError` and the move is not made.

## Focus, title and scroll

Call `router.shown({ root, title })` once the screen for `current` is rendered. It:

- sets `document.title`;
- puts `aria-current="page"` on every same-origin link to the current page, and removes it from the rest;
- on Back, Forward or a reload, gives back the scroll and the focused link the reader left the entry with;
- otherwise moves focus to the fragment's element, or the first heading inside it, and scrolls it into view;
- otherwise, after a move, focuses root's `h1` (or root) and scrolls to the top. On a first load with nothing saved, focus is left alone.

An element that takes no focus gets `tabindex="-1"`. The router writes the reader's scroll and focus into each entry's `history.state`, at most once per 250 ms, because WebKit refuses more than 100 history writes in 10 seconds.

## Dialogs as routes

```typescript
router.bindDialog(
  problemsDialog,
  {
    open: (r) => r.name === "messages" && r.query.problems === true,
    close: (r) => (r.name === "messages" ? { ...r, query: { ...r.query, problems: null } } : r),
  },
  life.signal,
);
```

The dialog is shown with `showModal()` while `open(current)` holds and closed when it stops, so a deep link, a link and Back all drive it. When the reader closes it, the router goes Back if the router pushed the entry from `close(route)`'s address in this tab, and otherwise replaces the entry with `close(route)`. A refused or failed move shows the dialog again. The router writes no dialog markup.

## Loading a screen's code

`router.loadScreen(() => import("./screens/settings.js"))` resolves `{ ok: true, value }` or `{ ok: false, error, reload }`, and never throws. The current screen stays mounted while the load runs, so its draft is kept.

A failed load offers `reload` only when a newer build is deployed: the router fetches its own address with `cache: "no-store"` and a 30-second timeout, and compares that shell's `<meta name="build-id" content="...">` with its own page's. The server's shell must carry that meta, with an id that changes whenever the bundle does. Wire-Version plays no part, because a deploy that changes only the bundle keeps it.

- `reload()` asks each guard with the current address, then `confirmLeave` with no address, because a reload leaves the page whatever the address: ui's `leavePage` then asks every form with unsaved changes. It reloads the page after saving the reader's place, and resolves `false` when refused or the router ended.
- Each address is reloaded at most once per tab, recorded in `sessionStorage`. A load that still fails offers `reload: null`, so the app shows a recoverable error. A later success at that address clears the record.
- With no meta on either side, a failed or timed-out fetch, the router's end or blocked storage, `reload` is `null`.

## Redirects and event streams

A wire row that redirects or opens an event stream names a URL to open, not a screen. Send it with `location.assign`, or with a link whose route is marked `document: true`. The router never shows such a URL as a route: it asks the guards, then loads it in full.

## Unsupported by design

- A path prefix for an app served below `/`.
- Restoring a page from the back-forward cache.
- A check that a path parameter's value is not empty, `.` or `..`. The router drops an empty segment and the browser folds `.` and `..` out of the path, so `href` does not read back. Give those parameters a codec that refuses them, such as `codec.text` with a `pattern`.
