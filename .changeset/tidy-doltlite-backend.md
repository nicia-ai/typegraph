---
"@nicia-ai/typegraph": minor
---

Add an experimental [DoltLite](https://github.com/dolthub/doltlite) backend: `createDoltliteStore` from `@nicia-ai/typegraph/doltlite`, and `createDoltliteBackend` from `@nicia-ai/typegraph/adapters/drizzle/doltlite`. It supports recorded history, the revision journal, read-only opens, exact cosine and L2 vector search, native commits, and working copies on native branches that merge through TypeGraph. Install `@dolthub/doltlite` 0.51.15 or later as a peer. ANN vector indexes and browser builds are not supported, and both entrypoints may change in any release.
