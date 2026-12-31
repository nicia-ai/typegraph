---
"@nicia-ai/typegraph": minor
---

More of a graph's types can be named and accepted:

- `GraphEdgeForKinds` and `GraphNodeForKinds` give a discriminated union of a graph's declared edges or nodes, or of a subset of kinds (#1037).
- `defineNode` and `defineEdge` accept `z.object({...}).readonly()`, including strict, loose and refined objects, and write inputs accept `ReadonlyArray` and deeply readonly values. `KindSchema` and `AnyNodeType` are exported from `/core`; `DeepReadonlyInput`, `PropsInput` and `PartialPropsInput` from `/store` (#1032).
- `edges.*.bulkUpsertById()` accepts plain `string` ids, as the node methods do. Creating an edge with an empty string id is refused with `ValidationError`. Existing edges with an empty id can still be updated; a merge that would create one is refused with `InvalidMergePlanError` (#1033).
- A `z.literal` field is typed by its value in queries instead of `"unknown"`, and a numeric `z.enum` as a number (#1042).

**Upgrade notes**

- On PostgreSQL, ordering by a numeric enum field now sorts numerically instead of as text, matching SQLite. Such queries return rows in a different order. Numeric predicates on the field now work instead of throwing.
- `store.getNodePropsSchema()`, `store.getEdgePropsSchema()` and their `OrThrow` forms return `KindSchema` for a kind given as a plain `string`. Unwrap it before you read `.shape`: `schema instanceof z.ZodReadonly ? schema.unwrap() : schema`.
