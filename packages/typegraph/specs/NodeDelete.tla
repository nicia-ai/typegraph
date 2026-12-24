------------------------------ MODULE NodeDelete ------------------------------
(* A restricting node delete beside a create of that node and an edge write that
   names it, on an engine with row locks at READ COMMITTED: every statement reads
   from a snapshot taken when the statement starts, not when the transaction does.

   The delete is two statements. The first locks the live rows its ids name and
   tombstones exactly the rows it locked. The second, from a snapshot taken after
   those locks were granted, refuses when a live edge names a node the first one
   tombstoned. An id with no live row in the first statement's snapshot is a
   no-op for the whole program, whatever commits later.

   An edge write locks its endpoint FOR KEY SHARE in the statement that checks
   the endpoint is live, and keeps it until it settles. The delete's FOR UPDATE
   excludes that lock. The tombstoning UPDATE alone does not: it takes FOR NO KEY
   UPDATE, which is why the rows are locked first.

   One node and one edge are enough: ids of one delete do not interact, and an
   edge is refused for either endpoint alone. Above READ COMMITTED both statements
   share one snapshot; that residual is documented and pinned by
   concurrent-edge-endpoint-delete.test.ts, not modeled here. Statement order
   between nodes is LockOrder's subject. *)
CONSTANT Mutant
VARIABLES
  node,     \* the committed node row
  edge,     \* the edge write: "pending" has inserted and holds its endpoint lock
  delete,   \* the delete program's progress
  sees,     \* the first statement's snapshot shows a live node
  seesEdge, \* the first statement's snapshot shows a live edge
  holds     \* the delete holds the node's row, tombstoned but not committed
vars == <<node, edge, delete, sees, seesEdge, holds>>

TypeOK == /\ node \in {"absent", "live", "dead"}
          /\ edge \in {"none", "pending", "live", "refused"}
          /\ delete \in {"new", "waiting", "tombstoned", "done", "refused"}
          /\ sees \in BOOLEAN /\ seesEdge \in BOOLEAN /\ holds \in BOOLEAN

Init == /\ node \in {"absent", "live"} /\ edge = "none" /\ delete = "new"
        /\ sees = FALSE /\ seesEdge = FALSE /\ holds = FALSE

Create == /\ node = "absent"
          /\ node' = "live"
          /\ UNCHANGED <<edge, delete, sees, seesEdge, holds>>

\* Waits for a delete that holds the row, then judges the committed row.
EdgeInsert == /\ edge = "none"
              /\ ~holds \/ Mutant = "edge-does-not-wait"
              /\ edge' = IF node = "live" THEN "pending" ELSE "refused"
              /\ UNCHANGED <<node, delete, sees, seesEdge, holds>>

EdgeCommit == /\ edge = "pending"
              /\ edge' = "live"
              /\ UNCHANGED <<node, delete, sees, seesEdge, holds>>

\* The first statement takes its snapshot, then waits for its locks.
DeleteStart == /\ delete = "new"
               /\ delete' = "waiting"
               /\ sees' = (node = "live")
               /\ seesEdge' = (edge = "live")
               /\ UNCHANGED <<node, edge, holds>>

DeleteTombstone == /\ delete = "waiting"
                   /\ ~sees \/ edge # "pending" \/ Mutant = "no-row-lock"
                   /\ delete' = "tombstoned"
                   /\ holds' = sees
                   /\ UNCHANGED <<node, edge, sees, seesEdge>>

\* The mutant's second statement tombstones the ids it was asked for.
Target == holds \/ (Mutant = "requested-ids" /\ node = "live")
Connected == IF Mutant = "one-snapshot" THEN seesEdge ELSE edge = "live"

DeleteFinish == /\ delete = "tombstoned"
                /\ holds' = FALSE
                /\ IF Target /\ Connected
                   THEN delete' = "refused" /\ node' = node
                   ELSE /\ delete' = "done"
                        /\ node' = IF Target THEN "dead" ELSE node
                /\ UNCHANGED <<edge, sees, seesEdge>>

Done == delete \in {"done", "refused"} /\ edge \in {"live", "refused"} /\ UNCHANGED vars

Next == \/ Create \/ EdgeInsert \/ EdgeCommit
        \/ DeleteStart \/ DeleteTombstone \/ DeleteFinish \/ Done
Spec == Init /\ [][Next]_vars

\* No live edge names a deleted node.
NoDanglingEdge == ~(node = "dead" /\ edge = "live")
\* A delete that saw no live node changes none.
AbsentIsNoOp == (delete = "done" /\ ~sees) => node # "dead"
===============================================================================
