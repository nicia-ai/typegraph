---
"@nicia-ai/typegraph": patch
---

`compareAndSet()`, creates of kinds with a unique constraint, and node deletes build their SQL once per statement shape instead of on every call. `compareAndSet()` and `updateWhere()` also derive the validation schema of a patched or expected set of properties once per set. The SQL sent and the stored data are unchanged.
