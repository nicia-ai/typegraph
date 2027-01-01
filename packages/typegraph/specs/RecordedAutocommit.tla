-------------------------- MODULE RecordedAutocommit --------------------------
(* Creates that commit themselves and their history in one statement, beside the
   transactions that record history, on PostgreSQL at READ COMMITTED.

   A graph's recorded commits take revisions 1, 2, 3, ... from its clock row. An
   anchor is a revision with the graph's origin, a nonce that clearing the graph
   replaces so that the revisions counted again from 1 name no earlier anchor.

   A one-statement create reads from one snapshot, taken when it starts. It then
   takes the graph's write lock, its row's id and the clock's lock, in the order
   a transaction does over several statements. What it reads after waiting is
   still the snapshot, with two exceptions. An insert meets whoever holds its id
   now: a taken id inserts nothing, and nothing after it runs. An UPDATE follows
   the row it saw to its latest version, and finds nothing when that row was
   deleted. So the statement advances the clock only by updating the row it saw,
   and when it finds none after inserting its row, it fails as a whole.

   A statement that does not commit a row with its history leaves nothing behind.
   The create then runs again as a transaction, which reads what is current: it
   can start a clock, close an interval, and refuse an id that is taken.

   The other writers are a transaction that creates a row, an erasure, a clear,
   and a kind removal, which advances the clock under the clock's lock alone and writes the
   value it computed from an earlier read. The schema's write lock keeps a clear
   and a removal apart. Settled rows are created here and never updated.

   Two creates may name one id. An earlier row of that id can have left an open
   interval, when a writer that records no history deleted it. A transaction
   closes the interval. The statement closes none, so it declines when its
   snapshot has one. ASSUMPTION: no such interval appears while it waits. A
   recorded create that commits meanwhile leaves its row beside its interval, and
   a recorded delete closes it. Only an unrecorded delete of that new row would
   separate the two.

   A row can hold a uniqueness key, which one live row holds at a time. The
   statement claims the key after it has inserted its row, as a transaction
   does, and the claim meets whoever holds the key now. A refused claim must
   take the row back with it. Only a statement that holds its key advances the
   clock, and a row that finds no revision fails the statement as a whole, so a
   refused claim ends as a clock that is gone does. Failing costs more than
   declining, so a statement whose snapshot already has a holder declines.

   A create can be an edge, which needs a live endpoint. The statement finds
   the endpoint in its snapshot, then locks its row, and by then sees whether it
   was deleted meanwhile. A delete that records nothing takes no graph lock and
   meets the edge on that row lock, which is NodeDelete's subject.

   Create "a" can be a batch, which here inserts a second row, "p". Its rows are
   one statement's, under one revision, and stand or fall together. An insert
   skips a taken id and writes the others, so the statement counts what it
   inserted: only a whole batch goes on to the clock, and the rows of any other
   find no revision, which fails the statement. It declines instead when its
   snapshot has a taken id already.

   A node can have search and embedding rows, which the statement writes from the
   row it inserted, after its claim and before the clock. They are of an id that
   was generated for it, so nobody else can hold or want them: they add no wait,
   and stand or fall with the row. The model leaves them out.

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
  id,        \* the id each create names
  key,       \* the uniqueness key each create's row holds
  stray,     \* id "x" has an open interval and no row
  empty,     \* a create's statement took a revision and wrote no row
  graphLock, clockLock,
  stage,     \* each create's progress
  saw,       \* each one-statement create's snapshot and its stamp
  row,       \* each create's live row, by the anchor of its history row
  clear,     \* the clear's progress
  doomed,    \* the live rows that the clear's delete saw, or an erasure removed
  erase,     \* the erasure's progress
  removal,   \* the kind removal's progress
  read,      \* the revision the removal read
  batch,     \* create "a" inserts row "p" too
  edge,      \* create "a" is an edge
  endpoint   \* the node that edge needs is live
vars == <<clock, origin, minted, now, issued, reissued, backward, id, key,
          stray, empty, graphLock, clockLock, stage, saw, row, clear, doomed,
          removal, read, batch, edge, endpoint, erase>>
ends == <<batch, edge, endpoint, erase>>
IsEdge(w) == edge /\ w = "a"

Ones == {"a", "b"}
Creates == Ones \union {"t"}
Rows == Creates \union {"p"}
\* The rows a create inserts.
RowsOf(w) == IF w = "a" /\ batch THEN {"a", "p"} ELSE {w}
NoClock == [incarnation |-> 0, revision |-> 0, time |-> 0]
NoRow == <<0, 0>>
Unrecorded == <<0, 1>>

TypeOK == /\ clock \in [incarnation: 0..3, revision: 0..7, time: 0..1]
          /\ origin \in 0..3 /\ minted \in 0..3 /\ now \in 0..1
          /\ issued \subseteq ((0..3) \X (1..7))
          /\ reissued \in BOOLEAN /\ backward \in BOOLEAN
          /\ graphLock \in Creates \union {"free", "clear"}
          /\ clockLock \in Creates \union {"free", "removal"}
          /\ stage \in [Creates -> {"new", "waiting", "graph", "transaction",
                                    "locked", "done", "refused"}]
          /\ id \in [Rows -> {"x", "y", "z", "w"}]
          /\ key \in [Creates -> {"k", "l", "m"}]
          /\ stray \in BOOLEAN /\ empty \in BOOLEAN
          /\ saw \in [Ones -> [incarnation: 0..3, origin: 0..3, time: 0..1,
                              stray: BOOLEAN, held: BOOLEAN,
                              taken: BOOLEAN, endpoint: BOOLEAN]]
          /\ row \in [Rows -> (0..3) \X (0..7)]
          /\ clear \in {"new", "locked", "deleted", "done"}
          /\ doomed \subseteq Rows
          /\ removal \in {"new", "read", "done"} /\ read \in 0..7
          /\ batch \in BOOLEAN /\ edge \in BOOLEAN /\ endpoint \in BOOLEAN
          /\ erase \in {"new", "done"}

\* A graph that has recorded nothing, and one that has.
Init == /\ \/ /\ clock = NoClock /\ origin = 0 /\ minted = 0 /\ issued = {}
              /\ stray = FALSE
           \/ /\ stray \in BOOLEAN
              /\ clock = [incarnation |-> 1, revision |-> 1, time |-> 0]
              /\ origin = 1 /\ minted = 1 /\ issued = {<<1, 1>>}
        /\ now = 0 /\ reissued = FALSE /\ backward = FALSE /\ empty = FALSE
        /\ id \in {[a |-> "x", b |-> other, t |-> third, p |-> partner] :
                     other \in {"x", "y"}, third \in {"x", "z"},
                     partner \in {"y", "w"}}
        /\ key \in {[a |-> "k", b |-> other, t |-> third] :
                      other \in {"k", "l"}, third \in {"k", "m"}}
        \* A create refused for its id never comes to its key, so two creates
        \* that share both behave as two that share the id.
        /\ \A w, other \in Creates :
             w # other => id[w] # id[other] \/ key[w] # key[other]
        \* An edge shares no id with a node and holds no uniqueness key. How the
        \* nodes beside it meet on theirs is covered without it.
        /\ edge \in BOOLEAN /\ endpoint = TRUE
        /\ edge => /\ ~stray /\ id["b"] = "y" /\ id["t"] = "z"
                   /\ key["b"] = "l" /\ key["t"] = "m"
        \* A batch holds no uniqueness key, and meets a stray interval as a
        \* single create does.
        /\ batch \in BOOLEAN
        /\ batch => ~edge /\ ~stray /\ key["b"] = "l" /\ key["t"] = "m"
        /\ ~batch => id["p"] = "w"
        /\ graphLock = "free" /\ clockLock = "free"
        /\ stage = [w \in Creates |-> IF w \in Ones THEN "new" ELSE "transaction"]
        /\ saw = [w \in Ones |-> [incarnation |-> 0, origin |-> 0, time |-> 0,
                               stray |-> FALSE, held |-> FALSE,
                               taken |-> FALSE, endpoint |-> TRUE]]
        /\ row = [r \in Rows |-> NoRow]
        /\ clear = "new" /\ doomed = {} /\ removal = "new" /\ read = 0
        /\ erase = "new"

Tick == /\ now = 0 /\ now' = 1
        /\ UNCHANGED <<ends, clock, origin, minted, issued, reissued, backward,
                       graphLock, clockLock, stage, saw, row, clear, doomed,
                       removal, read, id, key, stray, empty>>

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

\* Another live row holds this create's key.
KeyHeld(w) ==
  \E other \in Creates \ {w} : key[other] = key[w] /\ row[other] # NoRow

RowTaken(r) == \E other \in Rows \ {r} : id[other] = id[r] /\ row[other] # NoRow
Taken(w) == \E r \in RowsOf(w) : RowTaken(r)

OneStart(w) ==
  /\ stage[w] = "new"
  /\ stage' = [stage EXCEPT ![w] = "waiting"]
  /\ saw' = [saw EXCEPT ![w] =
       [incarnation |-> IF clock.revision = 0 THEN 0 ELSE clock.incarnation,
        origin |-> origin, time |-> now, stray |-> stray /\ id[w] = "x",
        held |-> KeyHeld(w), taken |-> batch /\ w = "a" /\ Taken(w),
        endpoint |-> endpoint]]
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 graphLock, clockLock, row, clear, doomed, removal, read, id,
                 key, stray, empty>>

OneLocksGraph(w) ==
  /\ stage[w] = "waiting"
  /\ graphLock = "free" \/ Mutant = "no-graph-lock"
  /\ graphLock' = IF Mutant = "no-graph-lock" THEN graphLock ELSE w
  /\ stage' = [stage EXCEPT ![w] = "graph"]
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 clockLock, saw, row, clear, doomed, removal, read, id, key,
                 stray, empty>>

\* The clock row this statement saw is there still, at whatever revision.
SawThisClock(w) == clock.revision > 0 /\ saw[w].incarnation = clock.incarnation
Advances(w) == \/ SawThisClock(w)
               \/ Mutant = "inserts-the-clock" /\ saw[w].origin > 0
\* What the snapshot alone decides, before any wait.
Attempts(w) == /\ saw[w].incarnation > 0 \/ Mutant = "inserts-the-clock"
               /\ ~saw[w].stray \/ Mutant = "skips-the-interval-check"
               /\ ~saw[w].held /\ ~saw[w].taken
               /\ IsEdge(w) => saw[w].endpoint
\* The lock on the endpoint's row meets its latest version.
Attached(w) == \/ IsEdge(w) => endpoint
               \/ Mutant = "trusts-the-endpoint-it-saw"
\* The rows it inserts. One row that is taken is none, and of a batch the rest.
Inserted(w) ==
  IF Attempts(w) /\ Attached(w)
  THEN {r \in RowsOf(w) : ~RowTaken(r) \/ Mutant = "inserts-a-taken-id"}
  ELSE {}
Inserts(w) == \/ Inserted(w) = RowsOf(w)
              \/ Mutant = "commits-part-of-a-batch" /\ Inserted(w) # {}
\* The claim meets the key's holder now, not the one the snapshot saw.
Claims(w) == \/ ~KeyHeld(w)
             \/ Mutant = "ignores-a-refused-claim"
             \/ Mutant = "claims-from-its-snapshot"
\* Only a statement that inserted its row and holds its key goes on to the
\* clock.
ReachesClock(w) ==
  \/ Inserts(w) /\ Claims(w)
  \/ Attempts(w) /\ Mutant = "advances-without-its-row"

\* Everything after the last wait, and the commit: one step, because nobody
\* else can take a lock or read a row between them.
OneFinishes(w) ==
  /\ stage[w] = "graph"
  /\ clockLock = "free" \/ ~ReachesClock(w) \/ Mutant = "no-clock-lock"
  /\ graphLock' = IF graphLock = w THEN "free" ELSE graphLock
  /\ LET commits == ReachesClock(w) /\ Advances(w)
     IN /\ IF commits
           THEN /\ Commit(saw[w].origin, clock.revision + 1,
                          IF Mutant = "stamps-its-own-time" THEN saw[w].time
                          ELSE Later(saw[w].time))
                /\ empty' = (empty \/ ~Inserts(w))
           ELSE UNCHANGED <<clock, issued, reissued, backward, empty>>
        /\ row' = [r \in Rows |->
             IF r \notin Inserted(w) THEN row[r]
             ELSE IF commits /\ Inserts(w) THEN <<saw[w].origin, clock.revision + 1>>
             ELSE IF \/ Mutant = "keeps-part-of-a-batch" /\ ~Inserts(w)
                     \/ Inserts(w) /\
                        (\/ Mutant = "keeps-a-row-without-a-clock"
                         \/ Mutant = "keeps-a-row-without-its-key" /\ ~Claims(w))
             THEN Unrecorded ELSE row[r]]
        /\ stage' = [stage EXCEPT ![w] =
             IF (commits /\ Inserts(w)) \/ Mutant = "ignores-a-decline"
             THEN "done" ELSE "transaction"]
  /\ UNCHANGED <<ends, origin, minted, now, clockLock, saw, clear, doomed, removal,
                 read, id, key, stray>>

----------------------------------------------------------------------------
\* A create in a transaction: its commit statement starts after it holds the
\* graph's lock, so what it reads is current.

TransactionLocksGraph(w) ==
  /\ stage[w] = "transaction" /\ graphLock = "free"
  /\ graphLock' = w
  /\ stage' = [stage EXCEPT ![w] = "locked"]
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 clockLock, saw, row, clear, doomed, removal, read, id, key,
                 stray, empty>>

Refused(w) == Taken(w) \/ KeyHeld(w) \/ (IsEdge(w) /\ ~endpoint)
TransactionCommits(w) ==
  /\ stage[w] = "locked" /\ (clockLock = "free" \/ Refused(w))
  /\ graphLock' = "free"
  /\ IF Refused(w)
     THEN /\ stage' = [stage EXCEPT ![w] = "refused"]
          /\ UNCHANGED <<clock, origin, minted, issued, reissued, backward, row,
                         stray>>
     ELSE /\ stage' = [stage EXCEPT ![w] = "done"]
          /\ Commit(CurrentOrigin, clock.revision + 1, Later(now)) /\ Mint
          /\ row' = [r \in Rows |-> IF r \in RowsOf(w)
                       THEN <<CurrentOrigin, clock.revision + 1>> ELSE row[r]]
          /\ stray' = (stray /\ id[w] # "x")
  /\ UNCHANGED <<ends, now, clockLock, saw, clear, doomed, removal, read, id, key,
                 empty>>

\* A transaction deletes the endpoint, when the edge is not there. It holds both locks
\* from its first read to its commit, so it is one step.
EndpointIsDeleted ==
  /\ endpoint /\ edge /\ row["a"] = NoRow
  /\ graphLock = "free" /\ clockLock = "free"
  /\ endpoint' = FALSE
  /\ Commit(CurrentOrigin, clock.revision + 1, Later(now)) /\ Mint
  /\ UNCHANGED <<now, graphLock, clockLock, stage, saw, row, clear, doomed,
                 removal, read, id, key, stray, empty, batch, edge, erase>>

\* An erasure removes a live row and its history, or the history that a row
\* deleted earlier left, or the endpoint and the edge with it. It holds both
\* locks from its first read to its commit, and that commit takes a revision
\* under the graph's origin, so it is one step. It keeps the clock's row.
EraseRow(r) ==
  /\ erase = "new" /\ row[r] # NoRow
  /\ row' = [row EXCEPT ![r] = NoRow] /\ doomed' = doomed \union {r}
  /\ UNCHANGED <<stray, endpoint>>
EraseHistory ==
  /\ erase = "new" /\ stray
  /\ stray' = FALSE /\ UNCHANGED <<row, doomed, endpoint>>
EraseEndpoint ==
  /\ erase = "new" /\ edge /\ endpoint
  /\ endpoint' = FALSE
  /\ row' = [row EXCEPT !["a"] = NoRow]
  /\ doomed' = IF row["a"] = NoRow THEN doomed ELSE doomed \union {"a"}
  /\ UNCHANGED stray
EraseCommits ==
  /\ graphLock = "free"
  /\ clockLock = "free" \/ Mutant = "erase-skips-the-clock-lock"
  /\ erase' = "done"
  /\ EraseHistory \/ EraseEndpoint \/ \E r \in Rows : EraseRow(r)
  /\ IF Mutant = "erase-drops-the-clock"
     THEN /\ clock' = [NoClock EXCEPT !.incarnation = clock.incarnation]
          /\ UNCHANGED <<origin, minted, issued, reissued, backward>>
     ELSE Commit(CurrentOrigin, clock.revision + 1, Later(now)) /\ Mint
  /\ UNCHANGED <<now, graphLock, clockLock, stage, saw, clear, removal, read, id,
                 key, empty, batch, edge>>

----------------------------------------------------------------------------
\* A clear deletes the rows, then the clock and the origin.

ClearLocks ==
  /\ clear = "new" /\ graphLock = "free" /\ removal # "read"
  /\ graphLock' = "clear" /\ clear' = "locked"
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 clockLock, stage, saw, row, doomed, removal, read, id, key,
                 stray, empty>>

ClearDeletesRows ==
  /\ clear = "locked"
  /\ clear' = "deleted" /\ doomed' = doomed \union {r \in Rows : row[r] # NoRow}
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 graphLock, clockLock, stage, saw, row, removal, read, id, key,
                 stray, empty>>

ClearCommits ==
  /\ clear = "deleted"
  /\ clear' = "done" /\ graphLock' = "free"
  /\ row' = [r \in Rows |-> IF r \in doomed THEN NoRow ELSE row[r]]
  /\ clock' = [NoClock EXCEPT !.incarnation = clock.incarnation]
  /\ origin' = 0 /\ stray' = FALSE /\ endpoint' = FALSE
  /\ UNCHANGED <<batch, edge, erase, minted, now, issued, reissued, backward, clockLock,
                 stage, saw, doomed, removal, read, id, key, empty>>

----------------------------------------------------------------------------
\* A kind removal, whose writes are its revision alone here.

RemovalReads ==
  /\ removal = "new" /\ clockLock = "free" /\ clear \in {"new", "done"}
  /\ clockLock' = "removal" /\ removal' = "read" /\ read' = clock.revision
  /\ UNCHANGED <<ends, clock, origin, minted, now, issued, reissued, backward,
                 graphLock, stage, saw, row, clear, doomed, id, key, stray,
                 empty>>

RemovalCommits ==
  /\ removal = "read"
  /\ clockLock' = "free" /\ removal' = "done"
  /\ Commit(CurrentOrigin, read + 1, Later(now)) /\ Mint
  /\ UNCHANGED <<ends, now, graphLock, stage, saw, row, clear, doomed, read, id, key,
                 stray, empty>>

Done == /\ \A w \in Creates : stage[w] \in {"done", "refused"}
        /\ clear = "done" /\ removal = "done"
        /\ UNCHANGED vars

Next == \/ Tick
        \/ \E w \in Ones : OneStart(w) \/ OneLocksGraph(w) \/ OneFinishes(w)
        \/ \E w \in Creates : TransactionLocksGraph(w) \/ TransactionCommits(w)
        \/ EndpointIsDeleted \/ EraseCommits
        \/ ClearLocks \/ ClearDeletesRows \/ ClearCommits
        \/ RemovalReads \/ RemovalCommits \/ Done
Spec == Init /\ [][Next]_vars

\* No two commits have one anchor.
AnchorsAreUnique == ~reissued
\* The wall time of a later revision is not an earlier one.
TimeKeepsOrder == ~backward
\* A live row's history is on the graph's present axis.
RowsAreRecorded ==
  \A r \in Rows : row[r] # NoRow =>
    row[r][1] = origin /\ row[r] \in issued /\ row[r][2] <= clock.revision
\* A create that returned has a row, unless a clear or an erasure removed it.
NoCreateIsLost ==
  \A w \in Creates : stage[w] = "done" =>
    \A r \in RowsOf(w) : row[r] # NoRow \/ r \in doomed
\* The rows of a batch are there together, under one revision, or not at all,
\* until one of them is erased.
BatchIsWhole == batch /\ doomed = {} => row["a"] = row["p"]
\* An id has one live row, and one open interval, which is that row's.
IdsAreUnique ==
  \A w, other \in Rows :
    w # other /\ id[w] = id[other] => row[w] = NoRow \/ row[other] = NoRow
\* A key has one live row.
KeysAreUnique ==
  \A w, other \in Creates :
    w # other /\ key[w] = key[other] => row[w] = NoRow \/ row[other] = NoRow
IntervalsAreUnique ==
  stray => \A w \in Creates : id[w] = "x" => row[w] = NoRow
\* A live edge has a live endpoint.
EdgesHaveEndpoints == edge /\ row["a"] # NoRow => endpoint
\* A revision a create took names the row it wrote.
RevisionsHaveRows == ~empty
===============================================================================
