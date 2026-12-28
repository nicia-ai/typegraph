-------------------------- MODULE RecordedAutocommit --------------------------
(* Creates that commit themselves and their history in one statement, beside the
   transactions that record history, on PostgreSQL at READ COMMITTED.

   A graph's recorded commits take revisions 1, 2, 3, ... from its clock row. An
   anchor is a revision with the graph's origin, a nonce that clearing the graph
   replaces so that the revisions counted again from 1 name no earlier anchor.

   A one-statement create reads from one snapshot, taken when it starts. It then
   waits for the graph's write lock and for the clock's lock, in that order, as a
   transaction does over several statements. What it reads after waiting is still
   the snapshot, with one exception: an UPDATE follows the row it saw to its
   latest version, and finds nothing when that row was deleted. So it advances
   the clock only by updating the row it saw. A clock row that is absent, or that
   was deleted and written again, declines: the statement writes nothing, and the
   create runs again as a transaction, which can also start a clock.

   The other writers are a transaction that creates a row, a clear, and a kind
   removal, which advances the clock under the clock's lock alone and writes the
   value it computed from an earlier read. The schema's write lock keeps a clear
   and a removal apart. Settled rows are created here and never updated: a create
   under a new id closes no interval, so there is none its snapshot could miss.
   The order in which statements lock tables and rows is LockOrder's subject. *)
EXTENDS Naturals
CONSTANT Mutant
VARIABLES
  clock,     \* the clock row: its incarnation, revision and wall time
  origin,    \* the graph's origin, 0 when it has none
  minted,    \* origins ever minted
  now,       \* the clients' wall clock
  issued,    \* anchors of committed revisions, as <<origin, revision>>
  reissued,  \* an anchor was issued twice
  backward,  \* a revision was stamped earlier than the one before it
  graphLock, clockLock,
  stage,     \* each create's progress
  saw,       \* each one-statement create's snapshot and its stamp
  row,       \* each create's live row, by the anchor of its history row
  clear,     \* the clear's progress
  doomed,    \* the live rows the clear's delete saw
  removal,   \* the kind removal's progress
  read       \* the revision the removal read
vars == <<clock, origin, minted, now, issued, reissued, backward, graphLock,
          clockLock, stage, saw, row, clear, doomed, removal, read>>

Ones == {"a", "b"}
Creates == Ones \union {"t"}
NoClock == [incarnation |-> 0, revision |-> 0, time |-> 0]
NoRow == <<0, 0>>
Unrecorded == <<0, 1>>

TypeOK == /\ clock \in [incarnation: 0..3, revision: 0..5, time: 0..1]
          /\ origin \in 0..3 /\ minted \in 0..3 /\ now \in 0..1
          /\ issued \subseteq ((0..3) \X (1..5))
          /\ reissued \in BOOLEAN /\ backward \in BOOLEAN
          /\ graphLock \in Creates \union {"free", "clear"}
          /\ clockLock \in Creates \union {"free", "removal"}
          /\ stage \in [Creates -> {"new", "waiting", "graph", "transaction",
                                    "locked", "done"}]
          /\ saw \in [Ones -> [incarnation: 0..3, origin: 0..3, time: 0..1]]
          /\ row \in [Creates -> (0..3) \X (0..5)]
          /\ clear \in {"new", "locked", "deleted", "done"}
          /\ doomed \subseteq Creates
          /\ removal \in {"new", "read", "done"} /\ read \in 0..5

\* A graph that has recorded nothing, and one that has.
Init == /\ \/ clock = NoClock /\ origin = 0 /\ minted = 0 /\ issued = {}
           \/ /\ clock = [incarnation |-> 1, revision |-> 1, time |-> 0]
              /\ origin = 1 /\ minted = 1 /\ issued = {<<1, 1>>}
        /\ now = 0 /\ reissued = FALSE /\ backward = FALSE
        /\ graphLock = "free" /\ clockLock = "free"
        /\ stage = [w \in Creates |-> IF w \in Ones THEN "new" ELSE "transaction"]
        /\ saw = [w \in Ones |-> [incarnation |-> 0, origin |-> 0, time |-> 0]]
        /\ row = [w \in Creates |-> NoRow]
        /\ clear = "new" /\ doomed = {} /\ removal = "new" /\ read = 0

Tick == /\ now = 0 /\ now' = 1
        /\ UNCHANGED <<clock, origin, minted, issued, reissued, backward,
                       graphLock, clockLock, stage, saw, row, clear, doomed,
                       removal, read>>

\* Commits a revision under an origin and leaves the clock at it.
Commit(o, revision, time) ==
  /\ issued' = issued \union {<<o, revision>>}
  /\ reissued' = (reissued \/ <<o, revision>> \in issued)
  /\ backward' = (backward \/ time < clock.time)
  /\ clock' = [incarnation |-> IF clock.revision = 0
                               THEN clock.incarnation + 1 ELSE clock.incarnation,
               revision |-> revision, time |-> time]

Later(time) == IF clock.time > time THEN clock.time ELSE time

\* The first commit under no origin mints one.
CurrentOrigin == IF origin = 0 THEN minted + 1 ELSE origin
Mint == /\ origin' = CurrentOrigin
        /\ minted' = IF origin = 0 THEN minted + 1 ELSE minted

----------------------------------------------------------------------------
\* The one-statement create.

OneStart(w) ==
  /\ stage[w] = "new"
  /\ stage' = [stage EXCEPT ![w] = "waiting"]
  /\ saw' = [saw EXCEPT ![w] =
       [incarnation |-> IF clock.revision = 0 THEN 0 ELSE clock.incarnation,
        origin |-> origin, time |-> now]]
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 graphLock, clockLock, row, clear, doomed, removal, read>>

OneLocksGraph(w) ==
  /\ stage[w] = "waiting"
  /\ graphLock = "free" \/ Mutant = "no-graph-lock"
  /\ graphLock' = IF Mutant = "no-graph-lock" THEN graphLock ELSE w
  /\ stage' = [stage EXCEPT ![w] = "graph"]
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 clockLock, saw, row, clear, doomed, removal, read>>

\* The clock row this statement saw is there still, at whatever revision.
SawThisClock(w) == clock.revision > 0 /\ saw[w].incarnation = clock.incarnation
Advances(w) == \/ SawThisClock(w)
               \/ Mutant = "inserts-the-clock" /\ saw[w].origin > 0

\* Everything after the last wait, and the commit: one step, because nobody
\* else can take a lock or read a row between them.
OneFinishes(w) ==
  /\ stage[w] = "graph"
  /\ clockLock = "free" \/ Mutant = "no-clock-lock"
  /\ graphLock' = IF graphLock = w THEN "free" ELSE graphLock
  /\ IF Advances(w)
     THEN /\ Commit(saw[w].origin, clock.revision + 1,
                    IF Mutant = "stamps-its-own-time" THEN saw[w].time
                    ELSE Later(saw[w].time))
          /\ row' = [row EXCEPT ![w] = <<saw[w].origin, clock.revision + 1>>]
          /\ stage' = [stage EXCEPT ![w] = "done"]
     ELSE /\ UNCHANGED <<clock, issued, reissued, backward>>
          /\ row' = IF Mutant = "row-before-clock"
                    THEN [row EXCEPT ![w] = Unrecorded] ELSE row
          /\ stage' = [stage EXCEPT ![w] =
               IF Mutant = "ignores-a-decline" THEN "done" ELSE "transaction"]
  /\ UNCHANGED <<origin, minted, now, clockLock, saw, clear, doomed, removal,
                 read>>

----------------------------------------------------------------------------
\* A create in a transaction: its commit statement starts after it holds the
\* graph's lock, so what it reads is current.

TransactionLocksGraph(w) ==
  /\ stage[w] = "transaction" /\ graphLock = "free"
  /\ graphLock' = w
  /\ stage' = [stage EXCEPT ![w] = "locked"]
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 clockLock, saw, row, clear, doomed, removal, read>>

TransactionCommits(w) ==
  /\ stage[w] = "locked" /\ clockLock = "free"
  /\ graphLock' = "free"
  /\ Commit(CurrentOrigin, clock.revision + 1, Later(now)) /\ Mint
  /\ row' = [row EXCEPT ![w] = <<CurrentOrigin, clock.revision + 1>>]
  /\ stage' = [stage EXCEPT ![w] = "done"]
  /\ UNCHANGED <<now, clockLock, saw, clear, doomed, removal, read>>

----------------------------------------------------------------------------
\* A clear deletes the rows, then the clock and the origin.

ClearLocks ==
  /\ clear = "new" /\ graphLock = "free" /\ removal # "read"
  /\ graphLock' = "clear" /\ clear' = "locked"
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 clockLock, stage, saw, row, doomed, removal, read>>

ClearDeletesRows ==
  /\ clear = "locked"
  /\ clear' = "deleted" /\ doomed' = {w \in Creates : row[w] # NoRow}
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 graphLock, clockLock, stage, saw, row, removal, read>>

ClearCommits ==
  /\ clear = "deleted"
  /\ clear' = "done" /\ graphLock' = "free"
  /\ row' = [w \in Creates |-> IF w \in doomed THEN NoRow ELSE row[w]]
  /\ clock' = [NoClock EXCEPT !.incarnation = clock.incarnation]
  /\ origin' = 0
  /\ UNCHANGED <<minted, now, issued, reissued, backward, clockLock, stage, saw,
                 doomed, removal, read>>

----------------------------------------------------------------------------
\* A kind removal, whose writes are its revision alone here.

RemovalReads ==
  /\ removal = "new" /\ clockLock = "free" /\ clear \in {"new", "done"}
  /\ clockLock' = "removal" /\ removal' = "read" /\ read' = clock.revision
  /\ UNCHANGED <<clock, origin, minted, now, issued, reissued, backward,
                 graphLock, stage, saw, row, clear, doomed>>

RemovalCommits ==
  /\ removal = "read"
  /\ clockLock' = "free" /\ removal' = "done"
  /\ Commit(CurrentOrigin, read + 1, Later(now)) /\ Mint
  /\ UNCHANGED <<now, graphLock, stage, saw, row, clear, doomed, read>>

Done == /\ \A w \in Creates : stage[w] = "done"
        /\ clear = "done" /\ removal = "done"
        /\ UNCHANGED vars

Next == \/ Tick
        \/ \E w \in Ones : OneStart(w) \/ OneLocksGraph(w) \/ OneFinishes(w)
        \/ \E w \in Creates : TransactionLocksGraph(w) \/ TransactionCommits(w)
        \/ ClearLocks \/ ClearDeletesRows \/ ClearCommits
        \/ RemovalReads \/ RemovalCommits \/ Done
Spec == Init /\ [][Next]_vars

\* No two commits have one anchor.
AnchorsAreUnique == ~reissued
\* The wall time of a later revision is not an earlier one.
TimeKeepsOrder == ~backward
\* A live row's history is on the graph's present axis.
RowsAreRecorded ==
  \A w \in Creates : row[w] # NoRow =>
    row[w][1] = origin /\ row[w] \in issued /\ row[w][2] <= clock.revision
\* A create that returned has a row, unless a clear removed it.
NoCreateIsLost ==
  \A w \in Creates : stage[w] = "done" => row[w] # NoRow \/ w \in doomed
===============================================================================
