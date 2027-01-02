------------------------------ MODULE LockOrder ------------------------------
(***************************************************************************)
(* The order concurrent PostgreSQL transactions take their locks in, and   *)
(* whether that order can leave them waiting on each other.                *)
(*                                                                         *)
(* A transaction runs one operation family. A family is the sequence of    *)
(* lock requests its statements make, explicit and implicit: an INSERT,    *)
(* UPDATE or DELETE takes ROW EXCLUSIVE on its target table before it      *)
(* locks a row, a locking SELECT takes ROW SHARE. A request that conflicts *)
(* with a lock another transaction holds waits, unless it is NOWAIT: then  *)
(* it fails, and the transaction rolls back and starts again. Locks are    *)
(* held until commit.                                                      *)
(*                                                                         *)
(* This models order only. It says nothing about what the statements read  *)
(* or write, and a livelock of NOWAIT retries is not a deadlock.           *)
(*                                                                         *)
(* The database holds two graphs. g1 has no history: its writers take the  *)
(* schema row and row locks, on two node rows n1 < n2 (in (kind, id)       *)
(* code-point order), two edge rows e1 < e2 of n1 (in id order) and one    *)
(* stale edge-claim row c1. g2 records history                             *)
(* and identity: its writers take the per-graph advisory locks, which      *)
(* serialize them, so their row locks are left out. The `nodes` and        *)
(* `edges` tables are shared by every graph, and so is `recorded_nodes`,  *)
(* which stands for the history tables. The full-text table is shared too; *)
(* each embedding field has a vector table of its own, and `node_vectors`  *)
(* stands for the table of one field of g1. Dropping either is the only    *)
(* request here that excludes readers.                                     *)
(*                                                                         *)
(* Conflicts are PostgreSQL's (Explicit Locking, section 13.3: table 13.2  *)
(* "Conflicting Lock Modes" for tables, table 13.3 "Conflicting Row-Level  *)
(* Locks" for rows; advisory locks, 13.3.5, are exclusive here). SHARE     *)
(* UPDATE EXCLUSIVE is left out: no modeled request takes it. ACCESS SHARE *)
(* conflicts only with ACCESS EXCLUSIVE, so it is listed for the tables    *)
(* that a family drops and left out of the others.                         *)
(*                                                                         *)
(* ASSUMPTIONS. What the model takes from PostgreSQL beyond that section:  *)
(*                                                                         *)
(*   RelationLocksAtStatementStart  A statement takes its table locks when *)
(*     it is parsed and planned, the target table first, before it waits   *)
(*     on any row. So an INSERT whose source SELECT locks the schema row   *)
(*     holds ROW EXCLUSIVE on its target while it waits for that row.      *)
(*     Section 13.3.1 documents which commands take which mode, not when.  *)
(*   IndexDdlLocksItsTable  `CREATE INDEX IF NOT EXISTS` takes SHARE on    *)
(*     the table before it looks for the index, so it takes the lock even  *)
(*     when the index exists. `CREATE TABLE IF NOT EXISTS` takes no lock   *)
(*     on a table that exists. Observed, not documented.                   *)
(*   RowLocksInScanOrder  Row locks inside one statement are taken in the  *)
(*     order the executor reaches the rows: `ORDER BY ... FOR UPDATE` in   *)
(*     sort order, `FOR KEY SHARE OF a, b` as named, and a correlated      *)
(*     `EXISTS (... FOR KEY SHARE)` per outer row in VALUES order, with    *)
(*     `a AND b` evaluated left to right. A sub-select's row lock is taken *)
(*     before the row locks of the query that reads it. Undocumented.      *)
(*   MultiTableLockIsSequential  `LOCK TABLE a, b` takes a, then b, and    *)
(*     holds a while it waits for b. The LOCK reference documents the      *)
(*     one-at-a-time acquisition in its NOWAIT discussion.                 *)
(*   HardEdgesOnly  A transaction waits only for holders of a conflicting  *)
(*     lock. PostgreSQL also queues a request behind earlier conflicting   *)
(*     waiters, but its deadlock detector resolves a cycle that needs such *)
(*     an edge by reordering the queue, without aborting anyone.           *)
(*   ReadCommitted  No request fails with a serialization error; a waiter  *)
(*     proceeds when the holder commits.                                   *)
(*   StaleClaimRow  c1 exists and names an edge of n1 that is no longer    *)
(*     live, so both an edge write claiming its axis and a hard delete of  *)
(*     n1 lock that row. Without such a row the two do not meet on claims. *)
(*                                                                         *)
(*   AbsentUniqueKeys  The focused node-claim configuration models the    *)
(*     transaction-ID waits observed when competing INSERTs need the same *)
(*     absent node ID or unique claim. These are abstract exclusive       *)
(*     resources, not PostgreSQL row lock modes. SELECT FOR UPDATE on an   *)
(*     absent owner row reserves nothing. The model leaves out committed  *)
(*     key visibility, conflicts after the wait, and row/claim contents.  *)
(*                                                                         *)
(* The order constants select between safe and historical blocking orders. *)
(* The tests/formal/lock-order-spec.test.ts ledger tracks any remaining    *)
(* cycles. Mutant names a deliberately weakened rule.                       *)
(* "none" is the contract; each other value must violate DeadlockFree.     *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  Txs,              \* concurrent transactions; each runs one family once
  Families,         \* the families a transaction may run
  ClaimDrain,       \* "blocking" | "nowait": the provenance claim's LOCK TABLE
  EnablementDrain,  \* "blocking" | "nowait": identity enablement's LOCK TABLE
  BatchEndpoints,   \* "input" | "sorted": an edge batch's endpoint lock order
  BatchClaims,      \* "before-endpoints" | "after-endpoints": its claim rows
  NodeBatchClaims,  \* "before-ids" | "after-ids": its post-insert uniqueness keys
  Mutant

ASSUME ClaimDrain \in {"blocking", "nowait"}
ASSUME EnablementDrain \in {"blocking", "nowait"}
ASSUME BatchEndpoints \in {"input", "sorted"}
ASSUME BatchClaims \in {"before-endpoints", "after-endpoints"}
ASSUME NodeBatchClaims \in {"before-ids", "after-ids"}

-----------------------------------------------------------------------------
(* Lock modes and their conflicts.                                         *)

AccessShare == "ACCESS SHARE"
RowShare == "ROW SHARE"
RowExclusive == "ROW EXCLUSIVE"
Share == "SHARE"
ShareRowExclusive == "SHARE ROW EXCLUSIVE"
Exclusive == "EXCLUSIVE"
AccessExclusive == "ACCESS EXCLUSIVE"

ForKeyShare == "FOR KEY SHARE"
ForShare == "FOR SHARE"
ForNoKeyUpdate == "FOR NO KEY UPDATE"
ForUpdate == "FOR UPDATE"

Advisory == "ADVISORY"
UniqueInsert == "UNIQUE INSERT"

TableModes == { AccessShare, RowShare, RowExclusive, Share,
                ShareRowExclusive, Exclusive, AccessExclusive }
RowModes == { ForKeyShare, ForShare, ForNoKeyUpdate, ForUpdate }
Modes == TableModes \cup RowModes \cup {Advisory, UniqueInsert}

(* Each conflicting pair once; a mode's class is fixed by its resource, so *)
(* modes of different classes are never compared.                          *)
ConflictingPairs ==
  { << AccessShare, AccessExclusive >>,
    << RowShare, Exclusive >>, << RowShare, AccessExclusive >>,
    << RowExclusive, Share >>, << RowExclusive, ShareRowExclusive >>,
    << RowExclusive, Exclusive >>, << RowExclusive, AccessExclusive >>,
    << Share, ShareRowExclusive >>, << Share, Exclusive >>,
    << Share, AccessExclusive >>,
    << ShareRowExclusive, ShareRowExclusive >>,
    << ShareRowExclusive, Exclusive >>,
    << ShareRowExclusive, AccessExclusive >>,
    << Exclusive, Exclusive >>, << Exclusive, AccessExclusive >>,
    << AccessExclusive, AccessExclusive >>,
    << ForKeyShare, ForUpdate >>,
    << ForShare, ForNoKeyUpdate >>, << ForShare, ForUpdate >>,
    << ForNoKeyUpdate, ForNoKeyUpdate >>, << ForNoKeyUpdate, ForUpdate >>,
    << ForUpdate, ForUpdate >>,
    << Advisory, Advisory >>, << UniqueInsert, UniqueInsert >> }

ModesConflict(left, right) ==
  \/ << left, right >> \in ConflictingPairs
  \/ << right, left >> \in ConflictingPairs

-----------------------------------------------------------------------------
(* Lock requests. A resource is << class, relation or namespace, key >>.   *)

TableLock(table, mode) ==
  [res |-> << "table", table, "*" >>, mode |-> mode, nowait |-> FALSE]
RowLock(relation, key, mode) ==
  [res |-> << "row", relation, key >>, mode |-> mode, nowait |-> FALSE]
AdvisoryLock(namespace, graph) ==
  [res |-> << "advisory", namespace, graph >>, mode |-> Advisory,
   nowait |-> FALSE]

UniqueKey(relation, key) ==
  [res |-> << "unique", relation, key >>, mode |-> UniqueInsert, nowait |-> FALSE]

(* A table lock taken blocking or NOWAIT, as a design constant says.       *)
Drain(request, drain) == [request EXCEPT !.nowait = (drain = "nowait")]

(* Position 0, write side: the active schema row, shared.                  *)
SchemaShare(graph) == RowLock("schema_versions", graph, ForShare)
(* Position 0, commit side: the one-argument advisory lock, then the row.  *)
SchemaCommit(graph) ==
  << AdvisoryLock("schema-commit", graph),
     RowLock("schema_versions", graph, ForUpdate) >>
GraphWrite(graph) == AdvisoryLock("recorded-graph-write", graph)   \* position 1
Identity(graph) == AdvisoryLock("identity", graph)                 \* position 2
RecordedClock(graph) == AdvisoryLock("recorded-clock", graph)      \* position 4

NodeRows(order, mode) ==
  << RowLock("nodes", order[1], mode), RowLock("nodes", order[2], mode) >>
EdgeRows(order, mode) ==
  << RowLock("edges", order[1], mode), RowLock("edges", order[2], mode) >>
Ascending == << "n1", "n2" >>
Descending == << "n2", "n1" >>

-----------------------------------------------------------------------------
(* The families.                                                           *)

(* One INSERT whose source reads the schema row FOR SHARE: the target's    *)
(* table lock is held before the row is waited on.                         *)
FusedNodeCreate(graph) ==
  << TableLock("nodes", RowExclusive), SchemaShare(graph) >>

(* The focused crossing starts with absent IDs and only post-insert claims.
   A standalone create in an explicit Store transaction writes its node
   before attempting the claim. An application can sequence two such
   calls and keep the first call's claim while asking for the next ID. *)
(* A managed autocommit create of a kind with one uniqueness key is not     *)
(* here. Its one statement takes the key before the node ID, but the ID was *)
(* generated for it, so no other program can hold or want it: the create    *)
(* waits for nothing after the key and closes no cycle through it. On a     *)
(* history store the one statement takes the ID before the key, as below,   *)
(* and the graph and clock locks around them, as a history commit does.     *)
ClaimedNodeSingleton(id, key) ==
  << SchemaShare("g1"), TableLock("nodes", RowExclusive),
     TableLock("node_uniques", RowExclusive),
     UniqueKey("nodes", id), UniqueKey("node_uniques", key) >>

ClaimedNodeCallback ==
  ClaimedNodeSingleton("user-3", "beta")
    \o << UniqueKey("nodes", "user-2"), UniqueKey("node_uniques", "gamma") >>

(* The existing batch checks existing owners before any claim, but its
   SELECT locks no absent ID. The proposed order reserves all the absent
   IDs before claiming any post-insert unique key. The IDs are listed in
   increasing order; only user-2 is shared by the crossing operations. *)
ClaimedNodeBatch(ids, keys) ==
  LET idsToInsert == [i \in 1..Len(ids) |-> UniqueKey("nodes", ids[i])]
      keysToClaim == [i \in 1..Len(keys) |-> UniqueKey("node_uniques", keys[i])]
  IN IF NodeBatchClaims = "before-ids" \/ Mutant = "node-batch-claims-before-ids"
       THEN << TableLock("node_uniques", RowExclusive), TableLock("nodes", RowShare),
               SchemaShare("g1") >>
              \o keysToClaim \o << TableLock("nodes", RowExclusive) >> \o idsToInsert
       ELSE << TableLock("nodes", RowExclusive), SchemaShare("g1") >>
              \o idsToInsert \o << TableLock("node_uniques", RowExclusive) >> \o keysToClaim

(* Writes that each take the same three uniqueness claims, for nodes of     *)
(* their own. "shared" is on an axis that several kinds share, so a create  *)
(* must take it before its node row; "own a" and "own z" are on the kind's  *)
(* own axis, and a create takes them after that row. A restore or an update *)
(* locks its row first and has no such constraint, but takes its claims in  *)
(* the same order: shared ones first, then its own, each by target. The     *)
(* batch takes them in one statement, the single write in one each.         *)
TakeClaims(keys) == [i \in 1..Len(keys) |-> UniqueKey("node_uniques", keys[i])]
ClaimsInOrder ==
  IF Mutant = "claims-by-target-alone" THEN << "own a", "own z", "shared" >>
  ELSE << "shared", "own a", "own z" >>
NodeRestoreBatch ==
  << SchemaShare("g1"), TableLock("nodes", RowShare),
     RowLock("nodes", "n1", ForNoKeyUpdate), TableLock("nodes", RowExclusive),
     TableLock("node_uniques", RowExclusive) >> \o TakeClaims(ClaimsInOrder)
NodeRestoreSingle ==
  << SchemaShare("g1"), TableLock("nodes", RowShare),
     RowLock("nodes", "n2", ForNoKeyUpdate),
     TableLock("node_uniques", RowExclusive) >>
    \o TakeClaims(IF Mutant = "single-claims-in-declaration-order"
                    THEN << "own z", "own a", "shared" >> ELSE ClaimsInOrder)
    \o << TableLock("nodes", RowExclusive) >>
ThreeClaimCreate ==
  << SchemaShare("g1"), TableLock("node_uniques", RowExclusive) >>
    \o TakeClaims(<< "shared" >>)
    \o << TableLock("nodes", RowExclusive), UniqueKey("nodes", "user-5") >>
    \o TakeClaims(<< "own a", "own z" >>)

(* One transaction that writes several nodes takes the claims of all of      *)
(* them in that one order too, not node by node: its second node may take a  *)
(* claim that sorts before one the first already holds. A batch that creates *)
(* one node and restores another therefore takes the shared claims of both   *)
(* before the new row and the own ones of both after it, and a set written   *)
(* one row at a time takes all its claims before its first row. What counts  *)
(* is the writes that take a claim, not the nodes: one node written twice by *)
(* a set takes the claims of both writes, and they are ordered like those of *)
(* two nodes. It locks the rows of the whole set in id order first, also     *)
(* when the set names an id twice and is written in the order of its input.  *)
NodeCreateAndRestore ==
  LET separately == Mutant = "restores-claim-after-creates"
  IN << SchemaShare("g1"), TableLock("nodes", RowShare),
        RowLock("nodes", "n1", ForNoKeyUpdate),
        TableLock("node_uniques", RowExclusive) >>
       \o (IF separately THEN << >> ELSE TakeClaims(<< "shared" >>))
       \o << TableLock("nodes", RowExclusive), UniqueKey("nodes", "user-6") >>
       \o TakeClaims(IF separately THEN << "own z", "shared", "own a" >>
                       ELSE << "own a", "own z" >>)
NodeRestoreRowByRow(input) ==
  LET rows == IF Mutant = "set-rows-in-input-order" THEN input
              ELSE << "n3", "n4" >> IN
  << SchemaShare("g1"), TableLock("nodes", RowShare),
     RowLock("nodes", rows[1], ForNoKeyUpdate),
     RowLock("nodes", rows[2], ForNoKeyUpdate),
     TableLock("node_uniques", RowExclusive) >>
    \o TakeClaims(IF Mutant = "set-claims-row-by-row"
                    THEN << "own z", "shared", "own a" >> ELSE ClaimsInOrder)
    \o << TableLock("nodes", RowExclusive) >>

(* One INSERT of the edge n2 -> n1, its endpoints locked FOR KEY SHARE OF  *)
(* in (kind, id) order.                                                    *)
FusedEdgeCreate ==
  << TableLock("edges", RowExclusive), TableLock("nodes", RowShare),
     SchemaShare("g1") >> \o NodeRows(Ascending, ForKeyShare)

(* A batch update: the schema row, a sorted locking read, the UPDATE.      *)
NodeUpdateBatch ==
  << SchemaShare("g1"), TableLock("nodes", RowShare) >>
    \o NodeRows(Ascending, ForNoKeyUpdate)
    \o << TableLock("nodes", RowExclusive) >>

(* The rows of a delete of both edges, locked in id order before the       *)
(* statement that removes them. A DELETE or UPDATE alone locks each row    *)
(* where its scan finds it, which is any order.                            *)
DeletedEdgeRows(mutant) ==
  EdgeRows(IF Mutant = mutant THEN << "e2", "e1" >> ELSE << "e1", "e2" >>,
           ForUpdate)

(* A delete of both nodes that removes their edges: the node rows FOR      *)
(* UPDATE, then both connected edges, their claims, and the node rows.     *)
NodeHardDeleteBatch(input) ==
  << SchemaShare("g1"), TableLock("nodes", RowShare) >>
    \o NodeRows(IF Mutant = "delete-in-input-order" THEN input ELSE Ascending,
                ForUpdate)
    \o << TableLock("edges", RowExclusive) >>
    \o DeletedEdgeRows("connected-edges-in-scan-order")
    \o << RowLock("claims", "c1", ForUpdate), TableLock("nodes", RowExclusive) >>

(* A restricting soft delete of both nodes: one UPDATE that first locks its *)
(* rows FOR UPDATE, then a statement that reads the edges and releases the  *)
(* uniqueness claims of the rows it now owns.                               *)
NodeSoftDeleteBatch ==
  << TableLock("nodes", RowExclusive), SchemaShare("g1") >>
    \o NodeRows(Ascending, ForUpdate)
    \o << TableLock("node_uniques", RowExclusive) >>

(* An update of both edges that locks no endpoint: the schema row, a       *)
(* locking read in id order, the UPDATE.                                   *)
EdgeUpdateBatch(input) ==
  << SchemaShare("g1"), TableLock("edges", RowShare) >>
    \o EdgeRows(IF Mutant = "edge-updates-in-input-order" THEN input
                ELSE << "e1", "e2" >>,
                ForNoKeyUpdate)
    \o << TableLock("edges", RowExclusive) >>

(* A delete of both edges by id: it needs no endpoint.                     *)
EdgeDeleteBatch ==
  << SchemaShare("g1"), TableLock("edges", RowExclusive) >>
    \o DeletedEdgeRows("edge-deletes-in-scan-order")

(* An update of e1 that may need its endpoints: a revival, or an end made  *)
(* later. A node delete locks its node before the node's edges, so this    *)
(* reads the edge without a lock, locks the endpoints, and meets the edge  *)
(* row in its UPDATE, which states what was read.                          *)
EdgeRevival ==
  LET endpoints == << TableLock("nodes", RowShare) >>
                     \o NodeRows(Ascending, ForKeyShare)
      edgeRow == RowLock("edges", "e1", ForNoKeyUpdate)
  IN << SchemaShare("g1") >> \o
     IF Mutant = "edge-row-before-its-endpoints"
       THEN << TableLock("edges", RowShare), edgeRow >> \o endpoints
              \o << TableLock("edges", RowExclusive) >>
       ELSE endpoints \o << TableLock("edges", RowExclusive), edgeRow >>

(* An atomic batch of one unconstrained edge, n2 -> n1: one INSERT that    *)
(* locks every distinct batch endpoint in global (kind, id) order.         *)
EdgeBatchDescending ==
  << TableLock("edges", RowExclusive), TableLock("nodes", RowShare),
     SchemaShare("g1") >>
    \o NodeRows(
         IF BatchEndpoints = "sorted" /\ Mutant # "batch-endpoints-in-input-order"
           THEN Ascending
           ELSE Descending,
         ForKeyShare)

(* Two chunks: the first input edge touches n2, the second touches n1.
   Sorting each INSERT alone locks n2 then n1. The prefix instead locks
   both endpoints before either INSERT, in the same order as a delete.
   Only the later INSERT takes RowExclusive on edges. *)
EdgeBatchSplit ==
  << TableLock("nodes", RowShare), SchemaShare("g1") >> \o
    NodeRows(IF Mutant = "batch-chunks-in-input-order" THEN Descending
             ELSE Ascending,
             ForKeyShare)
    \o << TableLock("edges", RowExclusive) >>

(* An atomic batch of one constrained edge, n1 -> n2: the claim statements *)
(* and the INSERT, in the order BatchClaims says.                          *)
EdgeBatchAscending ==
  IF BatchClaims = "before-endpoints" \/ Mutant = "batch-claims-before-endpoints"
    THEN << SchemaShare("g1"), RowLock("claims", "c1", ForUpdate),
            TableLock("edges", RowExclusive), TableLock("nodes", RowShare) >>
           \o NodeRows(Ascending, ForKeyShare)
    ELSE << TableLock("nodes", RowShare), SchemaShare("g1") >>
           \o NodeRows(Ascending, ForKeyShare)
           \o << RowLock("claims", "c1", ForUpdate), TableLock("edges", RowExclusive) >>

(* A writer of the recording graph: positions 0, 1, 2, row work, 4.        *)
RecordedPositions ==
  IF Mutant = "identity-before-graph-write"
    THEN << Identity("g2"), GraphWrite("g2") >>
    ELSE << GraphWrite("g2"), Identity("g2") >>
(* One statement takes the clock lock and writes the history rows, so its  *)
(* history table lock is held while it waits for the clock.                *)
RecordedNodeCreate ==
  << SchemaShare("g2") >> \o RecordedPositions
    \o << TableLock("nodes", RowExclusive), UniqueKey("nodes", "g2 x"),
          TableLock("recorded_nodes", RowExclusive), RecordedClock("g2") >>
(* A node write that commits itself and its history: one statement, so all *)
(* of its table locks are held before the first wait, the full-text table's*)
(* among them (see SearchNodeCreate). A create can name an id that others  *)
(* name too, and an update waits for whoever writes its row, so both take   *)
(* the row before the clock, as the others do.                              *)
RecordedAutocommitNodeWrite(graph, row) ==
     << TableLock("nodes", RowExclusive), TableLock("node_fulltext", RowExclusive),
        TableLock("recorded_nodes", RowExclusive), SchemaShare(graph) >>
       \o CASE Mutant = "autocommit-clock-before-graph-write" ->
                 << RecordedClock(graph), GraphWrite(graph), row >>
            [] Mutant = "autocommit-clock-before-its-row" ->
                 << GraphWrite(graph), RecordedClock(graph), row >>
            [] OTHER -> << GraphWrite(graph), row, RecordedClock(graph) >>
(* The same for an edge n2 -> n1, whose id the caller may name. It locks its *)
(* endpoints between the graph's lock and its row, as a transaction does.   *)
(* An edge update takes the same locks in this order without the endpoints, *)
(* so whatever it can wait in, this can.                                    *)
RecordedAutocommitEdgeCreate ==
  << TableLock("edges", RowExclusive), TableLock("nodes", RowShare),
     TableLock("recorded_edges", RowExclusive), SchemaShare("g1"),
     GraphWrite("g1") >>
    \o NodeRows(IF Mutant = "autocommit-endpoints-in-input-order" THEN Descending
                ELSE Ascending,
                ForKeyShare)
    \o << UniqueKey("edges", "g1 e"), RecordedClock("g1") >>
(* The clock lock in its own statement, before the history rows: a commit  *)
(* too large for one statement, and every writer of an earlier release.    *)
RecordedNodeDelete ==
  << SchemaShare("g2"), GraphWrite("g2"), Identity("g2"),
     TableLock("nodes", RowShare), TableLock("edges", RowExclusive),
     TableLock("nodes", RowExclusive), RecordedClock("g2"),
     TableLock("recorded_nodes", RowExclusive) >>
(* Store.erase: a hard delete of both nodes in a graph that records        *)
(* history, then the commit's history rows, then the DELETEs of what the   *)
(* history tables still hold. All of those come under the clock's lock.    *)
(* Every row lock comes before the clock: a writer that holds no graph     *)
(* lock can hold a row and wait for the clock. A graph with identity takes *)
(* its identity lock where every other writer does, after the graph's.     *)
RecordedErase ==
  LET graphWrite == IF Mutant = "erase-identity-before-graph-write"
                      THEN << Identity("g1"), GraphWrite("g1") >>
                      ELSE << GraphWrite("g1"), Identity("g1") >>
      clock == << RecordedClock("g1") >>
      rows == << TableLock("nodes", RowShare) >> \o NodeRows(Ascending, ForUpdate)
      cascade == << TableLock("edges", RowExclusive) >>
                   \o DeletedEdgeRows("connected-edges-in-scan-order")
                   \o << RowLock("claims", "c1", ForUpdate),
                         TableLock("nodes", RowExclusive) >>
      history == << TableLock("recorded_nodes", RowExclusive),
                    TableLock("recorded_edges", RowExclusive) >>
  IN << SchemaShare("g1") >>
       \o CASE Mutant = "erase-clock-before-its-rows" ->
                 graphWrite \o clock \o rows \o cascade
            [] Mutant = "erase-rows-before-graph-write" ->
                 rows \o graphWrite \o cascade \o clock
            [] OTHER -> graphWrite \o rows \o cascade \o clock
       \o history
(* An identity assertion of that graph, which writes no node or edge.      *)
IdentityWrite ==
  << SchemaShare("g1"), GraphWrite("g1"), Identity("g1"), RecordedClock("g1") >>
(* A store of the same graph that tracks revisions without history takes   *)
(* the clock without the graph-write lock. Holding the clock, it must not  *)
(* lock a history table against the writers waiting for it.                *)
LiveRevisionWrite ==
  << SchemaShare("g2"), TableLock("nodes", RowExclusive), RecordedClock("g2") >>
    \o IF Mutant = "clock-holder-drains-history"
         THEN << TableLock("recorded_nodes", ShareRowExclusive) >>
         ELSE << >>
(* The same store creating a node under an id that a history store wants.   *)
LiveRevisionCreate ==
  << SchemaShare("g2"), TableLock("nodes", RowExclusive),
     UniqueKey("nodes", "g2 x"), RecordedClock("g2") >>
(* The same store in g1, updating a row that a history store wants.        *)
LiveRevisionUpdate ==
  << SchemaShare("g1"), TableLock("nodes", RowExclusive),
     RowLock("nodes", "n1", ForNoKeyUpdate), RecordedClock("g1") >>

(* The schema commit that first enables identity: it drains node writers   *)
(* with a SHARE lock while it holds the schema row.                        *)
IdentityEnablement ==
  SchemaCommit("g1") \o << GraphWrite("g1"), Identity("g1"),
                           Drain(TableLock("nodes", Share),
                                 IF Mutant = "enablement-drain-blocks"
                                 THEN "blocking" ELSE EnablementDrain) >>

(* The provenance sidecar claim: one LOCK TABLE nodes, edges behind the    *)
(* schema-commit fence, then its marker INSERT.                            *)
ClaimDrainMode ==
  IF Mutant = "claim-drain-share" THEN Share ELSE ShareRowExclusive
ProvenanceClaim(graph) ==
  SchemaCommit(graph)
    \o << Drain(TableLock("nodes", ClaimDrainMode), ClaimDrain),
          Drain(TableLock("edges", ClaimDrainMode), ClaimDrain),
          TableLock("nodes", RowExclusive) >>

(* clear(): positions 0, 1, 2, then one LOCK TABLE ... NOWAIT.             *)
ClearDrain == IF Mutant = "clear-drain-blocks" THEN "blocking" ELSE "nowait"
Clear ==
  SchemaCommit("g1") \o << GraphWrite("g1"), Identity("g1"),
                           Drain(TableLock("nodes", Exclusive), ClearDrain),
                           Drain(TableLock("edges", Exclusive), ClearDrain) >>

(* A create of a kind with searchable fields. Its one statement writes the *)
(* full-text row too, so it holds that table while it waits for the schema *)
(* row. A vector table is dropped only once the schema has moved past its  *)
(* field, and this statement's fence names the version it was built for:   *)
(* it finds no row and waits for none. Hence no vector table here.         *)
SearchNodeCreate(graph) ==
  << TableLock("nodes", RowExclusive), TableLock("node_fulltext", RowExclusive),
     SchemaShare(graph) >>
(* A transaction that searches and then writes. Its first write locks the  *)
(* active schema row, whatever version its Store has, so one that searched *)
(* a removed field waits for that row as well.                             *)
SearchThenWrite ==
  << TableLock("node_fulltext", AccessShare), TableLock("node_vectors", AccessShare),
     SchemaShare("g1"), TableLock("nodes", RowExclusive),
     TableLock("node_fulltext", RowExclusive) >>
(* Transactions of a Store without a managed schema, which takes no schema *)
(* row: a node with its vector and another node's row, in either order.    *)
UnmanagedVectorFirst ==
  << TableLock("nodes", RowExclusive), TableLock("node_vectors", RowExclusive),
     RowLock("nodes", "n1", ForNoKeyUpdate) >>
UnmanagedVectorLast ==
  << TableLock("nodes", RowExclusive), RowLock("nodes", "n1", ForNoKeyUpdate),
     TableLock("node_vectors", RowExclusive) >>

StorageDrain(mutant) == IF Mutant = mutant THEN "blocking" ELSE "nowait"
(* The lock every rebuild of the shared full-text table takes.             *)
ContributionDdl == AdvisoryLock("contribution-ddl", "every graph")
(* rebuildContribution() when no other graph has rows in the table: the    *)
(* lock its drop needs, then the refill, which reads the nodes.            *)
FulltextRebuildRecreate(graph) ==
  SchemaCommit(graph)
    \o << ContributionDdl,
          Drain(TableLock("node_fulltext", AccessExclusive),
                StorageDrain("rebuild-drain-blocks")) >>
(* rebuildContribution() when another graph has rows: the table is kept,   *)
(* and this graph's rows are deleted and written again. The index DDL has  *)
(* run before this transaction, on its own (FulltextIndexEnsure).          *)
FulltextRebuildKeep ==
  SchemaCommit("g1")
    \o << ContributionDdl >>
    \o (IF Mutant = "rebuild-indexes-under-the-schema-row"
          THEN << TableLock("node_fulltext", Share) >>
          ELSE << >>)
    \o << TableLock("node_fulltext", RowExclusive) >>
FulltextIndexEnsure == << TableLock("node_fulltext", Share) >>
(* materializeRemovals() for a kind: its rows, then its vector table. The  *)
(* drain comes last, so what holds it waits for nobody.                    *)
VectorStorageDrop ==
  LET rows == << TableLock("nodes", RowExclusive), RowLock("nodes", "n1", ForUpdate),
                 TableLock("node_fulltext", RowExclusive) >>
      tables == << Drain(TableLock("node_vectors", AccessExclusive),
                         StorageDrain("vector-drop-drain-blocks")) >>
  IN SchemaCommit("g1")
       \o IF Mutant = "vector-drop-drains-first" THEN tables \o rows ELSE rows \o tables

FamilyNames ==
  { "FusedNodeCreate", "FusedNodeCreateOther", "FusedEdgeCreate",
    "NodeUpdateBatch", "NodeHardDeleteBatch", "NodeHardDeleteBatchReversed",
    "NodeSoftDeleteBatch",
    "EdgeUpdateBatch", "EdgeUpdateBatchReversed", "EdgeRevival",
    "EdgeDeleteBatch",
    "EdgeBatchDescending", "EdgeBatchAscending", "EdgeBatchSplit", "RecordedNodeCreate",
    "RecordedAutocommitCreate", "RecordedAutocommitCreateOther",
    "RecordedAutocommitUpdate", "RecordedAutocommitEdgeCreate",
    "RecordedNodeDelete", "RecordedErase", "IdentityWrite",
    "LiveRevisionWrite", "LiveRevisionCreate", "LiveRevisionUpdate",
    "IdentityEnablement", "ProvenanceClaim",
    "ProvenanceClaimOther", "Clear", "ClaimedNodeBatch", "ClaimedNodeBatchContender",
    "ClaimedNodeSingleton", "ClaimedNodeCallback", "ClaimedNodeDisjoint",
    "NodeRestoreBatch", "NodeRestoreSingle", "ThreeClaimCreate",
    "NodeCreateAndRestore", "NodeRestoreRowByRow", "NodeRestoreRowByRowReversed",
    "SearchNodeCreate", "SearchNodeCreateOther", "SearchThenWrite",
    "UnmanagedVectorFirst", "UnmanagedVectorLast",
    "FulltextRebuildRecreate", "FulltextRebuildRecreateOther", "FulltextRebuildKeep",
    "FulltextIndexEnsure", "VectorStorageDrop" }

ASSUME Families \subseteq FamilyNames

Program(family) ==
  CASE family = "FusedNodeCreate" -> FusedNodeCreate("g1")
    [] family = "FusedNodeCreateOther" -> FusedNodeCreate("g2")
    [] family = "FusedEdgeCreate" -> FusedEdgeCreate
    [] family = "NodeUpdateBatch" -> NodeUpdateBatch
    [] family = "NodeHardDeleteBatch" -> NodeHardDeleteBatch(Ascending)
    [] family = "NodeHardDeleteBatchReversed" -> NodeHardDeleteBatch(Descending)
    [] family = "NodeSoftDeleteBatch" -> NodeSoftDeleteBatch
    [] family = "EdgeUpdateBatch" -> EdgeUpdateBatch(<< "e1", "e2" >>)
    [] family = "EdgeUpdateBatchReversed" -> EdgeUpdateBatch(<< "e2", "e1" >>)
    [] family = "EdgeRevival" -> EdgeRevival
    [] family = "EdgeDeleteBatch" -> EdgeDeleteBatch
    [] family = "EdgeBatchDescending" -> EdgeBatchDescending
    [] family = "EdgeBatchAscending" -> EdgeBatchAscending
    [] family = "EdgeBatchSplit" -> EdgeBatchSplit
    [] family = "RecordedNodeCreate" -> RecordedNodeCreate
    [] family = "RecordedAutocommitCreate" ->
         RecordedAutocommitNodeWrite("g2", UniqueKey("nodes", "g2 x"))
    [] family = "RecordedAutocommitCreateOther" ->
         RecordedAutocommitNodeWrite("g1", UniqueKey("nodes", "g1 x"))
    [] family = "RecordedAutocommitUpdate" ->
         RecordedAutocommitNodeWrite("g1", RowLock("nodes", "n1", ForNoKeyUpdate))
    [] family = "RecordedAutocommitEdgeCreate" -> RecordedAutocommitEdgeCreate
    [] family = "RecordedNodeDelete" -> RecordedNodeDelete
    [] family = "RecordedErase" -> RecordedErase
    [] family = "IdentityWrite" -> IdentityWrite
    [] family = "LiveRevisionWrite" -> LiveRevisionWrite
    [] family = "LiveRevisionCreate" -> LiveRevisionCreate
    [] family = "LiveRevisionUpdate" -> LiveRevisionUpdate
    [] family = "IdentityEnablement" -> IdentityEnablement
    [] family = "ProvenanceClaim" -> ProvenanceClaim("g2")
    [] family = "ProvenanceClaimOther" -> ProvenanceClaim("g1")
    [] family = "Clear" -> Clear
    [] family = "ClaimedNodeBatch" -> ClaimedNodeBatch(<< "user-2", "user-3" >>, << "beta", "gamma" >>)
    [] family = "ClaimedNodeBatchContender" -> ClaimedNodeBatch(<< "user-2" >>, << "beta" >>)
    [] family = "ClaimedNodeSingleton" -> ClaimedNodeSingleton("user-2", "beta")
    [] family = "ClaimedNodeCallback" -> ClaimedNodeCallback
    [] family = "ClaimedNodeDisjoint" -> ClaimedNodeSingleton("user-4", "delta")
    [] family = "NodeRestoreBatch" -> NodeRestoreBatch
    [] family = "NodeRestoreSingle" -> NodeRestoreSingle
    [] family = "ThreeClaimCreate" -> ThreeClaimCreate
    [] family = "NodeCreateAndRestore" -> NodeCreateAndRestore
    [] family = "NodeRestoreRowByRow" -> NodeRestoreRowByRow(<< "n3", "n4" >>)
    [] family = "NodeRestoreRowByRowReversed" -> NodeRestoreRowByRow(<< "n4", "n3" >>)
    [] family = "SearchNodeCreate" -> SearchNodeCreate("g1")
    [] family = "SearchNodeCreateOther" -> SearchNodeCreate("g2")
    [] family = "SearchThenWrite" -> SearchThenWrite
    [] family = "UnmanagedVectorFirst" -> UnmanagedVectorFirst
    [] family = "UnmanagedVectorLast" -> UnmanagedVectorLast
    [] family = "FulltextRebuildRecreate" -> FulltextRebuildRecreate("g1")
    [] family = "FulltextRebuildRecreateOther" -> FulltextRebuildRecreate("g2")
    [] family = "FulltextRebuildKeep" -> FulltextRebuildKeep
    [] family = "FulltextIndexEnsure" -> FulltextIndexEnsure
    [] family = "VectorStorageDrop" -> VectorStorageDrop

(* No program is longer than this; TypeOK bounds `next` with it.           *)
MaxRequests == 14

ASSUME \A name \in Families : Len(Program(name)) <= MaxRequests

(* The configured programs, as one constant.                               *)
Programs == [name \in Families |-> Program(name)]

-----------------------------------------------------------------------------
VARIABLES
  family,  \* [Txs -> Families]: the family each transaction runs
  next,    \* [Txs -> Nat]: its next request; 0 once it has committed
  held,    \* [Txs -> SUBSET (resource \X mode)]: the locks it holds
  waiting  \* who waits for whom, by family: derived, for reading a trace

vars == << family, next, held, waiting >>

IsResource(res) ==
  /\ res[1] \in {"table", "row", "advisory", "unique"}
  /\ Len(res) = 3

TypeOK ==
  /\ family \in [Txs -> Families]
  /\ next \in [Txs -> 0..(MaxRequests + 1)]
  /\ \A t \in Txs : \A lock \in held[t] :
        IsResource(lock[1]) /\ lock[2] \in Modes
  /\ \A edge \in waiting :
        /\ edge[1] \in Families /\ edge[4] \in Families
        /\ IsResource(edge[2]) /\ edge[3] \in Modes

Init ==
  /\ family \in [Txs -> Families]
  /\ next = [t \in Txs |-> 1]
  /\ held = [t \in Txs |-> {}]
  /\ waiting = {}

Running(t) == next[t] \in 1..Len(Programs[family[t]])
Request(t) == Programs[family[t]][next[t]]

(* The transactions holding a lock the request of t conflicts with.        *)
Blockers(t) ==
  { u \in Txs \ {t} :
      \E lock \in held[u] :
        /\ lock[1] = Request(t).res
        /\ ModesConflict(lock[2], Request(t).mode) }

(* t waits for u: its blocking request conflicts with a lock u holds.      *)
WaitsFor(t, u) == Running(t) /\ ~Request(t).nowait /\ u \in Blockers(t)

(* Each wait as << waiting family, resource, requested mode, holder >>.    *)
WaitEdges ==
  UNION { { << family[t], Request(t).res, Request(t).mode, family[u] >> :
              u \in Blockers(t) } :
            t \in { waiter \in Txs :
                      Running(waiter) /\ ~Request(waiter).nowait } }

(* The request is granted.                                                 *)
Acquire(t) ==
  /\ Running(t)
  /\ Blockers(t) = {}
  /\ held' = [held EXCEPT ![t] = @ \cup {<< Request(t).res, Request(t).mode >>}]
  /\ next' = [next EXCEPT ![t] = @ + 1]
  /\ UNCHANGED family
  /\ waiting' = WaitEdges'

(* A NOWAIT request meets a conflicting lock: the transaction rolls back,  *)
(* releasing everything, and starts again.                                 *)
Refuse(t) ==
  /\ Running(t)
  /\ Request(t).nowait
  /\ Blockers(t) # {}
  /\ held' = [held EXCEPT ![t] = {}]
  /\ next' = [next EXCEPT ![t] = 1]
  /\ UNCHANGED family
  /\ waiting' = WaitEdges'

(* Every request was granted: the transaction commits and releases.        *)
Commit(t) ==
  /\ next[t] = Len(Programs[family[t]]) + 1
  /\ held' = [held EXCEPT ![t] = {}]
  /\ next' = [next EXCEPT ![t] = 0]
  /\ UNCHANGED family
  /\ waiting' = WaitEdges'

Next == \E t \in Txs : Acquire(t) \/ Refuse(t) \/ Commit(t)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* No set of transactions in which every member waits for another member:  *)
(* the wait-for graph has no cycle.                                        *)
DeadlockFree ==
  \A blocked \in SUBSET Txs :
    blocked = {} \/ \E t \in blocked : \A u \in blocked : ~WaitsFor(t, u)
(* The disjoint control must not even block across its two families. *)
NoCrossFamilyWaits ==
  \A t, u \in Txs : family[t] # family[u] => ~WaitsFor(t, u)
=============================================================================
