---
"@nicia-ai/typegraph": minor
---

A uniqueness claim is released by the node that holds it (#1008). An update or soft delete computed the key to release from the stored row, where a date is text and a PostgreSQL `jsonb` object has its keys reordered, so it could release a claim that was never taken. The old value then stayed reserved, and a later create of it was refused with a `UniquenessError` naming a node that no longer held it. Dates and objects now key the same on every path, and an update touches only the constraints whose key moves. A schema-fenced create that would add a node without its claim is refused (#1074).

**Upgrade notes**

- **A hand-written backend must implement `releaseUniquesByOwner`.** It is a required member of `GraphBackend` and of every `TransactionBackend`. [Backend authoring](https://typegraph.dev/backend-authoring) states the contract and has a reference implementation. A hand-assembled SQL strategy must also supply `buildReleaseUniquesByOwner` and `buildOwnerClaimKeys`.
- Claims an earlier release left in another form are not repaired. They come from an import under `onUnknownProperty: "allow"`, a provenance revival, or an object-valued unique field whose `.default()` or `.catch()` states its keys in another order than the schema. Such a claim does not collide with a new one for the same value, so a duplicate can be admitted. To re-key it, move the holder's value away and back with two updates; the second is refused with `UniquenessError` when a duplicate exists.
- A unique field typed as a union that includes a date (`z.union([z.date(), z.string()])`), a `z.record()`, or the extra keys of a `z.looseObject()` can still key one value in two ways. Declare unique constraints over scalars or `z.object()` values.
