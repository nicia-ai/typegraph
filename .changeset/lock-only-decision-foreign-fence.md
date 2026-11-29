---
"@nicia-ai/typegraph": patch
---

The internal graph-fence check behind a lock-only decision (an edge-acyclicity probe, a composition whole's parts closure, a match-key convergence) now verifies which transaction a held fence lock belongs to before it reuses it. Before, when a custom backend's transaction handles exposed one shared command-port object, a lock whose fence row another transaction had advanced was handed back as this transaction's, at no statement, so the decision would run under the other transaction's exclusion without taking its own. Such a lock is now refused with `CompilerInvariantError` before any statement, as it already was when the handles expose distinct ports. The Store keeps held locks per transaction, so no Store call is known to have reached this; the check closes the gap at the fence itself. A decision on a lock this transaction holds issues the same statements as before.
