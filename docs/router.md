# Routes and the router

This page covers `@cplieger/reactive/router`, for a developer wiring screens to the address bar. The route table and its codecs run in any ES2024 runtime, Node 20 and later included. `startRouter` needs a browser with the Navigation API and `URL.parse`, which Chrome 126, Safari 26.2, Firefox 147 and later have.

## Declaring routes

`defineRoutes(defs)` takes one entry per screen. Each entry has a `path` and, when it needs them, `params`, `query`, `document` and `invalid`:

```typescript
import { codec, defineRoutes, query } from "@cplieger/reactive/router";

const shows = ["all", "unread"] as const;

export const routes = defineRoutes({
  home: { path: "/" },
  messages: {
    path: "/messages/:conversation?",
    params: { conversation: codec.text({ maxBytes: 64, pattern: /^[a-z0-9-]+$/ }) },
    query: { show: query(codec.oneOf(shows), "all"), problems: query(codec.flag()) },
    invalid: "drop",
  },
  signIn: { path: "/sign-in", query: { next: query(codec.localPath(), "/") }, document: true },
});

export type Route = Parameters<typeof routes.href>[0];
```

- A path is literal segments and `:name` parameters. Only a parameter in the last segment may be optional (`:name?`) or trailing (`:name*`). A trailing parameter takes one or more segments, and its codec reads them joined by `/`, so `/threads/:path*` reads `/threads/workspace/grelot/sub` as `workspace/grelot/sub`, and `href` escapes each segment alone. Each parameter needs exactly one codec in `params`. A table it cannot read throws `TypeError`, as does a `.` or `..` literal, or a lone surrogate in a path or a query key.
- `query(codec)` reads a key as its value or `null`. `query(codec, fallback)` reads an absent or refused key as `fallback`, and `href` leaves a value equal to the fallback out of the address.
- `queryAll(codec)` reads a repeatable key, such as `?status=new&status=grabbed`, as a list of every value the codec takes, without repeats and ordered by formatted value, and an absent key as `[]`. `href` writes one `key=value` per member and nothing for `[]`.
- `queryAll(codec, { ordered: true })` reads every occurrence the codec takes in the order the address sends them, repeats included, as httpwire reads a repeated query parameter. An occurrence the codec refuses is dropped and listed in `dropped`, where httpwire refuses the request. `href` writes the list in its own order.
- `document: true` marks a route the browser loads in full, such as a sign-in page served by the server. After the guards say yes, a link to it loads the link's own address in full, and `router.go` loads the route's `href`.
- `invalid: "drop"` reads a refused optional parameter as `null`. By default a refused parameter makes the address not-found.

The route values are typed from the table: `{ name: "messages", params: { conversation: string | null }, query: { show: "all" | "unread"; problems: true | null } }`, and `{ name: "not-found", path, search }` for an address no route answers, holding its pathname and its query (with its `?`, or `""`) as read.

## Codecs

A codec's `parse` returns `undefined` for a value it refuses, and its `format` writes what `parse` reads back. A codec that throws reads as refusing the value.

| Codec | Takes |
| --- | --- |
| `codec.oneOf(values)` | exactly the listed strings |
| `codec.text({ minBytes, maxBytes, pattern })` | a string of `minBytes` to `maxBytes` UTF-8 bytes inclusive, as httpwire's server counts them, that `pattern` matches. A `g` or `y` flag is ignored |
| `codec.int({ min, max })` | a safe integer in canonical decimal (`7`, `-3`, never `07` or `+7`), within `min` and `max` inclusive |
| `codec.bool()` | `"true"` or `"false"` exactly, as httpwire's server reads a boolean |
| `codec.flag()` | `"1"` only, so the field reads `true` or `null` |
| `codec.localPath()` | a root-relative path, such as a `next=` value, so it stays on the page's origin. `//host`, `\\host`, `/\t/host`, a backslash and a control character anywhere are refused |

Every codec in the table refuses a string with a lone surrogate, which has no UTF-8 form, so no address carries it.

An app's own codec is any object with `parse` and `format`, such as one that reads a comma list (`kind=pass,grab`) as a set and formats it in one order.

`codec.text`'s byte bounds, `codec.int`, `codec.bool` and `codec.oneOf` read a value by the same rules as httpwire's binder. The router reads the rest of the query more leniently than the binder in four places:

- A malformed escape such as `%zz`, cut UTF-8 such as `%FF`, or a `;` reaches the codec, where the server refuses the whole request.
- A repeated `query` key keeps the first value its codec takes, where the server refuses the repeat.
- A `queryAll` set orders its members by UTF-16 code units, where the server orders them by UTF-8 bytes. So U+10000 comes before U+E000 in the router and after it on the server.
- A bound on how many values a list holds is the server's alone.

## Reading and writing an address

`routes.parse(pathname, search)` returns `{ route, dropped }` and never throws. `dropped` lists what the table did not take: an unknown query key, a repeated key (or a repeated member of a `queryAll` key without `ordered`) and a refused value, as `key=value` or `key`, and a dropped parameter as `name value`. A path with a malformed escape (`%`, `%zz`, cut UTF-8) is not-found.

`routes.href(route)` returns the canonical address, a root-relative path that never names another origin. For a canonical route value, `parse(href(r)).route` deep-equals `r`, unless a path parameter's value is the literal a more specific route has in its place (below). A not-found route is written back as its path and query, with a leading `//` or `/\` folded to `/`.

A `queryAll` set is canonical without repeats and in formatted order: `href` writes `status: ["unknown", "grabbed", "unknown"]` as `?status=grabbed&status=unknown`, which reads back as `["grabbed", "unknown"]`. An `ordered` list is canonical as it stands.

`href` throws `TypeError` for a name the table does not hold. It also throws for a parameter that writes an empty, `.` or `..` segment, since the browser would drop or fold it. `parse` never reads such a segment as a parameter. `href` also throws for a written value, or a not-found path or query, that holds a lone surrogate, since an address cannot carry one.

When more than one route matches a path, a route that reads every parameter outranks one that drops one, and then, at the first segment where the two differ, a literal outranks a parameter, which outranks a trailing one, whatever order the table declares them in: `/messages/new` beats `/messages/:id`. `defineRoutes` throws `TypeError`, naming both, for two routes with the same literals in the same places and parameters of the same kind elsewhere, such as `/agents/:name?` beside `/agents`, because neither outranks the other.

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

- `router.current` is a signal of `{ route, dropped, cause, scroll, focus, hash }`. `cause` is `"load"`, `"push"`, `"replace"` or `"pop"`. `scroll` is the window's `{ x, y }` when the reader left the entry, or `null`. `hash` is spelt as the browser keeps it, so `#a b` reads `#a%20b`, and a clicked link's `dropped` lists what its address carried.
- On load, and on Back or Forward, a non-canonical address is replaced in place by the canonical one, so a refused query value never stays in the address bar. The canonical address can read as a more specific route than the one the old address matched: that route is the one `current` holds, the address written is its own canonical address, and `dropped` lists what either route refused. When that route is a document route, it is loaded in full with `location.replace`. An address no route answers keeps its path and query, with a leading `//` folded to `/`.
- `router.go(route, { replace, hash })` pushes the route, or replaces the entry with it. A document route is loaded in full with `location.assign`, or `location.replace` for `replace`, after the same questions, and `current` stays as it is. A move to the current address does nothing. It resolves `false` when a guard refused, a newer move or a Back or Forward came while it was asked about, a Back or Forward question was waiting, a `navigate` listener cancelled the history write, or the router ended. It rejects with a guard's error or a history write that throws. Every address the router writes or loads is built on the page's origin, whatever a `<base>` element names, and `go` rejects with `TypeError` for a route table whose `href` leaves it.
- The router takes a plain primary click on a same-origin link to one of its routes: the nearest link on the click's composed path, so an icon slotted into a shadow root's link counts, an SVG link with `href` or `xlink:href` included. A plain click on another http(s) link (another origin, a document route, a path no route answers, a link with `ping`, an `img ismap` inside a link) is asked about like a move, then clicked again so the browser follows it with the link's referrer policy and ping. A press on an `img ismap` is asked about, then followed at the link's address with `?x,y` appended, the pressed point as HTML's following writes it, through a hidden link carrying the original's `rel`, `referrerpolicy`, `target` and `ping`, because Firefox follows no dispatched click on an image map. With no guard and no `confirmLeave`, it is left to the browser. The router also leaves to the browser a click with a modifier key or another button, a click on a checkbox or radio inside a link, a link with `download`, another scheme such as `mailto:`, a fragment of the current page, and a link that opens in another window. A link's window follows its own `target`, else the `<base>` element's. `_self` in any frame, `_parent` and `_top` on a top-level page, and the window's own `name` without `rel="noopener"` or `noreferrer` are this window, the keywords in any case and a name only as spelt. A target with a tab or newline and a `<` is `_blank`. A target that engines resolve differently is left to the browser too: an empty `target` under a `<base>` element naming another window, an SVG link with `xlink:show`, or an SVG link without its own target under such a `<base>`. It calls `preventDefault()` only on a click it takes, asks about or drops while a Back or Forward question waits, and never stops the click's propagation.
- Aborting `signal` removes every listener and gives `history.scrollRestoration` back its old value, and `go` then resolves `false`.
- One router runs on a document at a time, whichever copy of the module starts it. `startRouter` throws while another router's `signal` has not aborted, so an app that remounts aborts the first router's signal before it starts the next.

## Asking before a move

Every move to another page, whether `go`, a link (one leaving the app included), Back or Forward, asks each guard registered with `router.guard(ask, lifetime)` in order, then `confirmLeave`. The first no stops the move. A move to a fragment of the current page asks nothing.

Pass ui's `leavePage` as `confirmLeave`, so a form with unsaved changes asks once. `confirmLeave(to, signal)` gets the move's `AbortSignal`, which aborts when the move is abandoned before the answer, by a newer move, a further Back or Forward, the router ending, or the end of a dialog binding whose close replaces the entry, so the question can be dismissed with nothing discarded. This needs a ui whose `leavePage` reads the signal. One that does not leaves its question open, and a later answer can still discard the form. While a router with `confirmLeave` runs, `<html>` carries `data-router-links`, which tells a link guard to leave link clicks to the router, so a guard's no comes before `leavePage` discards anything. This needs a ui whose link guard reads the mark: one that does not asks `leavePage` about a link first, so a form can be discarded before a guard refuses. Register a guard for work that is not a form, such as an upload in progress. Both marks, `data-router-links` and `data-router-dialog`, are the router's to write: each holds its writer's token as its value, only that writer removes it, and one the page wrote is left in place.

One move is decided at a time. A newer `go` or link makes an older one's answer `false`, so an approval that comes late never moves the reader away from a newer screen. While a Back or Forward question waits, `go` resolves `false` and a link click is dropped, so nothing writes history before that answer. A further Back or Forward abandons the question: one to another entry is asked about at once, and one back to the shown entry ends it with nothing to ask. A guard whose lifetime ends before its turn is skipped, and a question still waiting when the router ends counts as no.

A refused Back or Forward returns to the entry the reader left, so no entry is added and Forward still works. The router returns with `navigation.traverseTo` to that entry's key, so entries a widget or an iframe added in between are crossed too, and a fragment the browser replaced in place counts as the same entry. Back from an entry a widget pushed onto the router's entry is a `pop` with that entry's saved place. If the return does not land on the entry (the entry is gone, or the page cancelled the travel), the next Back or Forward is asked about as usual. A guard that throws rejects `go`. For a link or Back the error goes to `reportError` and the move is not made.

A guard cannot answer for a move the router never sees: Back out of the app's first entry, a reload, closing the tab. For those, pass `pending`: `router.guard(ask, lifetime, { pending: () => uploading })`. While any guard's `pending()` returns `true`, the router asks for the browser's own leave prompt on `beforeunload`, except for a load its guards have just approved. The browser chooses the prompt's wording, and may show it only once the reader has interacted with the page.

## Focus, title and scroll

Call `router.shown({ root, title })` once the screen for `current` is rendered. It:

- sets `document.title`
- puts `aria-current="page"` on every same-origin link to the current page, and removes it from the rest
- on Back, Forward or a reload, gives back the scroll and the focused link the reader left the entry with
- otherwise moves focus to the fragment's element, or the first heading inside it, and scrolls it into view
- otherwise, after a move, focuses root's `h1` (or root) and scrolls to the top. On a first load with nothing saved, focus is left alone.

Pass `inPlace: true` when the screen was updated where it stands, such as a filter moved with `router.go(route, { replace: true })`: the title and `aria-current` are set, focus and scroll stay where they are, and on Back or Forward only the saved scroll and focused link come back.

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

The dialog is shown with `showModal()` while `open(current)` holds and closed when it stops, so a deep link, a link and Back all drive it. Its opener is a link or a `go` to the dialog's route, never a `command="show-modal"` button. It carries `data-router-dialog` only while its route has it open, from the router's `showModal()` until the dialog starts closing. A dialog opened another way is not the router's: its close is left to its opener and ui, unasked by the router, and it belongs to the screen that opened it, whose teardown closes it when a move unmounts that screen. Binding a dialog already open while `open(current)` does not hold leaves it open and unmarked, so a draft in it is never closed unasked. One already open on a route that opens it is the router's from then on, and stays modeless if `show()` or the `open` attribute opened it. A dialog has one binding at a time: `bindDialog` throws while an earlier binding's lifetime has not aborted.

The reader's close request (Escape, a press outside a `closedby="any"` dialog, a close command) is held: the dialog stays open while the guards and then `confirmLeave` are asked, so a guard's no keeps it open with its form as it was. A close that goes Back travels first and is then asked about, as any Back is. This needs a ui whose dialog guard leaves a marked dialog's close to the router. One that does not asks `leavePage` first and can discard the form before a guard refuses. A request another listener already prevented, such as a held dialog's, is left alone. A close nothing can hold (a form's submit, `dialog.close()`, or a second Escape with no interaction between) shows the dialog again, with its form as it was, and is then asked about the same way. The router closes it by going Back by key to the entry before, past entries an iframe added since, if the router pushed the entry from `close(route)`'s address in this tab and that entry still holds the address. Otherwise, on a yes, it replaces the entry with `close(route)`. A refused or failed move, or a Back the browser does not make, leaves the dialog open for the reader to close again. A routed close never passes on a value: `requestClose(value)` and a close command with a value end in `dialog.close()`, so `returnValue` keeps its previous value. If the binding ends while a close that replaces the entry is asked about, the question is abandoned and nothing moves. A Back already made is decided without it. Apart from its mark, the router writes no dialog markup.

## Redirects and event streams

A wire row that redirects or opens an event stream names a URL to open, not a screen. Send it with `location.assign`, or with a link whose route is marked `document: true`. The router never shows such a URL as a route. It asks the guards about the link, then loads it in full. It never sees `location.assign`, which only a guard's `pending` covers.

## Unsupported by design

- A path prefix for an app served below `/`.
- Restoring a page from the back-forward cache.
- Loading a screen's code lazily, and offering a reload when a newer build is deployed. No app has a lazy screen yet.
