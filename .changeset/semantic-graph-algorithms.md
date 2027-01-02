---
"@nicia-ai/typegraph": minor
---

- Unify `implies` and `inverseOf` edge-kind expansion so `traverse(..., { expand: "all" })` repeats both relations to a fixpoint (behavior change: chains such as `inverseOf(A, B), implies(C, B), inverseOf(C, D)` can now return additional rows through `D` under `expand: "all"`, while `"inverse"` remains a single inverse step and `"implying"` never flips direction).
- Add semantic graph algorithm options (`expand`, `expansion` on algorithms accepting `nodeKinds`, and `resolveIdentity` with indexed `identityClosure` joins), defaulting to `expand: "none"` and `expansion: "exact"` without inheriting `queryDefaults`.
- Exclude 2-cycles in `findCycles` that reuse the same physical edge (such as traversing one `inverseOf(peer, peer)` edge in both directions) while retaining real two-edge 2-cycles and self-loops.
