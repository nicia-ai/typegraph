---
"@nicia-ai/typegraph": patch
---

Operational Identity fixes:

- `tx.identity.assertSame` and `assertDifferent` honor their validity window. A windowed assertion written inside `store.transaction()` was stored as a current, open-ended one (#1001).
- Identity calls with an unregistered kind, a self-assertion or a malformed window are refused before they open a transaction or wait for the identity lock. A bulk call with a hole in its list is refused before it writes anything (#1001).
- A merge lists an identity assertion on `dropped` once, however many branches carried it (#962).

**Upgrade note:** check for windowed assertions written through `tx.identity` with an earlier release. Their stored window is open, and upgrading does not change it.
