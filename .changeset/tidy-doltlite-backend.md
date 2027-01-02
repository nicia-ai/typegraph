---
"@nicia-ai/typegraph": minor
---

Add an experimental backend for [DoltLite](https://github.com/dolthub/doltlite), an embedded, SQLite-compatible database with commits and branches. `createDoltliteStore` from `@nicia-ai/typegraph/doltlite` opens a local file and returns a typed Store. `@nicia-ai/typegraph/adapters/drizzle/doltlite` adds `commitDoltlite`, which records a DoltLite commit, and `doltliteWorkingCopyStrategy`, which makes a working copy on a DoltLite branch that `merge()` brings back.

Install it with `npm install @dolthub/doltlite@^0.51.21`. Vector search is exact: declare embeddings with `indexType: "none"`. Windows and browsers are not validated.

Experimental means that these two entrypoints are not covered by semver and may change in a minor release. Only the latest DoltLite release at the time of a TypeGraph release is supported, so the minimum version can rise in any release. See [DoltLite](https://typegraph.dev/backend-setup#doltlite-experimental) for examples and limits.
