# Transport seed notes

These notes record which version of grelot's working transport the reactive transport lift reads. The lift reads the seed at the pushed commit named here, never an older copy.

- grelot's seed `transport.ts` changed in commit `95b3b86` on grelot's `feat/webui` branch. `ApiFailure` gains `reason` and `fields`, a list of `FieldFailure {field, code, min?, max?, allowed?}`, each entry validated as untrusted JSON. `retryAfterMs` reads the envelope's `retry_after_ms` before the `Retry-After` header.
- If that commit is not yet on GitHub when the lift starts, ask grelot's maintainer for the pushed commit before reading it.
