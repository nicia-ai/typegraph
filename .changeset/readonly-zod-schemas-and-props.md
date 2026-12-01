---
"@nicia-ai/typegraph": minor
---

Accept root-level `.readonly()` Zod object schemas (`z.object({...}).readonly()`, including `strictObject`, `looseObject`, and refined objects) in `defineNode` and `defineEdge` via the new `KindSchema` type exported from `@nicia-ai/typegraph/core`. Non-object schemas (`z.union`, `z.record`, `.optional()`, `.nullable()`, `.pipe()`, etc.) remain rejected even when wrapped in `.readonly()`.

Accept `ReadonlyArray` and deeply-readonly object values in write-input `props` across Store and Transaction node and edge CRUD, upsert, bulk, constraint, and endpoint-lookup methods via `DeepReadonlyInput`, `PropsInput`, and `PartialPropsInput` exported from `@nicia-ai/typegraph/store`, while preserving `Date`, typed arrays, `ArrayBuffer`, `RegExp`, `Map`, `Set`, functions, tuples, embeddings, branded types, and exact optional properties unchanged.
