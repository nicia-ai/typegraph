---
"@nicia-ai/typegraph": minor
---

A store and a function from two different TypeGraph versions in one process now refuse each other before any statement, with "Cannot access this Store's runtime port" (#1034). `importGraph()` and `importGraphStream()` report "Interchange import received an unrecognized ingestion target", with that error as `cause`. Such calls used to work by luck or fail with an unrelated error.

The ES module and CommonJS builds of one release still work together. Interchange between them is performed by the copy that built the store, so it behaves the same as within one copy.

**Upgrade notes**

- Load one TypeGraph version per process. If you see either error, look for a second version with `npm ls @nicia-ai/typegraph`, and align or override it.
- Match errors from the other build by `code`, not `instanceof`.
- Run `operateStore` with the copy that built the store. From another copy it is refused with `DurableOperationUnsupportedError`; it used to commit the change without its evidence.
