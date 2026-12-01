---
"@nicia-ai/typegraph": minor
---

TypeGraph now refuses a graph definition or schema activation when declarations of the same unique constraint have overlapping, unequal scopes. For example, declaring a constraint at `"kind"` on a parent and `"kindWithSubClasses"` on its child could allow duplicate values in one insertion order. The `ConfigurationError` includes `details.code === "UNIQUE_CONSTRAINT_SCOPE_CONFLICT"`, the constraint name, both kinds and their scopes.

An existing database with such a graph extension stays readable. A write that would acquire a claim under the conflicting declarations fails before it can persist the change. Deletes and updates that release a claim still work.

### Upgrade notes

- Give each independent constraint its own name, or use the same scope on both kinds. Check for existing duplicates with `store.verifyConstraintFences()`. For an existing graph, take a database backup before changing these declarations. Empty the declaring kind before removing a unique constraint, including on rollback. Deleting its rows while the old declaration is active releases the reserved keys. A kind containing only soft-deleted rows qualifies. For a removal already committed on an older release, rebuilding in a fresh graph under the corrected schema avoids carrying old reservations forward. An in-place hard delete can remove incident edges and composition parts. Include those records in your recovery plan.
- Before installing the first managed schema on a graph that raw Stores have written, stop the raw writers and wait for in-flight writes. Install the same uniqueness fields, scope, collation and predicate that those writers enforced, then resume with managed Stores. Make uniqueness changes in a subsequent schema commit, when TypeGraph can compare the declarations.
