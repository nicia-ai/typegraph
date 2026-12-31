---
"@nicia-ai/typegraph": minor
---

A graph definition or schema activation is refused with `UNIQUE_CONSTRAINT_SCOPE_CONFLICT` when declarations of one unique constraint have overlapping, unequal scopes (#1034). Declaring it at `"kind"` on a parent and `"kindWithSubClasses"` on its child could admit duplicates, depending on the order of the inserts. An existing database with such an extension stays readable; writes that would take a claim under the conflicting declarations fail.

**Upgrade notes**

- Give each independent constraint its own name, or use one scope on both kinds. Check for duplicates with `store.verifyConstraintFences()`, and back up the database before you change the declarations.
- Empty the declaring kind before you remove a unique constraint, including on rollback. Deleting its rows while the old declaration is active releases the reserved keys.
- Before you install the first managed schema on a graph that raw stores have written, stop those writers. Install the uniqueness rules they enforced, and change the rules in a later schema commit.
