---
"@nicia-ai/typegraph": patch
---

A write no longer runs any method of a `Date` you pass. `JSON.stringify` calls a value's own `toJSON()` before anything else sees it, so a `Date` carrying its own `toJSON` (an own property or a subclass) had it run once per serialisation of the props: a `toJSON` that changed the `Date` made `create()` store one instant, key the uniqueness claim from another and accept a duplicate of the stored date, and a `toJSON` that threw escaped from `create()`. Every write now replaces each `Date` in its validated props, at any depth of a plain object or array, with the ISO text of the instant it holds, read once from the `Date` itself, before anything is serialised. That one representation is what the row, its uniqueness claims, history and sidecars receive, on `create()`, `update()`, the upserts, bulk writes, `getOrCreateByConstraint()`, `updateWhere()`, `compareAndSet()`, edge writes, `importGraph()` and `trustedImportGraph()` of an in-memory document, and a graph merge apply. An invalid `Date` anywhere in the props (for example under `z.any()`) is refused with a `ValidationError` before any statement, as a `Date` outside the years 0001 to 9999 already was. `trustedImportGraph()` now refuses such a `Date` at a position no schema types as a date too (a `TrustedImportError`, before anything is written); it stored an invalid one as `null`.

An object that is not a `Date` and has its own `toJSON` is still stored as its `toJSON` returns, which is how `JSON.stringify` serialises it; the store does not look inside it.

A uniqueness constraint over a `Date` at a position whose schema reads the stored text back as a string (`z.union([z.date(), z.string()])`, a record, `z.any()`) is now keyed from that stored text, as the stored row is. A create keyed the `Date` as JSON-quoted text instead, so a later create of the same instant's ISO text, which stores the same bytes, was accepted as a different value.

### Upgrade notes

- A claim an earlier release took for a `Date` at such a position (see the previous paragraph) keeps its JSON-quoted key. It does not fence a create of the same instant made after upgrading. If such a constraint must hold across the upgrade, delete and recreate the affected rows so their claims are taken from the stored text.
