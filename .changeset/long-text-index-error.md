---
"@nicia-ai/typegraph": minor
---

Explain PostgreSQL writes that fail because a value is too long for an index. All kinds share one table, so an index on a text property of one kind also refuses long text that another kind stores in a property of the same name. Such a write now throws `IndexRowTooLargeError` (code `INDEX_ROW_TOO_LARGE`, exported from `@nicia-ai/typegraph/errors`) instead of the driver's error. It names the index, the kind and property it is declared on, and what to change: limit the index with `where: (w) => w.kind.eq("Tag")`, or use another kind of index when the declaring kind itself holds the long text. The driver's error is its `cause`. `materializeIndexes()` reports the same error when existing rows hold such a value.

If your code checks for SQLSTATE `54000` on the thrown error, read it from `error.cause` or check for the new class.

The indexes that TypeGraph creates have not changed. The indexing guide has a new section on long text, including how to replace an index that already exists.
