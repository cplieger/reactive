# Building and updating the DOM

This page describes `@cplieger/reactive/dom`: `el`, `reconcile`, `bindList`, `patch`, `trackHandler`, the keyed reorder's `steady` and `focusedChild`, and a button's async cycle `withAsyncFeedback` with its `ASYNC_TIMING`. It is for a developer rendering with them who needs to know which elements are kept, which are copied and which are replaced, and how a button shows work in progress.

## What needs a DOM

Only `el`, `bindList`, `reconcile`, `patch`, `trackHandler`, `focusedChild` and `withAsyncFeedback` need a DOM. `steady`, `ASYNC_TIMING`, the engine and the state functions do not: `signal`, `effect`, `computed`, `batch`, `untracked`, `createRoot`, `runWithOwner`, `resource`, `createStore`, `SignalMap`, `createCollection` and `createBus`. Nothing touches the DOM when `@cplieger/reactive/signal`, `@cplieger/reactive/dom` or the package root is imported. So importing it under Node, Deno, Bun or Workers succeeds, and only the DOM functions throw when called there.

## Building elements with el

`el(tag, attrs?, ...children)` creates an element without parsing HTML, so it works under a strict Content Security Policy. `el` builds the elements, and `reconcile` and `patch` put them on the page.

Each attribute key is applied one of four ways:

- `className` sets the `class`.
- A key starting with `on` sets the handler property and registers it with `trackHandler`, so `patch` keeps handlers in step across re-renders.
- `hidden`, `disabled`, `checked`, `indeterminate`, `selected`, `multiple`, `readOnly`, `required`, `open`, `default`, `value`, `colSpan`, `rowSpan`, `tabIndex` and `htmlFor` are set as properties.
- Every other key, `data-*`, `aria-*`, `style` and `id` included, is set with `setAttribute`.

String children become text nodes and are never parsed as HTML. A `null` or `undefined` attribute or child is skipped.

Text goes in the children, never in the attributes. A key such as `textContent` or `innerText` is not on the property list. So `el("span", { textContent: "i" })` type-checks, sets an attribute named `textcontent` and leaves the span empty, with no error. Write `el("span", null, "i")` instead.

## Rendering a keyed list with reconcile

`reconcile(parent, items, spec)` makes the children of `parent` match `items`, keeping the existing element for each key. `spec` has four members:

- `key(item)` returns the item's key. It is called once per item. Keys must be unique: a key given twice throws a `TypeError` that names it, before the page changes.
- `mount(item)` creates the element for a new key. `reconcile` stores the key on the element in the attribute named by the exported `KEY_ATTR`, which is `data-reconcile-key`.
- `update(el, item)` is optional and runs for each element that stays.
- `onRemove(el, key)` is optional and runs for each element that leaves.

Elements that leave are removed before the others are placed. `onRemove` therefore receives its element intact, while the positions of its siblings are not final yet.

A reorder moves the fewest elements it can: it keeps a longest run of elements that are already in order and moves the rest around them. The element that holds focus, or holds the focused element, is never moved, so a reorder keeps that focus. An element that is not moved also keeps its text selection, animations and hover state. Children without a key keep their place, and an element added after the last keyed element goes right after it, before any child without a key that followed it. When every keyed element leaves, the new ones go where the last ones were, and an emptied list refilled later goes where it ended. A parent that never held a keyed element gets its first ones after all its children.

## Reordering children yourself with steady and focusedChild

`reconcile` and `patch` decide what stays with two exported functions, for code that reorders children itself.

- `focusedChild(parent)` returns the child of `parent` that is or holds the focused element, or `undefined`. It reads the focus of the document or shadow root that holds `parent`, so it finds a row inside a shadow root, and a row whose own content sits in a nested shadow root.
- `steady(seq, must)` takes each child's new index in its current order and returns the indexes that can stay where they are: a longest strictly increasing run of `seq`. The run passes through each member of the set `must` that is greater than every member of `must` before it in `seq`. A member that is not in `seq` is ignored. With an empty `must` it is a longest increasing subsequence of `seq`.

`reconcile` and `patch` pass a set holding the focused child's new index, or an empty set, and move every child outside the result.

## Binding a list source with bindList

`bindList(parent, source, spec)` renders a list in two tiers and returns a dispose function that stops both. The list is a root, a child of the current owner when there is one, so it is disposed with that owner too.

- The structure tier is one effect that tracks `source.ids` and runs `reconcile` over the ids. Adding, removing or reordering items touches only the rows involved.
- The content tier is one effect per row that tracks only that row's item signal. A change to one item repaints that row and nothing else.
- Each row has its own owner. A reorder keeps each surviving row and its effects, and a row that leaves is disposed with everything created in its `mount` and `update`.

`source` is a `ListSource<T>`, meaning `{ ids, signalFor }`. A collection from `createCollection` is one directly. A filtered, sorted or paged view is `{ ids: computed(...), signalFor: collection.signalFor }`. Pagination is therefore a sliced view of the ids, not a separate primitive. An id whose `signalFor` returns `undefined` is skipped. It can render after a later `ids` change reruns the structural effect.

`spec` has three members:

- `mount(item, id, owner)` returns the row element. `owner` is the row's owner, whose `signal` aborts when the row leaves. Keep `mount` to the row's structure and let `update` fill the content.
- `update(el, item, id)` is optional. It runs when the row mounts and again on every change to its item.
- `onRemove(el, id)` is optional and runs when the row leaves, after its owner is disposed and before the element is removed.

## Updating a subtree with patch

`patch(parent, ...children)` makes the children of `parent` exactly the nodes passed, in order. A string becomes a text node, a `DocumentFragment` contributes its children, and `null` or `undefined` is skipped. Where an existing child corresponds to a requested one, `patch` keeps it and changes it to match. Focus, selection and scroll position survive. A reorder moves the fewest children it can and never the one that holds focus.

It decides which existing child corresponds to which requested child in this order, strongest first:

1. The same node. A node that is already a child of `parent` is placed at the index you passed it at, unchanged. Handing a parent its own children in a new order is supported.
2. The same key. An attribute whose name ends in `-id` is the key and wins over `data-col`. Siblings with the same key pair up in document order.
3. The same position, among the children that carry no key.

A requested node that is not already a child of `parent` is a template. Its tag, attributes and content may be copied into a kept child, and the template itself is never inserted. A reference to a freshly built node is therefore not a reference to something on the page.

A kept element takes the template's attributes and its `on*` handlers registered with `trackHandler`. It also takes four live properties that attributes cannot reach: `checked` and `indeterminate` on an input, `selected` on an option, and `value` on an input or a textarea. The `checked`, `selected` and `value` attributes set only `defaultChecked`, `defaultSelected` and `defaultValue`, and `indeterminate` has no attribute. Without the property sync, a re-render could never turn a checkbox off or replace the text in a field. Each property is written only when it differs. A select chooses another option by itself when one leaves or comes, so its options are set last: it shows what the template had chosen, also when that is nothing.

Two pieces of state belong to the person and are kept. A file input keeps the files the person chose, because its `value` can only be cleared. A `<details>` or `<dialog>` keeps the `open` state the person gave it, because the person opens and closes it. A template still opens or closes a kept one when its own `open` changes from the last render: a details through `details.open`, a dialog through `dialog.show()` or `dialog.close()`. A kept element that no `patch` built takes its first template's `open` as the starting point and is not changed by it. To open a dialog as a modal, call `dialog.showModal()`.

Writing `value` replaces what a user has typed and moves the caret to the end. That is safe where a re-render cannot happen mid-keystroke, as with a form re-rendered by a click. A form re-rendered by a timer or a server push is not safe, so drive that field from an effect instead of re-rendering over it.

### Handlers that hold nodes from their own render

`patch` copies a template's `on*` handlers into the kept element. After a re-render, the handler on the page is the newest one, and any node it captured from its own render was never inserted. A handler that writes into such a node writes into a detached subtree, so the user sees no change and no error. The same applies to an effect or a promise callback that captures a node the same render built.

A listener attached with `addEventListener` is invisible to `patch`, which gives the opposite result. The kept element keeps the first render's listener, and every later render's listener is thrown away with its template.

Two fixes work. Look the node up through the live parent when the handler runs. Or install the subtree with `replaceChildren` instead of `patch`, which gives up reuse along with focus and scroll position. `reconcile` does not have this obligation, because it inserts the elements its `mount` returns.

## Tracking handlers

`trackHandler(el, key)` registers an `on*` property of an element. `patch` then copies it from a template, and clears it when a later template no longer sets it. `el` calls it for every `on*` key, so only an element you build another way needs it.

## Button feedback with withAsyncFeedback

`withAsyncFeedback(button, work, options?)` runs `work` through the button's pending, busy, success and rest cycle, and writes the state to the button's `data-async-status`. It returns a promise of a boolean.

- The button stays enabled and keeps focus. The cycle never sets `disabled` or `aria-disabled`, never moves focus and never changes the button's content.
- `pending` is set from the press. `busy` follows once `work` has run 150 milliseconds, and once shown it stays at least 400 milliseconds, so work that ends within 150 milliseconds shows no busy state and a busy state never flashes.
- `aria-busy="true"` is set exactly while the state is `busy`.
- When `work` succeeds, the call resolves `true` after any busy hold, and `success` shows for `successHold` milliseconds, 1600 by default. `successHold` is a finite number of milliseconds up to 2147483647, and 0 or less goes straight to rest. A host that wants its done look to stay up passes 0 and keeps that look itself. At rest, `data-async-status` is removed.
- When `work` rejects or throws, the button goes back to rest at once, with no error state, and the call rejects with the same reason. Show the error in text where the app shows its other errors, such as a notice, a toast or a status line.
- A press while the state is `pending` or `busy` does nothing: the call resolves `false` and `work` does not run. A press during `success` ends it and starts the next run.
- Aborting `signal` puts the button back at rest, and ends a busy hold at once. `work` is not cancelled, and the call still resolves or rejects as `work` does. A call whose `signal` has already aborted resolves `false` without running `work`.
- `draw(status)` is called on each state change, `rest` included, after `data-async-status` and `aria-busy` are written. Each call's `draw` ends on `rest`: a press during `success` draws `rest` to the ended call's `draw` before the next call's `draw` receives `pending`. A host that styles the states from CSS keys its stylesheet on `data-async-status` and uses `draw` only for what CSS cannot do, such as swapping in a spinner node. A `draw` that throws is logged, and the cycle goes on.
- The cycle announces nothing. An app that wants the outcome heard says it through its own live region.

`ASYNC_TIMING` is the frozen object of the cycle's numbers in milliseconds: `busyDelay` 150, `busyMin` 400 and `successHold` 1600. A control that times its own moments reads them, so every control keeps one set of timings.
