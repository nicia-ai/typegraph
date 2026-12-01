---
"@nicia-ai/typegraph": minor
---

TypeGraph now refuses a graph definition or schema activation when declarations of the same unique constraint have overlapping, unequal scopes. For example, declaring a constraint at `"kind"` on a parent and `"kindWithSubClasses"` on its child could allow duplicate values in one insertion order. The `ConfigurationError` includes `details.code === "UNIQUE_CONSTRAINT_SCOPE_CONFLICT"`, the constraint name, both kinds and their scopes.

An existing database with such a graph extension stays readable. A write that would acquire a claim under the conflicting declarations fails before it can persist the change. Deletes and updates that release a claim still work.

### Upgrade notes

- Give each independent constraint its own name, or use the same scope on both kinds. Check for existing duplicates with `store.verifyConstraintFences()`. Before dropping or renaming a declaration on an existing graph, export the affected rows and hard-delete them while the original declaration is active. Install the corrected schema, then reload the retained rows. A dropped declaration can otherwise leave an earlier reservation blocking another kind.
- Before installing the first managed schema on a graph that raw Stores have written, stop the raw writers and wait for in-flight writes. Install the same uniqueness fields, scope, collation and predicate that those writers enforced, then resume with managed Stores. Make uniqueness changes in a subsequent schema commit, when TypeGraph can compare the declarations.
