---
"@nicia-ai/typegraph": minor
---

The edge registration option `endpointExistence` and the type `EndpointExistence` are removed (#945, #981). No write ever read the option: an edge onto a soft-deleted endpoint was refused whatever it said. How edge writes check their endpoints does not change.

**Upgrade notes**

- Delete `endpointExistence` from every edge registration. Stating it is a compile error, and `defineGraph` refuses it with `EDGE_INTEGRITY_OPTION_INVALID`.
- A graph that never stated the option, or stated `"notDeleted"`, needs nothing else. A graph that stated `"currentlyValid"` or `"ever"` opens unchanged too, but its definition hash changes. **Before** you upgrade, merge or discard its durable working copies. **After** you upgrade, generate open merge plans and candidate write sets again, and restart `validateStore` scans without a cursor.
