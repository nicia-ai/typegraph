---
"@nicia-ai/typegraph": minor
---

Let workers of one release keep running while the next one migrates the database. The deployment-wide base schema now has a `major.minor` version. A minor version only adds tables and indexes, and a release opens any database of its own major version whose minor version is its own or later. Before, every change to the base schema made `createVerifiedStore()` and the other verified entry points of older workers fail with `BaseSchemaMigrationError` (`reason: "newer"`) as soon as the migration ran. A later major version is still refused, and any other change, a new column included, makes one. A patch release never changes the base schema, and the migration still runs before workers of the new release start.

The base schema itself does not change in this release; it stays at version 10. TypeGraph 0.78 and earlier accept only their exact version, so this first helps with base-schema changes made after this release. Cloning a PostgreSQL working copy still needs a source at exactly the running version.
