---
"@nicia-ai/typegraph": patch
---

A schema-fenced node create now raises a `ConfigurationError` if validation introduces a uniqueness constraint that the selected insert cannot enforce. Previously the insert could commit a node without its uniqueness claim. Define constraints before creating the Store and keep them stable during writes.
