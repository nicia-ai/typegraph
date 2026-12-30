# Transaction execution and ownership

## Decision

Graph definitions describe valid entities. A Store resolves policies and reusable write behavior. A native
transaction owns its pinned connection, isolation observations, locks and pending effects. An operation
supplies inputs and receives a result. Reusing behavior across transactions must preserve that separation.

A serialized driver resource has one queue across wrappers. A root statement takes a slot until its dispatch
settles. A transaction takes the slot before opening and releases it after commit or rollback settles. A
pinned statement uses the transaction's existing gate. Making it queue behind a root statement that needs the
same slot would deadlock. Independent pool checkouts can proceed concurrently.

Async context detects a submission that would wait for itself. Only the current live acquisition counts.
Without context, contention on an active connection is refused. An export can suspend outside its producer's
context, so the holder also records whether the frame serves a snapshot. Finish the iterator or call its
return method before reusing the connection.

Close a managed SQLite or PGlite backend after awaiting outstanding Store calls. Physical shutdown queues
behind work already admitted to the connection. A transaction cannot wait for its own connection to close.
End caller-owned transactions and finish or cancel active exports before closing. A successful close
prevents every wrapper from sending more work on that resource. A borrowed wrapper cannot close its peer's
connection.

Use transaction-bound collections inside callbacks. Use the adapter's witnessed native handle for adoption. A
root operation refuses to enter a caller's active SQLite or PostgreSQL transaction when the driver reports
that state. Drivers without a transaction status signal require the caller to keep raw transactions separate.
Supply a shared resource declaration for serialized drivers the adapter cannot identify. A declaration does
not attest to a live transaction.

When SQLite uses manual BEGIN and exposes a transaction status probe, TypeGraph gives the callback a
distinct Drizzle view for that transaction. Building a backend over this view binds it to the same session.
A new root over the original database still uses the connection queue. Once the callback returns, new
Store and bound backend calls are refused while admitted calls finish. A new manual BEGIN through the
view is refused. Use the existing transaction for the rest of the operation.

Keep raw SQL, prepared statements and driver references within the callback. A separately extracted driver
is under application control. For a caller-owned SQLite transaction, bind after BEGIN and discard
the binding before COMMIT or ROLLBACK. If the driver reports transaction state, the Store checks
the original binding before handing out a context, invoking the callback and reporting success.
Wait for the entire adoption promise before ending the transaction, even for an empty callback.
A PGlite binding checks its original transaction client before dispatch, even after another transaction
starts. A closed client refuses dispatch with `TransactionClosedError`. A Store call can refuse earlier
with `TransactionDoomedError` if it already observed a transaction abort. In that case the cause remains
available after rollback. An open client still needs a SQL probe after an ambiguous
failure because an open PostgreSQL transaction can be aborted.

An idle observation or a new TypeGraph BEGIN permanently retires
earlier bindings on that connection. SQLite's open flag cannot detect a raw COMMIT or ROLLBACK followed
by another raw BEGIN between observations. Leave transaction control to the opener.

An immutable bundled backend can bind methods as they are requested. Each extracted method retains its
original session and holds admission until its whole operation settles, including gaps between statements.
For private SQLite and PostgreSQL bindings the Store installs those holds through the transaction gate,
before any member escapes. Only the original adopter can select this path. Direct adapter calls and
decorated adopters retain an independent binding with its own holds, even outside the Store.
The gate builds the immutable factory command port on first use. Custom ports keep their binding-time snapshot.
A recorded overlay keeps the command slot private until a read or descriptor lookup requests it.
Before returning the view it carries the issuing session’s identity from the underlying gate.
A typed collection write over the session’s original bundled gate supplies its issuer, capture sink and
lock hooks directly to the requested mutation. Only a command needs a command view. Each detached
method keeps the operation that issued it. A nested decorator, custom backend or borrowed operation
that already has a projection keeps that projection’s binding rules.

A lazy backend keeps its target in a private field on the exact proxy. Each family of operations keeps
its shared initialization result on the binding's own context. Long-lived weak maps can keep both sides
of these cycles alive across minor collections. All module copies use the same private slot for proxy
identity. A wrapper or prototype child cannot inherit it. Keep development builds at the same registry
layout within a process. Incompatible layouts refuse to share transaction evidence.

SQLite projection callbacks call a resolver after checking their requirements. A method avoids keeping
the binding alive through an accessor descriptor. Other consumers, such as vector operations, can still
request the same contribution service independently.

A statement belongs to the operation that issued it. The gate captures that operation before calling the
driver and carries it through success and failure. A sibling may start or finish while the result is
pending. Looking up the active operation again at settlement could lose the write or charge it to a
different call. If the issuing call fails after a write, the transaction must roll back unless a savepoint
already restored the affected state.

For synchronous SQLite, preparation and logging can run caller code. Verify the transaction is still
open after those callbacks, before sending a prepared statement. Use the original Drizzle methods when
the adapter needs to inspect the session. A SQL template can outlive the binding. Its prepared driver
statement and the permission to send it belong to the current binding.

PostgreSQL batches lock the distinct endpoints in canonical order before changing cardinality claims or
sending split inserts. A single claim-free insert can lock its own complete set. Input order still governs
returned rows. Applications that compose several writes in an explicit transaction must order those writes
consistently.

A PostgreSQL batch creating nodes with caller-supplied IDs and unique claims can still deadlock with a
concurrent single create. Locking existing rows cannot reserve absent IDs. The batch may hold a claim while
waiting to insert an ID that the other operation inserted before requesting that claim. The same crossing
occurs on 0.76. A root batch reports a transaction conflict with the original database error and one attempt.
Retry the complete operation after rollback. An application transaction must be retried by its owner.

## Mutation execution

Collections call shared node and edge methods. Each private port retains the context and hooks of its own
Store or transaction surface.

A write plan states the constraints and identity coordination an operation requires. Reusable row programs
receive their inputs separately from a `WriteAttempt`. Node and edge creates and
managed updates use this interface directly. Batch, import and composition callbacks consume the same attempt. The plan
does not capture an open transaction. A graph registration, custom receiver or capability affected by a
validator must still be checked at the point where it can change the decision.

The transaction boundary owns retries and settlement. It acquires the schema and graph fences. The executor
acquires any required identity lock, then mints one attempt with the read projection, write session, issuing
operation, transaction mode, graph lock and revision advance. The session shares row implementations across
attempts. Its dispatch caches and any pending-read overlay stay with that attempt. A retry goes through the
same program with a new attempt. A proven single-statement create can start directly on a durable root.
A request for a transactional fallback stays inside the original operation hooks.

A recorded write binds only those members an operation observes. Its private slots belong to one view and
the command port still captures that view’s issuer. Descriptor reads and detached calls see the same bound
function. Custom backends keep their own member discovery and receiver rules. The recorded sink observes
actual changes and supplies after-images to the flush. A rejected call can have written before it failed,
so it needs rollback or independent evidence of no change before execution may continue.

For a single returned node, the portable insert resolves just the returning member. The claim owner
checks live claims again at dispatch. An empty set needs no compensation or placement groups. After
the row lands, the projection owner checks the declared fields because an absent property can still
require removing a search or embedding entry. Only a successful command covering the requested
projections can discharge those effects. The same write program handles root, owned and adopted calls.

A Store-owned bundled callback snapshots the collection settings on entry and constructs each family
of ports on first use. A plain callback keeps the same write lifetime and read-only checks as a measured
callback. Only requested measurements need counters and a savepoint checkpoint for those counters.

## Adding an adapter

1. Identify a physical serialized resource or prove that each checkout is independent. Describe how a native
   handle is witnessed, pinned and invalidated. Refuse an unprovable guarantee before dispatch.
2. Route direct, schema, metadata, prepared and transaction paths through the appropriate admission owner.
   Verify closure, rollback, cancellation and wrapper sharing with driver traces.
3. Observe isolation and lock acquisition on the executing session. Cover the entire operation, including
   chunk boundaries. Keep SQL dialect differences in the shared compiler's adapter.
4. Report authoritative mutation outcomes. Refusing a fused operation must leave storage unchanged so the
   portable path can run completely. Compare result rows, history, sidecars and failure paths.
5. Preserve the original cause when classifying conflicts. Retry only a complete eligible transaction whose
   failure is known. A caller-owned transaction remains the caller's responsibility. An uncertain commit
   requires reconciliation before replay.
6. Exercise the shared integration suite and the ownership, session, surface lifetime and lock order
   contracts in [the testing guide](TESTING.md#formal-specs). Include a failing control for every newly
   claimed guarantee.

An adapter can execute a durable statement, a closed atomic program or an interactive transaction when
it can meet the operation’s requirements. A closed program fixes statements and inputs before dispatch.
Interactive execution permits decisions based on intermediate rows, including application validation.
Exercise contention against every claimed lock. Force an intermediate failure and check rows, sidecars and
history. Drop the sole commit evidence and require an unknown outcome. Use a custom port that declines a
fused command before dispatch to check the whole portable fallback.

### Prepared statements and transaction authority

A native statement can outlive a binding only when the adapter can establish connection identity and
the caller keeps preparation semantics stable. With interactive transactions enabled, SQLite defaults
to reuse across direct adoptions of the original eligible synchronous better-sqlite3 Drizzle database.
The execution adapter and transaction probe use one connection identity. A Drizzle session client
that contradicts the observed connection causes a configuration error before dispatch. The existing
compile-options probe must return a statement for its exact SQL on that client. If the probe is
skipped, fails or shows a forwarding client, the default keeps preparation local to the binding.
Each backend owns a bounded cache of unbound native statements keyed by SQL. Separate transaction
handles, additional Drizzle wrappers and other drivers keep preparation local to the binding by default.

`adoptionStatementCache: "stable-connection"` explicitly requires an eligible database.
`adoptionStatementCache: "per-adoption"` gives each adoption its own cache on any supported interactive
driver. Both explicit modes require interactive transactions. A stable-cache adoption checks the
original database, client and `prepare` method. The caller keeps the client's statement settings and
preparation behavior stable between transactions as well as within them. Use `"per-adoption"` when
changing preparation hooks or statement settings during the backend's lifetime, or when a hook must
run on each adoption's first preparation of a given SQL statement.

Each execution still supplies parameters and the current transaction's admission and cleanup state.
A cache hit requires live admission. On a miss, preparation can run caller code, so recheck before
publishing the statement or sending it. Never cache a bound executor across transactions.
SQLite's open-transaction flag can miss a raw transaction end followed by another `BEGIN` between
observations. The caller owns the transaction boundary and must await admitted work before settlement.
An adapter that cannot establish these properties must keep separate caches.

### Fusing control work into the statement that needs it

On a networked engine an operation costs its sequential round trips; on SQLite it costs main-thread CPU.
Both fall when a fact is produced by the statement that already runs, never by skipping the fact:

- **Isolation** is reported by the statement that takes the graph lock. The capture scope's lock memo holds
  the evidence and refuses an unsupported level before it records the lock.
- **The transaction marker** is planted in the `BEGIN` message and checked in the `COMMIT` message where the
  driver lets TypeGraph own that message. The server skips the `COMMIT` when the check fails.
- **A recorded commit** takes the clock lock, advances the clock, retains the anchor, and closes and opens
  history rows in one statement when the engine declares `capabilities.recordedCommit: "single-statement"`.
  Under read committed, a statement's snapshot predates a lock it waits for, so everything decided after the
  wait must come from the row an `UPDATE` follows to its latest version, not from a read in that statement.
  The rows arrive as one JSON parameter, so the statement has the same text and the same plan however many
  there are. A commit whose rows come to more than 64 MiB of text takes the separate statements.
- **A plain create on a history store** commits its row and its history in one statement that takes the
  schema fence, the graph lock, its row, its uniqueness claim if it owes one, its search and embedding rows,
  and the clock lock itself
  (`recorded-capture/autocommit.ts`), so nobody waits for a client's round trip between them. It takes them in
  the order a transaction does: the clock comes after the row and the claim, whose id and key another
  transaction can hold. It declines, having written nothing, when the graph has no clock yet, the id is taken
  or left an interval open, another node holds the key, or a revision journal trigger is installed; the create
  then runs in a transaction. An edge locks its endpoints before its row, and one that is not live declines it.
  A statement that finds the clock gone, or its key taken while it waited, after it inserted its row must fail
  as a whole, which the `NOT NULL` revision of the interval it opens makes it do.
  Failing is kept for those races, because `pg`'s pool drops a connection on which a query failed.
  Search and embedding rows are written before the clock is locked, so that an index that is slow to maintain
  does not hold it. Only a create with a generated id writes them here: an id that was used before can have left
  a search row behind, which the transaction removes. Storage that is not ready, or refuses a value, declines.
  `bulkCreate` and `bulkInsert` of nodes send one such statement for the whole batch, under one revision, with the
  rows as one JSON parameter. It declines when any id has an interval open. An id that turns out to be taken after
  that fails the statement, because an insert that skips a taken id would leave the rest of the batch. A batch
  runs in a transaction when a kind in it has a uniqueness constraint, a search field or an embedding, or when it
  repeats an id, writes a composition edge or comes to more than 64 MiB of text.
  `RecordedAutocommit.tla` specifies it.
- **A plain node or edge update on a history store**, and the soft delete of an edge, reads its row outside any
  transaction and then sends one such statement, which replaces the row only if it is still what was read. PostgreSQL
  applies that condition to the latest version of the row once it has the row's lock. A node states its version and
  props. An edge has no version and states the instant of its last change, so an edge that was rewritten with equal
  props in the same millisecond passes for the one that was read. The statement therefore closes the interval its
  snapshot has open, and opens the next only if it closed that one; otherwise it fails as a whole, as a create does. A
  row that no history store has written has no interval, and its first update declines. A node update carries the
  search and embedding rows its props project to. An update that moves a uniqueness claim, leaves an embedding to
  remove, states a validity bound or changes a composition edge runs in a transaction, and so do an edge delete that
  can separate a required part from its whole and a write whose row changed. On one row that many clients update at
  once most statements decline, and the rate is that of the transactions. `RecordedUpdate.tla` specifies it.
- **`compareAndSet()` on a history store** reads its row outside any transaction, by the predicates of its write, with
  the props its patch gives the row, and then replaces the row as an update does. A row that does not meet the
  expectations is the answer, at the cost of one read and no lock. When the statement declines, the expectations are
  read once more, because another writer has usually taken what this one expected. A row that still meets them is left
  to a transaction. `RecordedUpdate.tla` specifies it.
- **A soft delete of nodes on a history store** is a transaction of two statements, for any number of nodes. The first
  takes the schema fence, the graph lock and the rows, and tombstones them. The second starts from a snapshot taken
  once those locks are held: it refuses when a live edge names one of the nodes, releases their uniqueness claims, and
  then takes the clock lock and writes the history. One statement could not do this, because it would miss an edge
  that was committed while it waited. The second statement finds the nodes by their deletion time, which a node closed
  by another writer in the same millisecond shares, so it leaves out a node whose open interval says already that it
  is deleted. It carries the kinds a delete program carries without history: `restrict`, without search fields,
  embeddings or composition, on a graph without Operational Identity. A delete that needs more bind parameters than
  the backend allows is split in the ordinary transaction instead. A refusal runs again in a transaction, which names
  the edges. `NodeDelete.tla` specifies it.
- **An atomic program** sends its write, its postimage assertion and its read of the rows as one statement
  where the engine can place a write inside a `WITH` (`operations/fused-program-statements.ts`). A program of
  one statement needs no `BEGIN` and `COMMIT`: the engine already applies it completely or not at all. A write
  whose predicate depends on rows another writer commits while it waits needs a later statement for that
  predicate. A node delete therefore locks and tombstones its rows in one statement and checks their edges in
  the next (`operations/node-delete-program.ts`, `specs/NodeDelete.tla`). A later statement acts only on the rows
  an earlier one locked. An id that was absent then may have been created, and named by an edge nobody can see
  yet, since.
- **Relation names** a statement introduces come from `chooseRelationNames`, because an application can give its
  tables any name.
- **A uniqueness claim** joins the autocommit insert when it is the only thing that can refuse the row. The
  claim is taken before the row, so a refused claim leaves nothing for a transaction to undo.

A savepoint is not control work of this kind. `compareAndSet` and `updateWhere` inside a caller's transaction
validate the rows the statement returned, and a caller may catch that refusal and commit its other work, so
`SAVEPOINT` and `RELEASE` each cost a round trip there.

Each fused form has a portable sequence behind it, for engines, sizes and first commits the fused form
declines, and a test that compares the two.

### Statements rendered once per shape

`createStatementTemplates` renders a statement for a shape key and then binds values to it. The key must name
everything that changes the text: the kind of write, which optional fields are present, list lengths, the
table names and any embedded lock. Values never enter the key. When a statement cannot name its shape, for
example because a foreign fence supplies SQL, build it per call. Every template has a property test that
compares it with a fresh render and a mutation check that shows the comparison can fail.

### Future adapters

Dolt and DoltLite need independent checks of branch identity, checkpoints, isolation and lock behavior even
when they accept an existing adapter’s SQL. A native checkpoint and a recorded-time receipt need distinct
evidence. A DuckDB adapter would use the shared SQL compiler and verify any DuckPGQ traversal against
portable filtering, ordering and graph semantics. For SomaDB, establish the transaction and query contracts
first. A native execution interface could consume the same mutation decisions if it can demonstrate
equivalent admission, result, failure and commit behavior. These are design requirements for future adapters.

## Private transaction bindings

A SQLite adapter on a connection that TypeGraph lends to a transaction suspends its ordinary execution until
the entire frame settles. A private compiled transaction can instead start with its own pending dispatch
cell. The shared methods read the client, statement cache and current execution from the same cell. Binding
connects that cell to the transaction backend exactly once. The handle and any prepared callbacks retain
that binding. The private surface has no transaction opener. An asynchronous driver or native atomic batch
keeps the full adapter path.

A Store can defer its read-only `tx.backend` view when its transaction has an immutable bundled control.
The enumerable getter returns the same frozen view on repeated reads and through `tx.measure`. Each
method still enters a fresh read call of the original session. First access after settlement gives no
permission to run a query. Custom backends continue to supply the optional read members at binding time.
