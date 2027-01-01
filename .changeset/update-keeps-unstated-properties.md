---
"@nicia-ai/typegraph": minor
---

An update no longer changes a property it does not state (#851). Updating a row parses the whole row through the kind's schema again, so a transform that does not keep its own output used to run a second time on untouched values: with `name: z.string().transform((v) => v + "!")`, `update(id, {})` turned a stored `"x!"` into `"x!!"`. Such a write is now refused with a `ValidationError` whose issue names the property and carries the new code `STORED_PROPERTY_NOT_PRESERVED` (`STORED_PROPERTY_NOT_PRESERVED_CODE` from `@nicia-ai/typegraph/errors`). The row that is validated is the row that is stored and used for uniqueness claims. The rule covers node and edge updates, upserts of existing rows, resurrection, set updates, `reparent`, import with `onConflict: "update"`, and graph merge.

`getOrCreateByConstraint()` and `getOrCreateByEndpoints()`, and their bulk forms, now apply a transform once to the properties you state. They used to apply it twice when they updated or resurrected a row, and when an endpoint match created an edge.

**Upgrade notes**

- If an update is refused with `STORED_PROPERTY_NOT_PRESERVED`, state the named property in the same update as you would in a create, or make the transform idempotent. Schemas whose output parses to itself, including dates, coercions and defaults, are not affected.
- A property computed from others by an object-level `.overwrite()` must be stated together with them: `update(id, { title, slug: undefined })` recomputes an optional `slug`. An update that stated only `title` used to move `slug` silently.
- A `.catch()` no longer replaces a stored value the schema refuses during an update of another property. State the property to replace it.
- `reparent` is refused when the attachment it ends has such a property. End that edge first with an edge update that states the property and `validTo`.
- A graph merge is refused when the target's schema would rewrite a value a branch stored, including for rows the merge creates. Make the transform idempotent before you merge such a kind.
