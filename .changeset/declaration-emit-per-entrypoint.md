---
"@nicia-ai/typegraph": patch
---

A module that imports a single TypeGraph entry point can export inferred types under `declaration: true` (#959). On 0.76.0, `export const graph = defineGraph({...})` in a library or `composite` project failed with TS2883 (TS2742 on TypeScript 5.9). The workaround of adding `import type {} from "@nicia-ai/typegraph/indexes"` is no longer needed.

384 types that public signatures name are now exported, as types only, from the subpath that owns them. They exist so TypeScript can name them; most are not meant to be written by hand.

Values whose type belongs to the backend-authoring contract, such as the backend an adapter factory returns or the result of `query.compile()`, still need an explicit type when you export them. [Project structure](https://typegraph.dev/project-structure) has the complete list. CommonJS modules compiled under `node16` or `nodenext` are not covered (#966).
