# Third-party notices

The signal engine in `src/signal/signal.ts` includes code adapted from `@preact/signals-core`, whose license is reproduced below.

One further design is followed without any of its code being included:

- The explicit dependency helper `on()` in `src/signal/signal.ts` follows [solid-js](https://github.com/solidjs/solid) (MIT), whose `on()` has the same deps-plus-body shape. `untracked()` is Solid's `untrack()` under the name Preact gives it.

## @preact/signals-core

<https://github.com/preactjs/signals>

Code included, in `src/signal/signal.ts`, adapted and modified by cplieger in 2026 from `packages/core/src/index.ts`, with `@preact/signals-core@1.14.4` as the baseline:

- The doubly-linked source and target edge nodes (`DepNode`, `SourceNode` and `TargetNode`) and the functions that link, recycle and drop them (`addDependency`, `prepareSources` and `cleanupSources`).
- The staleness check (`needsToRecompute`) and the pull-based glitch-free `refreshComputed`.
- The batch depth, the queue of batched effects and the eager drain (`batch`, `startBatch` and `endBatch`).
- `untracked`, and the `subscribe` that runs its callback untracked (upstream `preactjs/signals#188`).

`CONTRIBUTING.md` and `docs/signals.md` name the deliberate deltas from the baseline and the upstream machinery this engine does not carry.

```text
The MIT License (MIT)

Copyright (c) 2022-present Preact Team

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
