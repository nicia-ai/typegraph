---
title: Operational Identity
description: Assert, retract, query, and historize identity between graph nodes
---

The TypeGraph Identity Profile records identity facts between **individual
nodes**. It is deliberately smaller than OWL: `same` is symmetric and
transitive, `different` is symmetric and class-lifted, and neither relation
substitutes properties or automatically expands every graph query.

## Enable the profile

Identity is graph-level and opt-in:

```typescript
const graph = defineGraph({
  id: "knowledge",
  nodes: { Person: { type: Person }, Author: { type: Author } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});
```

The option is serialized with the schema. Enabled graph types expose the full
facade as `store.identity` and `tx.identity`, a read-only facade as
`StoreView.identity`, and the identity traversal option. These surfaces use
conditional **presence**: on an identity-disabled graph type, `identity` does
not exist on `Store`, `TransactionContext`, or the read-only views at all —
reaching for it is a compile error, not a `never`-typed property. A runtime
`ConfigurationError` with details code `IDENTITY_NOT_ENABLED` backs those
getters too, for widened or `any`-typed handles TypeScript can't check (a
JavaScript caller, or a store handle that lost its precise graph type).

Constraint-aware `IngestionBranch` handles follow the same conditional-presence
contract, but expose only `assertSame`, `assertDifferent`, and their bulk forms.
Reads and retractions stay unavailable so untrusted batches can stage identity
evidence without gaining the full operational surface. See
[Constraint-aware ingestion branches](/graph-merge/#constraint-aware-ingestion-branches)
for the staging and merge workflow.

At runtime, a disabled graph does no identity work: no identity locks, probes,
closure computation, or identity SQL run. That guarantee is scoped to runtime
behavior — a bundled backend still provisions the identity tables' schema (not
work) when it bootstraps a fresh database, independent of whether the specific
graph passed to `createStore`/`createStoreWithSchema` declares `identity`.

`sameIdAcrossKinds: "fold"` preserves TypeGraph's structural ID rule: live
nodes of different kinds with the same ID belong to one identity class. No
assertion row is manufactured for that implicit membership. Use
`sameIdAcrossKinds: "ignore"` to enable the assertion ledger without joining
equal IDs across kinds; only explicit `same` assertions then join classes.

[`store.subgraph()`](/schemas-stores#storesubgraphroot-options) follows edges,
not identity classes, under either mode. It starts from the `{ kind, id }`
reference it is given, returns a folded peer only when an edge reaches it, and
returns each peer under its own kind, so same-id peers never overwrite one
another in the result.

## Write and read identity

```typescript
const alice = await store.nodes.Person.create(
  { name: "Alice" },
  { id: "person-alice" },
);
const author = await store.nodes.Author.create(
  { penName: "A. Example" },
  { id: "author-alice" },
);

const result = await store.identity.assertSame(alice, author);
// result.action is "created" or "existing"; result.assertion is durable truth

await store.identity.membersOf(alice);
// [{ kind: "Author", id: "author-alice" },
//  { kind: "Person", id: "person-alice" }]

await store.identity.representativeOf(alice);
await store.identity.nodesOf(alice); // hydrated, kind-discriminated nodes
await store.identity.areSame(alice, author);
await store.identity.assertionsOf(alice);
await store.identity.explainSame(alice, author);

const ended = await store.identity.retractAssertion(result.assertion.id);
// ended?.validTo is the exact assertion end instant
```

The complete write surface is:

- `assertSame(a, b)` and `assertDifferent(a, b)`
- `bulkAssertSame(pairs)` and `bulkAssertDifferent(pairs)`
- `retractAssertion(id)`
- `retractSameAssertion(a, b)` and `retractDifferentAssertion(a, b)`
- `bulkRetractAssertions(ids)`

Bulk methods are eager and, on PostgreSQL, run under one graph identity lock
(see [Operational notes](#operational-notes) — SQLite serializes through its
single-writer lock instead). `bulkAssertSame` and `bulkAssertDifferent`
preserve input order and return exactly one result per input pair. Reasserting
a current semantic pair is idempotent; assertion results distinguish
`action: "created"` from `action: "existing"`. Retraction methods return the
ended assertion (or `undefined` for a missing current assertion).
`bulkRetractAssertions` does **not** share that one-result-per-input shape: it
dedupes the input ids and returns only the assertions that were actually open,
in dense, first-occurrence input order — so the result does not align
index-by-index with the input array. Self-assertions are rejected.
Assertion IDs use the exported private-symbol-branded
`IdentityAssertionId` type so unrelated strings cannot be passed accidentally.
When you hold a plain assertion-ID string that came from persistence or an
interchange document, re-enter the branded type with the `asIdentityAssertionId(value)`
caster rather than a `as` assertion.

Assertions may state an explicit half-open validity window. Scalar methods take
the window as their third argument; bulk methods carry one window per pair:

```typescript
await store.identity.assertSame(alice, legacyAlice, {
  validFrom: "2020-01-01T00:00:00.000Z",
  validTo: "2022-01-01T00:00:00.000Z",
});
await store.identity.bulkAssertDifferent([
  { a: alice, b: bob, validFrom: "2023-01-01T00:00:00.000Z" },
  { a: alice, b: carol }, // ordinary current assertion semantics
]);
```

A past-ended window affects historical reads only. An open window beginning in
the past affects both historical and current reads. Repeating the exact
relation, pair, and window is idempotent. A second open window for an already
current semantic pair is refused rather than silently collapsed onto a
different `validFrom`. Empty objects retain the ordinary unwindowed semantics,
including inside a mixed bulk call.

A mutation refuses what its arguments alone decide (an unregistered kind, a
self-assertion, a window bound that is not a canonical ISO 8601 instant, and for
a bulk call a `pairs` value that is not an array or a hole or non-object entry
in it) before it opens a transaction or takes the identity lock, so such a call
issues no statement, writes no row, and never waits behind another writer. A
bulk call reads its array once, and checks its pairs in index order, reporting
the first defect it finds; within a pair it checks the kinds, then the
self-assertion, then the window bounds, so `{ a: alice, b: alice, validFrom:
"yesterday" }` is refused as a self-assertion. Refusals that depend on stored
rows or on the operation's own clock (a missing endpoint, a contradiction, a
window that starts or ends in the future, or is inverted) are decided under the
lock, after every pair has passed the checks above.

Runtime-evolved nodes carry a nominal dynamic-node type, so they flow through
the same identity surface without a cast:

```typescript
const evolved = await store.evolve(extension);
const person = await evolved.nodes.Person.create({ name: "Alice" });
const tag = await evolved
  .getNodeCollectionOrThrow("Tag")
  .create({ label: "author" });

await evolved.identity.assertSame(person, tag);
await evolved.identity.membersOf(tag);
```

Reference reads return `IdentityNodeReference<G>` values covering both
compile-time graph kinds and registered runtime kinds. This widening is
necessary even when a read starts from `person`, because its class can contain
`tag`. Their IDs retain the appropriate nominal brand, and `nodesOf` hydrates
the class into static kind-discriminated members or `DynamicNode` values for
runtime members. A plain `{ kind: string, id: string }` does not prove that the
kind came through the evolved Store; pass the dynamic node or a nominal dynamic
reference returned by an identity read. Unknown and removed kinds still fail
at runtime with `KindNotFoundError`. A missing, deleted, or
coordinate-invisible input returns `undefined`, `[]`, or `false` according to
the method. A visible singleton returns itself from `membersOf` and
`representativeOf`, and `areSame(ref, ref)` is true. `areDifferent` lifts an
explicit different assertion across both identity classes and also reflects
ontology `disjointWith` constraints. Representatives are deterministic: the
code-point-smallest `(kind, id)` visible member wins.

`explainSame(a, b)` returns a shortest path of persisted `same` assertions and
implicit same-ID folds connecting two visible references. Each step names its
endpoints and either the assertion or `type: "same-id-fold"`. It returns `[]`
for one visible reference and `undefined` when the references are distinct or
not visible at the read coordinate. Use `store.asOf(instant).identity` for a
historical explanation.
Historical identity reads and identity-expanded traversals use the kinds
registered on the current Store. Assertions involving a removed kind remain
in recorded history but no longer connect active classes.

`classes({ limit, kinds?, cursor? })` lists visible classes, including
singletons, in representative order. A kind filter selects classes containing
at least one visible member of the requested kinds; each result still includes
all of that class's visible members. Pass `nextCursor` to the next call until
it is absent. The cursor is exclusive and applies to the same graph, read
coordinate, and kind filter. When `kinds` is omitted, the scan uses the
registered runtime kinds present when each page is requested; adding a runtime
kind during that scan changes the filter and invalidates its cursor. At current
coordinates, the database finds visible representatives
for the page and expands members only for those classes; discovering
representatives still examines the visible node set. Historical coordinates
reconstruct all visible classes before applying the page boundary. For paging
across writes, use a recorded-time coordinate when recorded history is enabled:
valid-time `asOf` reads still observe later changes to the live tables.

## Integrity and lifecycle

Ordinary unwindowed assertions require live endpoints. Explicit windows require
both endpoint rows to cover the assertion's whole half-open interval; an ended
or late-starting endpoint raises `IdentityEndpointValidityError`. Future bounds
and inverted windows raise `IdentityValidityWindowError`. Zero-width windows
are accepted as empty history. Contradictions are checked throughout every
overlapping segment, including transitive `same` paths; adjacent half-open
windows do not overlap.

`assertSame` fails when a current
`different` assertion spans the two classes or when any member kinds are
ontology-disjoint. `assertDifferent` fails when both endpoints are already in
one class. These checks, folding, node deletion, import, schema-transition
validation, and closure rebuild share one per-graph lock and one mutation
coordinator.

Soft-deleting a node ends its current assertions. Hard-deleting it removes
every current and ended assertion touching the node from the live assertion
ledger; when recorded history is enabled, earlier recorded coordinates remain
queryable. On every graph, a `create()` or `upsertById()` for a soft-deleted
same-`(kind, id)` row **resurrects** that row rather than erroring:
its properties are replaced and its validity window is reset, so `validFrom`
becomes the resurrection instant — unless the write carries an explicit
window, which is honored as given (this is how merge preserves
branch-authored windows). A resurrecting node write that supplies only a
historical `validTo` takes the same **born-already-ended** exception a create
takes: no lower bound is stored ("ended at T, start unknown") rather than a
start after its own end, so the row reads back at every `asOf` before that end
and `meta.validFrom` is `undefined`. One stated window reaches one stored shape
whichever node path resets it — `create()` on a fresh id, `create()` on a
tombstone, or a resurrecting `upsertById()`. (Edge resurrection instead keeps
its stored lower bound, so `getOrCreateByEndpoints` can resurrect an edge
directly into the ended state — but the end it names is held to that retained
bound, so reviving an edge into a window that closed before the edge began is
refused as a `ValidationError`, and means passing both bounds.) This graph-wide
rule does not depend on the
identity profile. Resurrection does not revive ended assertions, but folding
runs again over the resurrected node when configured. Kind removal
cascades assertion and closure rows for the removed kinds. Tightening ontology
disjointness is rejected when it would make a persisted class contradictory.

`rebuildIdentityClosure(store)` repairs the derived current closure from live
nodes and current assertions. It validates integrity and never advances the
content revision. Schema-managed rebuilds, including automatic startup repair
of derived identity relations, pin the schema version used by the rebuild.
If a concurrent migration advances that version first, repair refuses with
`StaleVersionError` without overwriting the newer closure. Reopen using the
current graph definition before retrying.

### The database-level backstop

The checks above are code deciding whether a write is legal, and code can be
wrong. Underneath them TypeGraph maintains a second derived relation — the
**separation relation** — that holds one row per pair of identity classes a
current `different` assertion keeps apart, keyed by the two class keys under a
`CHECK (class_key_low < class_key_high)` constraint.

Every transaction that fuses two identity classes relabels the affected
separation rows in the same statement batch. Fusing two classes that were
separated relabels both sides of their shared row to one key, the constraint
rejects it, and the transaction aborts — in the engine, with no application
code in the way. A write that reaches the ledger through a path that skipped
identity validation therefore still cannot commit a contradictory graph; it
fails with an `IdentitySeparationViolationError` naming the `different`
assertion it contradicts.

Nothing about the identity API changes. The relation is derived and
maintained wherever the closure is, `rebuildIdentityClosure(store)` recomputes
it from the ledger, and store-open validation checks it against that
recomputation the same way it checks the closure.

## Temporal identity

Integrity is **structural**; reads are **coordinate-visible**.

Current reads use a materialized closure and then filter members through the
same visibility predicate ordinary node reads use. `store.identity` and
`store.asOf(now).identity` therefore agree.

Non-current valid-time and recorded-time views reconstruct one fixed point over
both explicit `same` assertions and same-ID folding edges. A structurally
existing but coordinate-invisible bridge can conduct identity without being
returned as a member. Recorded assertions are captured in the same commit as
the truth-bearing write.

The assertion's validity window and the commit that recorded it are independent
coordinates. A retrospective assertion is therefore invisible before its
recorded-time commit even when its valid-time window reaches farther into the
past. Archival export includes the endpoint temporal bounds needed to validate
those windows on import, and graph merge carries branch-authored bounded
assertions without turning them into current truth.

Identity profile and ontology rules are schema-level interpretation, not a
third temporal dimension. Historical views apply the Store's pinned
`sameIdAcrossKinds` mode and ontology to the assertions and nodes visible at the
requested coordinate. Changing those schema rules can therefore reinterpret
older coordinates; it does not rewrite the recorded assertion ledger.

```typescript
const before = await store.recordedNow();
const historical = store.asOfRecorded(before!);
await historical.identity.membersOf(alice);
```

### Folds and time

Implicit same-id folds (`sameIdAcrossKinds: "fold"`) conduct based on a node's
**lifecycle** — whether it currently exists and is not soft-deleted — not its
valid-time window. A node created today with a backdated `validFrom` is
valid-time visible in the past (an ordinary node read at that past coordinate
returns it), but it does not conduct a fold there: the fold only takes effect
once the node actually exists. Symmetrically, a node with a future `validFrom`
does not suppress its folds today — it already exists and is live, so it
folds now even though it is not yet valid-time visible. Explicit `same` and
`different` assertions are unaffected by this: they carry their own validity
windows and conduct exactly when they are current. This keeps the fold
computation tied to write events rather than to valid-time windows, so the
materialized closure used by current reads and by `asOf(now)` reads is
identical — a fixed-point reconstruction of "current" never needs to
special-case valid-time skew on the folding edge itself.

## Replay and identity history

A store opened with `history: true` retains an explanation, not just a
current answer, for every event that changed a class's membership:

```typescript
const [store] = await createAdapterStoreWithSchema(graph, backend, {
  history: true,
});
```

`store.identity.transitionsOf(ref)` returns a **page** of the transitions
that changed `ref`'s own identity class, oldest first — an assertion, a
retraction, a same-ID fold, a delete or restore, a validity-window end, a kind
drop, a schema transition, or an identity change a graph merge applied. A
transition is `ref`'s when `ref` was a member of the class it names just before
or at the revision it was recorded at. A class `ref` has left keeps a history of
its own, and none of that later history is reported for `ref`. Membership is
judged against the kinds the log names and, once a schema transition was
recorded, under both same-ID settings, so the history that put `ref` in a class
survives a later kind drop or a change to `sameIdAcrossKinds`. A page covers
at most `limit` recorded boundaries (default 200), and one boundary can hold
several transitions, so a page's `transitions` can be longer than `limit`;
when the lineage has more boundaries, the page carries `nextCursor`, and
passing it back as `cursor` reads the next one. Reading the whole lineage is
therefore a loop, not a call:

```typescript
let cursor: TransitionPageCursor | undefined;
do {
  const page = await store.identity.transitionsOf(alice, {
    ...(cursor === undefined ? {} : { cursor }),
  });
  for (const transition of page.transitions) {
    console.log(transition.cause, transition.recorded, transition.assertionIds);
  }
  cursor = page.nextCursor;
} while (cursor !== undefined);
```

:::note[What replay and transition history can and cannot tell you]

- **Membership is reconstructed under the current schema.** A `replay` step
  recorded before a kind drop or a `sameIdAcrossKinds` change shows that
  revision as today's schema reads it, not as the schema then in force did
  ([Replay steps](#replay-steps)).
- **Restored transitions are explanations, not replay steps.**
  `transitionsOf` returns the transitions an archival restore brought in;
  `replay` never pairs one with a before/after ([Archival transitions and the
  retention watermark](#archival-transitions-and-the-retention-watermark)).
- **Transaction reads omit pending notes.** On `tx.identity`, both read the
  committed log, so a change the same transaction made is missing until it
  commits ([Inside a transaction](#inside-a-transaction)).
- **Pruned history is gone.** Nothing below the retention watermark is
  retained ([Retention](#retention)).
- **Only captured changes are logged.** Capture sees only writes made after
  `history: true` was enabled ([no
  backfill](/limitations#recorded--system-time-history-true)), so a class
  whose members joined, or were created, before then is not explained by the
  log, and transitions that involved those members can be missing from the
  page.

Every page carries `completeness`, the one place to check whether it is the
whole answer the log can give: it reports the last four, more pages, and
restored transitions discovery could not attribute
([Completeness](#completeness)). Current-schema reconstruction applies to
every replay, so it is not reported per page.

:::

A single call without the loop reads only the first page; a lineage short
enough to fit in one page returns no `nextCursor`, which is what ends the loop.
`completeness` describes one page and is not a loop condition: a reason such
as a retention cut or unattributed restored transitions holds on every page
of the lineage, so a loop that runs "until complete" never ends, and
re-issuing a call without its `cursor` starts again from the first page.

"Oldest first" is by recorded revision, and the two kinds of transition carry
revisions from two different clocks. A transition this graph recorded carries
this graph's revision; one an archival restore brought in keeps the *source*
graph's, so it can list before or after this graph's own rows regardless of
when it happened, and no comparison orders a restored `recorded` against a
native one (`compareRecordedInstants` refuses the pair, and their strings sort
by format, not time). Native transitions are in recorded order among
themselves, and restored ones in their source's order among themselves. Transitions
recorded in one commit share a revision and are listed in the order the commit
recorded them, so two stores that record the same changes list them the same
way; a split, for example, records one transition for each class it leaves
behind. Transitions written by a release before 0.75.1 keep the arbitrary but
stable order they already had within a revision. An
audit timeline that mixes them places each restored transition by
`restored.at`, the destination's wall clock when the restore inserted it, and
each native one by its recorded wall time (`recordedInstantWallTime`, exported
from `@nicia-ai/typegraph/core`):

```typescript
const timeline = page.transitions.map((transition) => ({
  transition,
  at:
    transition.restored === undefined ?
      recordedInstantWallTime(transition.recorded)
    : transition.restored.at,
}));
// A stable sort keeps each restored block in its source order.
timeline.sort((left, right) => left.at.localeCompare(right.at));
```

A lineage is discovered from the reference itself, not only from the class
it belongs to now. A member that has left its class — deleted, retracted
apart, or folded out — is a singleton in current state, and its departure is
noted against the class that survives it, so `transitionsOf` and `replay`
also follow the recorded evidence that once tied the reference to a class:
every `same` assertion that ever named it and, on a folding graph, every node
that ever shared its id. Asking for the history of a deleted node therefore
returns the assertions, folds and the detach that explain it, and `replay`
pairs them with the membership it had at each boundary. Of what that search
finds, only the transitions recorded while the reference was in the class they
name are returned: each candidate boundary is checked against the reference's
class reconstructed just before and at it, the same reconstruction `replay`
pairs each step with. A page therefore reads, beyond the boundaries it returns,
the ones of classes the reference had already left that sit between them.

That evidence is this graph's own recorded history. An archival restore
brings transitions in without the source graph's history behind them, so a
restored transition that discovery reaches from neither side can be neither
tied to the reference nor ruled out. When the graph holds such transitions,
the result's `completeness` says so with an `unattributed-restored` reason
carrying their count, instead of returning a short page that looks complete
(see [Completeness](#completeness)). The reason is absent whenever every
restored transition in the graph belongs to the lineage that was read, and
always absent on a graph that never restored an archive.

A transition that an archival restore brought into this graph — rather than
this graph's own history capture recording it — carries `restored`, whose
`at` is the destination's wall clock at restore time. That is the marker
`replay` itself uses to leave the row out of `steps`, made public so an audit
view can label an imported explanation instead of inferring it from a
revision comparison (see [Archival transitions and the retention
watermark](#archival-transitions-and-the-retention-watermark)). A restored
transition's `recorded` is the *source* graph's instant, so it is typed
`RestoredRecordedInstant` rather than `RecordedInstant`, and neither
`store.asOfRecorded` nor a transition-log `fromRecorded` / `toRecorded` or
`pruneIdentityTransitions` accepts it (a type error, and at runtime a
`ConfigurationError` with `details.code` `RECORDED_ANCHOR_UNBOUND`): an anchor
on this graph at a revision the source allocated would read an unrelated
state. Narrow on
`restored` (the `RecordedIdentityTransition` and `RestoredIdentityTransition`
variants) to tell the two apart. Its class membership on the source graph
cannot be reconstructed here either, so a restored transition is returned on
lineage discovery alone, and counted as `unattributed-restored` in
`completeness` when discovery cannot vouch for it.

| Cause | Fires when |
| --- | --- |
| `assert` | An explicit `same` assertion (or a merge's own union) fused two classes |
| `retract` | A retraction split a class back apart — one row per resulting class whose new canonical the lineage touches, so one `retract` call on a class of three or more members can record more than one transition |
| `fold` | A same-ID fold conducted a newly created or resurrected node into a class |
| `detach` | A class member was deleted (soft or hard), whether it was held by a same-ID fold or by explicit `same` assertions. It therefore also appears on a graph with `sameIdAcrossKinds: "ignore"`, where nothing folds |
| `restore` | A soft-deleted node's undelete brought it back into visibility |
| `window-end` | A class member node's own `validTo` was set, moved or cleared by a node update. An assertion's window never produces it: an assertion ends only by retraction (`retract`), and a node `validTo` that would leave an explicit `same` assertion outside its endpoint's window is refused, so in practice it records a member held by a same-ID fold |
| `kind-drop` | A schema change removed a kind, hard-deleting the identity assertions it touched |
| `schema-transition` | A schema evolution reinterpreted membership under new `sameIdAcrossKinds` or ontology rules |
| `reconcile` | A graph merge applied the assertion or retraction; the transition's `decision` names the branch, the branch ancestry, and the plan and review digests when a reviewed plan was applied (see [Graph merge](/graph-merge/#identity-conflicts)) |

`cause` names the mechanism that moved the membership; `decision` names what
governed it. A graph merge therefore stamps its `decision` on **every**
transition it causes, not only the `reconcile` ones: a class member the merge
deleted is a `detach` and a same-ID peer it created is a `fold`, each carrying
the same branch, ancestry and digests as the merge's `reconcile` rows. A
transition with no `decision` came from an ordinary API write.

### Replay steps

`store.identity.replay(ref, options?)` pairs every transition with the class
membership immediately before and after it, reconstructed through the exact
same historical reader, at the same coordinate, as `store.asOfRecorded`
(`historicalIdentityReconstructionCtes`). A step's `after` is what
`store.asOfRecorded(step.transition.recorded).identity.membersOf(ref)`
answers, and its `before` is the read one revision earlier *from the same
valid instant* — revision − 1 seen from the instant this step was recorded at
— so the only thing that differs between a step's `before` and `after` is
that one commit. That is not always `asOfRecorded` of the previous commit:
that read is seen from the previous commit's own valid instant, so when a
validity window lapsed between the two commits it can still show the member
the lapse removed, and the previous step's `after` shows it too. Replay is
not a second copy of membership. The transition log carries no members of its
own; it is an explanation layer over the one reconstruction path every
historical read already goes through.

A step's `before` and `after` can be equal. A class is structural: a node whose
validity window has already ended can still be asserted into one, and it then
connects the class without being a visible member of it. The assertion that
joins such a node, and the delete or retraction that later removes it, each
record a transition, because the class changed, while the members a read
returns stay the same. `transitionsOf` lists those transitions too. Compare a
step's `before` and `after` when only visible changes matter.

Two consequences of sharing that coordinate:

- **Each step is read from the valid instant its own commit was recorded
  at.** A validity window that was still open then stays open in that step,
  however long after it lapses you ask for the replay, so the same step
  always returns the same `before` and `after`. A `window-end` transition
  records that a window was given an end; the member leaves in valid time,
  which `store.asOf(...)` shows, not in the step.
- **Each step is read under the graph's current schema.** A step recorded
  before a `sameIdAcrossKinds` flip or a kind removal shows that revision as
  today's profile and kinds read it, so a `kind-drop` or `schema-transition`
  step can show the same membership before and after.

On a bulk write, each transition's `assertionIds` name only the `same`
assertions with an endpoint in that transition's class.

```typescript
const { steps, completeness } = await store.identity.replay(alice, {
  limit: 100,
});
for (const step of steps) {
  console.log(step.transition.cause, step.before, "→", step.after);
}
```

`options.fromRecorded` / `toRecorded` bound the range by recorded instant.
Each must be an instant this graph allocated: another graph's instant is
refused with `GraphAllocationMismatchError`, and a legacy unowned one or a
restored transition's `recorded` with `RECORDED_ANCHOR_UNBOUND` — the same
ownership check `store.asOfRecorded` applies.
Bounding the ANSWER never bounds the LINEAGE SEARCH: discovery always walks
the whole log, because the note that names an earlier class canonical
routinely sits above the requested window (the walk starts at the node's
current canonical and hops backwards). A window that returned nothing would
otherwise be indistinguishable from a lineage that genuinely had no
transitions in it.

`options.limit` (default 200, an integer from 1 to 2000 — anything else is a
`ValidationError`) caps the number of BOUNDARIES one page returns. Both
`replay` and `transitionsOf` page rather than refuse: a capped result carries
`nextCursor`, naming the first boundary it stopped short of, and passing that
back as `cursor` reads the next page. They page on
identical boundaries, so a `replay` page and a `transitionsOf` page taken
with the same options always stop at the same boundary — though `steps` can
be shorter than `transitions` on that page (see below): `nextCursor` names
where the page stopped, not how many revisions it covered.

`nextCursor` addresses the transition log only. When the boundary it names
holds a restored row (see [Archival transitions and the retention
watermark](#archival-transitions-and-the-retention-watermark)), the revision
it names was minted by the *source* graph's clock, not this graph's. It is a
`TransitionPageCursor`, not a recorded instant: pass it only as the next
call's `cursor`. `store.asOfRecorded` does not accept it (a type error), and
`fromRecorded` / `toRecorded` refuse one at runtime with a `ValidationError`
rather than reading it as a window bound. A `cursor` that is not a page
cursor is refused the same way. A cursor is bound to the reference whose
lineage it pages: passing one returned for `alice` to a read of `bob` is
refused with a `ValidationError` rather than silently skipping every boundary of
`bob`'s below the revision it names. It is bound to the graph that returned it
as well: a cursor another graph returned, even for a reference with the same
kind and id, is refused with `GraphAllocationMismatchError`.

A cursor is a position within the windowed lineage, so it composes with
`fromRecorded` / `toRecorded` by intersection: the page starts at the later of
`fromRecorded` and the cursor and ends at `toRecorded`. Re-issuing a cursor
with a different window is therefore well defined, not an error.

The same loop drives `replay`: pass `page.nextCursor` back as `cursor`
until it comes back `undefined`, choosing `limit` per page as the consumer
needs (the loop above takes the default).

Refusals the transition log cannot answer are `IdentityReplayError`s
(`import { IdentityReplayError } from "@nicia-ai/typegraph/identity"`;
`details.code` carries the code). Both `replay` and `transitionsOf` throw
`IDENTITY_REPLAY_REQUIRES_HISTORY` on a store opened without `history: true` — there is nothing for them to
annotate. On a backend that owns recorded time itself (engine-native), they
throw `IDENTITY_REPLAY_ENGINE_NATIVE_UNSUPPORTED` even with `history: true`:
TypeGraph captures no recorded history there, so it keeps no transition log.

`replay` and `transitionsOf` live on `store.identity` and `tx.identity`
only, never on a coordinate-pinned read lens (`store.asOf(t).identity`,
`store.snapshot().identity`): both answer **across** every recorded
coordinate, which a lens pinned to one coordinate cannot honor.

Restored transitions are never `steps`, but they are always
`transitions` — see [Archival transitions and the retention
watermark](#archival-transitions-and-the-retention-watermark) for the marker
that tells them apart. A `replay` page counts the ones it left out as
`restored-not-reconstructed` in its `completeness`.

### Inside a transaction

On `tx.identity` specifically, both are the one read on the transaction
facade that is **not** read-your-writes: they read the transition log table
directly, while a note for a write made earlier in the same transaction sits
buffered in the capture session until the transaction commits. `tx.identity
.assertionsOf(ref)` sees a pending `assertSame` immediately; `tx.identity
.transitionsOf(ref)` does not see the transition it noted until after
commit, when `store.identity.transitionsOf(ref)` does. While the transaction
holds such changes for the graph, every `tx.identity.transitionsOf` and
`tx.identity.replay` page reports `pending-transaction-notes` in its
`completeness`. The flag is graph-wide: it says the transaction changed some
class in this graph, not that the change touched this reference's lineage. A
write that changes no class, such as creating a node with no same-ID peer,
does not raise it.

```typescript
await store.transaction(async (tx) => {
  await tx.identity.assertSame(alice, bob);
  await tx.identity.assertionsOf(alice); // includes the pending assertion
  await tx.identity.transitionsOf(alice); // does NOT yet include its note;
  // its completeness reports "pending-transaction-notes"
});
await store.identity.transitionsOf(alice); // now includes it, post-commit
```

### Completeness

Every `transitionsOf` and `replay` page carries `completeness`, which is
either `{ status: "complete" }` or `{ status: "partial", reasons }`. A
complete page is the whole answer the transition log can give for that
reference and range; a partial one lists every reason it is not, in this
order:

| `reason` | Carries | Holds when |
| --- | --- | --- |
| `more-pages` | `nextCursor` | `limit` capped the page; the same cursor is on the page as `nextCursor` |
| `retention-truncated` | `before` (a `RecordedInstant`) | The range starts below this graph's [retention watermark](#retention), so its history below `before` is gone. `before` is the instant the prune was made at: pass it as `fromRecorded` to read the range the prune left whole |
| `restored-retention-truncated` | `before` (a `RestoredRecordedInstant`) | An [archival restore](#archival-transitions-and-the-retention-watermark) brought in a log its source had already pruned below `before`, and the range starts below it. `before` is on the source's axis and is compared by raw revision, as the range is compared with restored rows; graph-wide, like the source's own watermark |
| `erased` | `floor` (a `RecordedInstant`) | [`store.erase()`](/schemas-stores#storeerasereferences) removed recorded history up to and including `floor`, and the range does not start after it. Removed assertions and entries are missing from the page, and nodes that only an erased node linked are shown apart. Graph-wide: nothing says which lineages an erased node was in. A range that starts after `floor` is not affected |
| `unattributed-restored` | `count` | The graph holds restored transitions lineage discovery could neither tie to the reference nor rule out; graph-wide, so the same on every page |
| `uncaptured-members` | `count` | Members of the reference's current class arrived through writes capture never saw (made before `history: true` was enabled, or bypassing capture): the member's node has no recorded version, or no recorded evidence ties it to the reference. Transitions that involved them can be missing from the page. Not reported alongside `pending-transaction-notes` |
| `restored-not-reconstructed` | `count` | `replay` only: this page's restored transitions, which are in `transitionsOf` but not in `steps` |
| `pending-transaction-notes` | — | `tx.identity` only: the transaction has made identity changes to this graph that the log does not hold yet (see [Inside a transaction](#inside-a-transaction)) |

```typescript
const page = await store.identity.transitionsOf(alice);
if (page.completeness.status === "partial") {
  for (const entry of page.completeness.reasons) {
    console.log(entry.reason);
  }
}
```

`completeness` does not report that a step was read under the current schema
(see [Replay steps](#replay-steps)): that holds for every replay.

`uncaptured-members` is read from the current class, so it cannot see a
change made before capture was enabled that the class no longer shows (a
pre-capture merge that has since been undone), or a captured change that
involved a node before capture first recorded the node. On a graph with data
written before `history: true` was enabled, `complete` covers only what
capture recorded.

### Retention

Retained transitions are pruned only on explicit operator action — there is
no automatic retention policy. `beforeRecorded` must be an instant this graph
allocated, such as one `store.recordedNow()` returned or a native
transition's `recorded`: another graph's instant, a legacy unowned one and a
restored transition's `recorded` are refused before anything is deleted, by
the same ownership check `store.asOfRecorded` applies.

```typescript
import { pruneIdentityTransitions } from "@nicia-ai/typegraph/identity";

await pruneIdentityTransitions(store, { beforeRecorded: someEarlierInstant });
```

A prune deletes every transition strictly before the given recorded instant
and advances the graph's retention watermark monotonically — pruning at an
earlier point than the current watermark is a successful no-op, never a
rollback. Per the same rule `rebuildIdentityClosure` follows, **a prune does
not advance the content revision**: it destroys retained explanation, never
truth, so branch staleness tracks truth, not explanation.

The watermark states that history below it is gone, so it can never sit above
history the graph has yet to record. A prune accepts a `beforeRecorded` up to
the revision the graph's next commit will take (`store.recordedNow()` plus
one, which prunes everything this graph has recorded), or one past the highest
retained transition when an archival restore brought in rows carrying higher
revisions from another graph. A `beforeRecorded` beyond that is refused with
`IDENTITY_PRUNE_BEYOND_RECORDED_CLOCK` and changes nothing.

Restored rows keep the revision their source graph minted, so a prune removes
them by that raw revision number alongside native rows. The returned
`prunedBeforeRevision` and the watermark itself never rise above the
revision the graph's next commit takes, even when the prune deleted restored
rows with higher revisions: the watermark describes this graph's own history,
and installing a higher one would report its later commits as already pruned.

Once anything has been pruned, both `replay` and `transitionsOf` report the
gap rather than silently answering from an incomplete log: a page whose range
starts below the watermark carries a `retention-truncated` reason in its
`completeness`, naming as `before` the instant the prune was made at (the
watermark revision with that instant's recorded time, never the prune's own
wall clock), so `fromRecorded: before` reads the retained range as complete. A page whose range starts
at or above it (a `fromRecorded` there, or a later page's `cursor`) does not.
`replay` additionally refuses a range that lies entirely below the watermark
with `IDENTITY_REPLAY_HISTORY_TRUNCATED`, since it has no step to pair;
`transitionsOf` answers that range with a page holding no transitions of this
graph's own (restored rows keep their source revisions, so some can still
fall in the range) that reports the cut.

`store.erase()` also removes entries from the log, those that name an erased
node. It does not move the watermark: pages report it as `erased`, and a range
that lies entirely below the erasure is answered with what is left, never
refused.

## Identity-expanded traversal

Traversal expansion is per hop and defaults off:

```typescript
const results = await store
  .query()
  .from("Person", "person")
  .traverse("authored", "edge", { includeIdentityMembers: true })
  .to("Document", "document")
  .select((ctx) => ({ edge: ctx.edge, document: ctx.document }))
  .execute();
```

The hop considers coordinate-visible members of the source class, returns the
physical edge and target rows, preserves their provenance, and deduplicates a
physical edge within the step — with one legitimate exception: a self-inverse
edge (`inverseOf(edgeKind, edgeKind)`) traversed with `expand` between two
identity-folded peers can yield the same physical edge twice, once per
direction/target it matches through the fold. That is not a dedup bug; the
edge genuinely satisfies the traversal from both of its endpoints. Recursive
traversal supports the same option.
TypeGraph does not perform automatic graph-wide expansion and collection reads
such as `getById` have no identity option.

Both coordinates reach the candidate edge the same way — an ordinary indexed
equality on the class member, never a membership test evaluated per candidate
edge. How each one reaches the class differs, because what a class costs to
compute differs.

At the **current** coordinate the maintained closure already *is* the class
relation, so each traversal step seeks into it from its own frontier rows: the
frontier row's class through the closure's primary key, that class's members
through the class index, each member's node for its visibility. Cost is
proportional to the frontier and the size of its classes — never to how many
identity classes the graph holds. Measured on SQLite with *n* Person nodes, each
folded with a Company and an Alias peer sharing its id (a three-member class per
source), all *n* acting as source rows and every edge leaving the Company peer:

| source rows | fan-out | matching edges | before | after |
| --- | --- | --- | --- | --- |
| 250 | 1 | 250 | 67 ms | 6 ms |
| 1000 | 1 | 1000 | 1077 ms | 9 ms |
| 2000 | 1 | 2000 | 4616 ms | 19 ms |
| 1000 | 8 | 8000 | 8611 ms | 13 ms |
| 500 | 200 | 100,000 | 51,602 ms | 77 ms |

Growth is linear in graph size where it used to quadruple per doubling: the hop
no longer evaluates membership per candidate *(source row, edge)* pair. The
number to plan around is the last row — a hundred thousand matching edges over a
five-hundred-row frontier is where the old per-source rescan dominated.

A **historical** hop — one under `asOf`, `asOfRecorded`, or a non-current
`view()` — cannot use the materialized closure, because the closure represents
only the present. Its rows come from a reconstruction of identity classes out of
the assertion ledger, and under `sameIdAcrossKinds: "fold"` that reconstruction
also has to consider the structural same-id relation, which is proportional to
the number of live nodes in the graph. No frontier row narrows that fixed point,
so it is built once per statement into a materialized relation every traversal
step joins. Measured on the narrow-edge fixture that isolates the term (SQLite,
*n* Person nodes each folded with a Company peer, all *n* acting as source rows,
fan-out 1):

| *n* | before | after |
| --- | --- | --- |
| 250 | 122 ms | 7 ms |
| 500 | 486 ms | 7 ms |
| 1000 | 1984 ms | 14 ms |
| 2000 | 8261 ms | 28 ms |

Growth is linear in graph size where it used to quadruple per doubling.

The caveat that remains is the historical one, and it is worth planning around: a
past-coordinate hop rebuilds the whole graph's classes even when you asked about
one node, so its floor is a pass over the identity population regardless of how
narrow the frontier is. A **current** hop has no such floor — a single-start-row
hop over 50,000 folded triples measures 1 ms on SQLite against 387 ms when the
class relation was still built graph-wide, and nine unrelated 501-member classes
cost it nothing at all (0.5 ms on SQLite, 2.4 ms on PostgreSQL, against 564 ms
and 568 ms). Pick the coordinate you actually need: reading the present is the
cheaper question by a wide margin.

## Interchange and branch merge

Interchange format `3.0` optionally carries an identity section. State export
(the default) includes current assertions. Import into a populated target is
target-oriented: an existing current semantic pair keeps its target assertion
ID and `validFrom`. Working-copy branch cloning imports into an empty target and
preserves source IDs and `validFrom` exactly.

```typescript
const state = await exportGraph(store, { includeTemporal: true });
const archive = await exportGraph(store, {
  identityMode: "archival",
  includeDeleted: true,
});
```

Identity-enabled exports default `includeTemporal` to `true`, because importing
identity truth must prove that both endpoints existed throughout each assertion
window. Explicitly setting `includeTemporal: false` on an identity-enabled graph
is refused.

Archival mode also includes ended assertions. Those rows are restored after
shape validation and do not affect current closure. An ending a node deletion
caused carries that node as `endedBy`, so a round-trip preserves why each
assertion ended and not merely that it did; import rejects an `endedBy` on an
open assertion, or one naming a node that is not an endpoint of the assertion
it ends. Ended assertions can
reference soft-deleted nodes, and by default (`includeDeleted: false`) export
joins every assertion against its endpoints' live rows — an assertion with a
soft-deleted endpoint is silently **dropped from the export entirely**, not
carried with a dangling reference. Pair `identityMode: "archival"` with
`includeDeleted: true` to keep those assertions in the archive. Interchange
documents carry no `deletedAt` field, so a node exported only because of
`includeDeleted: true` re-imports as **live** — an `includeDeleted` archive
resurrects its soft-deleted nodes on import rather than restoring them as
deleted. Weigh that trade-off deliberately for a backup: without
`includeDeleted`, soft-deleted endpoints and the assertions that reference them
are silently absent; with it, those nodes come back alive. Recorded side
tables are not part of interchange.

### Archival transitions and the retention watermark

On a `history: true` graph, an archival export additionally carries every
retained transition (see [Replay and identity history](#replay-and-identity-history)
above) and, when the source has ever pruned, the source's own retention
watermark:

```typescript
const archive = await exportGraph(store, {
  identityMode: "archival",
  includeDeleted: true,
});
archive.identity?.transitions; // every retained transition, verbatim
archive.identity?.retention; // { prunedBeforeRevision, prunedBeforeRecordedAt } — absent if nothing was ever pruned
```

State export and working-copy branch cloning carry **no** transitions —
a clone's own history starts at its clone revision, and current-truth state
export is not a backup of explanation. `state`-mode identity import refuses
a document naming a `transitions` section (`IDENTITY_STATE_IMPORT_TRANSITIONS`)
or a `retention` watermark (`IDENTITY_STATE_IMPORT_RETENTION`) with a
`ValidationError`, before the import writes anything; a stream is refused at
its header.

Restoring a `transitions` section validates **shape only**: a known cause, a
well-formed `{ kind, id }` reference on every `class` / `priorClass`, a
non-decreasing `recordedRevision` sequence across the array
(`IDENTITY_IMPORT_TRANSITIONS_NOT_MONOTONE`), and a `transitionId` that names
one row only (`IDENTITY_IMPORT_TRANSITIONS_DUPLICATE_ID`). `importGraph` checks it before
writing anything. `importGraphStream` checks each `identity-transitions` chunk
when it arrives, against the chunks before it as well as within itself — after
the stream's node, edge and assertion chunks have committed, since by protocol
the transitions come last. It never
touches the target's closure and never re-derives membership — the rows are
inserted verbatim, carrying the source's own revision numbers and
timestamps, because a restore records history, it does not relive it.

A document (or stream) naming a `transitions` section, or carrying a
non-zero `retention` watermark, into a target opened without `history:
true` is refused with `IDENTITY_REPLAY_REQUIRES_HISTORY` — there is nowhere
for `transitionsOf` / `replay` to ever read those rows back from. Both
`importGraph` and `importGraphStream` refuse this **before writing any
node, edge, or identity assertion** — `importGraphStream` reads the
streaming header's `hasTransitions` announcement to know this before the
`identity-transitions` chunk itself, which by protocol always arrives last,
ever reaches the target. This is a **breaking change**: an archival export
of a `history: true` source that carries retained transitions or a
retention watermark now requires the restore target to also be opened with
`history: true` — previously the transitions section did not exist at all,
so nothing was silently dropped, but it also could not throw. Open the
restore target with `history: true` if it needs to accept archival exports
from a history-enabled source. A zero `retention` watermark records that the
source never pruned, restores nothing, and is accepted by any target.

A stream whose header announces a restore — `hasTransitions`, or a non-zero
`retention` watermark — but that ends without an `identity-transitions` chunk
(a truncated stream, or a writer that left the trailing chunk out) is refused at
its end with a `ValidationError` (`IDENTITY_IMPORT_STREAM_TRANSITIONS_MISSING`).
Its earlier chunks have committed by then, but accepting it would report success
with neither the transitions nor the watermark the header promised.

Restoring an archive that carries a live identity assertion also performs
that assertion as a real write on the target, so `history: true` records one
native (unmarked) transition for it beside the restored rows — on an empty
target as much as on one that already held the nodes. Every restored row is
marked as such, regardless of what the source graph thought of it: a restore
always inserts rows this graph did not record itself. The marker is public — `transitionsOf` returns it as
`transition.restored.at`, the destination's wall clock at restore time — so
an audit view can label an imported explanation. It is a wall clock and not a
`RecordedInstant` because a restore records history without reliving it: it
never advances the destination's own recorded revision counter, so there is
no revision on this graph's axis to pair the timestamp with. `replay` uses
that same marker — never a comparison against
`recordedRevision` — to decide whether a row may be paired with a
reconstructed before/after snapshot, because a restored row's revision is
minted by the *source* graph's own clock and interleaves arbitrarily with
this graph's; no floor on this graph's axis could tell "restored" from
"native" by number alone. `replay` over a restored archive therefore answers
`transitionsOf` fully but excludes every restored transition from `steps` —
an honest omission rather than a replay that pairs a restored transition
with a fabricated before/after reconstructed from the destination's own,
unrelated state.

`retention` names the raw `recordedRevision` below which the `transitions`
section is missing rows that were pruned before the export, with the recorded
time of the instant the prune was made at. It is carried whenever the source
had pruned, or had itself restored an archive whose source had: a re-export
carries the higher of the two cuts, since every row of the section is read on
the next destination by its raw revision. An erasure on the source counts as
such a cut, one revision above the erasing one, whose own entries it removed.

A restore records that cut as the destination's **restored** cut and never
touches the destination's own retention watermark: the restored rows' history
is what was pruned, on the source's axis, and nothing of the destination's own
timeline is. `transitionsOf` and `replay` then report it as the
`restored-retention-truncated` completeness reason, naming the cut as a
`RestoredRecordedInstant` (the restored form of the instant the source
reports as its own `retention-truncated` cut), on every page whose range
starts below it. Like the source's own watermark it is graph-wide: the
restore cannot say which lineages the source's prune touched. A restore of an
archive that carries no `retention` reports nothing of the kind, and the
destination's own history — older or newer than the restore — is never
reported as pruned by a restore. A later restore can only raise the restored
cut, never lower it. Either way, the cut is a coarser, separate signal from
the per-row marker above — it is never what decides whether one row's
transition may appear in `steps`.

A pruned archive restored into a graph that has its own history therefore
reads, for the restored lineage, `partial` with `restored-retention-truncated`
— the same truth the source reports — while the destination's own lineages
carry no `retention-truncated` for anything the destination did not prune.

Re-importing an archive whose rows are already on the target keeps those
rows, so a repeated restore is idempotent.

Archival transitions export is always **whole-graph**: unlike assertions,
`exportGraph`'s `nodeKinds` filter does not scope the transitions section.
Pairing a `nodeKinds`-filtered archival export with a target that never
receives the excluded kinds' nodes can restore transitions naming class
references the target does not have — shape validation accepts them, since
it checks reference shape, not referential presence.

Graph merge includes identity truth in staleness fingerprints and diffs.
Duplicate current assertions use the earliest `validFrom`, then the
code-point-smallest assertion ID — unless one candidate is already committed
on the target with the exact staged truth, which always wins: the applier is
idempotent per semantic pair, so a challenger could never actually be
written. A node deletion cascades into ending the assertions touching it, at
the node's own deletion instant, and records the deleted node on every row it
ends — so the diff reads which endings that deletion caused and stages each
one with its cause, however close in time the branch's own retractions
fell. A merge that lands the deletion ends those rows on the target at the
instant the branch's deletion ended them, as it does a branch's retraction,
and records the same cause. When a delete/modify
conflict resolution keeps the node, an ending is dropped along with the
overruled deletion that caused it (reported as
`identity:deletion-overruled`), while a retraction a branch made itself
survives the deletion being overruled — including one the deleting branch
made before deleting the node, even in the deletion's own millisecond. A hard
delete removes the assertion rows outright, taking the recorded cause with
them and leaving nothing to separate cause from intent, so those endings count
as cascades. `merge()` detects identity conflicts at plan
time and returns them as a typed `IdentityMergeConflictError` — direct
opposing relations on one endpoint pair, transitive contradictions reached
through a chain of `same` assertions no single branch wrote, contradictions
with the target's history (rows it had ended, and rows the merge retracts, over
the time they held), retract/reassert races, and a still-current assertion over
a node another branch deleted. A
retraction and a reassertion of one pair are convergent, and merge cleanly,
only when every branch that retracts the pair also reasserts it; a branch that
only retracts it while another retracts and reasserts it is a race. Only an
assertion that still holds counts as a reassertion or conflicts with a
branch's deletion: one a branch retracted, or ended by deleting an endpoint,
lands as history. A node an incremental target deleted after the fork refuses
every branch assertion over it, ended or not. This is mechanical truth propagation, not semantic entity
reconciliation. Plan time is the early surface, not the only one: any
identity refusal that still escapes to the applier inside the commit
transaction is translated into the same typed `IdentityMergeConflictError`,
with the original error preserved as its cause and no retry suggestion, since
re-planning against an unchanged target refuses again (identity environment and
storage-corruption codes pass through untranslated — they are not statements
about merge truth). See
[`IdentityMergeConflictError`](/errors/#identitymergeconflicterror)
for the exact `merge()` signature and how to catch it.

### Independent targets and assertion IDs

`mergeIncremental()` accepts a target that has moved on from the branches'
fork point, so a branch's assertion IDs can meet a ledger that assigned those
IDs independently. Snapshot `merge()` still requires its target to match the
branches' base@V exactly, but the same by-ID contract governs the divergence
a branch can create within its own lineage (hard-delete/recreate replacement)
and the plan→commit window. The contract is by ID, on complete truth:

- **One assertion ID, one complete truth.** A planned assertion whose ID the
  target's ledger — ended rows included — already binds to a different
  complete truth (relation, endpoints, validity) refuses at plan time as
  `IdentityMergeConflictError`. An exact match is applied idempotently.
- **Retractions carry the truth they retract.** A branch retraction ends the
  target's current row for its ID only when that row *is* the truth the
  branch retracted. When the target reuses the ID for different truth, the
  retraction is skipped and reported in `MergeReport.dropped` as
  `identity:retraction-target-mismatch` — the branch's own assertion is
  already absent from the target, and ending the target's unrelated row
  would delete truth the branch never saw.
- **Truth replacement is a conflict, not a silent keep.** Within one lineage
  a branch can legally rebind an assertion ID by hard-deleting an endpoint
  (which physically removes the row) and importing the ID for different
  truth. The diff stages that replacement as a retraction plus a new
  assertion; because the target's ledger still holds the ID's prior truth in
  an ended row, the plan-time one-ID-one-truth check refuses it typed rather
  than silently keeping either side's truth.
- **The commit re-verifies IDs.** Both commit modes re-read every planned
  assertion and retraction ID inside the commit transaction and refuse
  plan→commit drift as `BaseVersionMismatchError` — retrying recomputes the
  plan from current state. One deliberate exception: a planned retraction
  whose row another writer already ended is accepted as a no-op, not drift.
  `MergeReport.merged.identity` reports the rows the applier actually
  created and ended; idempotent skips are excluded.
- **The commit proves the result, not the plan.** After its identity writes,
  and still inside the same transaction, a merge re-derives the identity
  classes it touched from the written state and refuses a contradiction there
  as `IdentityMergeConflictError` — so a plan validated against state that has
  since moved cannot leave a contradictory ledger behind. The whole merge rolls
  back; there is no partial commit. If the derived classes disagree with the
  materialized closure, the closure is rebuilt inside the same transaction and
  the check re-runs, which repairs a lagging closure atomically with a merge
  that is otherwise sound.

## Operational notes

On PostgreSQL, every identity-affecting node write on an identity-enabled graph
serializes on a per-graph advisory transaction lock: at most one writer per
graph proceeds at a time. This is a correctness guarantee for the assertion
ledger and closure, and it is also a throughput ceiling — concurrent writers to
the same graph queue behind the lock. Writes to other graphs, and all reads,
are unaffected.

First-time enablement is heavier than steady state. It takes a `SHARE` lock on
the shared nodes table, which briefly blocks writes for **every** graph in that
database, and it loads the whole graph to build the initial identity closure.
Plan enablement for a quiet window on large databases. `evolve()` on an
identity-enabled graph re-runs the same closure rebuild, so schema evolution
carries a comparable one-time cost proportional to graph size.

Changing `sameIdAcrossKinds` is a **breaking** schema change — a `fold`↔`ignore`
flip rewrites the materialized identity closure and changes every
`areSame`/`membersOf`/`includeIdentityMembers` answer against existing data —
so it requires the same explicit `migrateSchema()` opt-in as any other
breaking change; it never auto-migrates silently. Identity-relevant ontology
changes (`disjointWith`, `equivalentTo`, or `subClassOf`) are likewise
persisted semantic migrations, not a local runtime toggle.
`createStoreWithSchema` and explicit `migrateSchema()` both rebuild and
validate the closure atomically with the schema commit that carries the
change. While the flip is unapplied, store construction refuses with
`ConfigurationError` details code `IDENTITY_PROFILE_MIGRATION_PENDING`
whenever the identity change is the only breaking one in the diff; a
migration that also breaks other schema surfaces raises the generic
`MigrationError` enumerating everything. First-time identity *enablement* (`autoMigrate: false` on a graph
newly declaring `identity: { ... }`) is a safe, additive change, and
`createStoreWithSchema` refuses to return a Store while it is pending with
`ConfigurationError` details code `IDENTITY_ENABLEMENT_PENDING`. The very
first schema commit of an identity-enabled graph is an enablement too: a
legacy database populated through an unmanaged `createStore` gets the same
atomic fold scan, contradiction validation, and closure build during
initialization — an empty database just makes them cheap no-ops.

## Migrating from type-level factories

The ontology factories `sameAs(A, B)` and `differentFrom(A, B)` were removed
(see
[Upgrading past the removed `sameAs`/`differentFrom`/`metaEdge()` APIs](/schema-evolution#upgrading-past-the-removed-sameasdifferentfrommetaedge-apis)):
they related **types**, not individual rows, and `differentFrom` never
enforced instance identity. To migrate code that used them for identity
purposes:

1. Add `identity: { sameIdAcrossKinds: "fold" }` to the graph.
2. Open it with `createStoreWithSchema` so the capability is persisted and
   existing cross-kind same-ID groups are validated and materialized.
3. Replace type-level facts with `store.identity` assertions between concrete
   node references.
4. Use `equivalentTo` or `disjointWith` when the intended relation is genuinely
   between kinds — `equivalentTo` is a drop-in replacement for `sameAs`.

On PostgreSQL, first-time enablement waits for in-flight node writes before it
builds the initial identity closure. Quiesce or restart any store instances
that were opened with the identity-disabled schema before allowing writes to
resume; stale instances do not participate in identity locking.

Identity requires interactive atomic transactions. Bundled SQLite and
PostgreSQL drivers support it; Cloudflare D1 and `drizzle-orm/neon-http` reject
an enabled graph with `ConfigurationError` details code
`IDENTITY_REQUIRES_ATOMIC_BACKEND`. Identity-disabled graphs continue to work
on those drivers.

Durable entity handles, identity-group IDs, semantic reconciliation, automatic
OWL property substitution, and graph-wide identity expansion are reserved
future capabilities and are not implied by this profile.
