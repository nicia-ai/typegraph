---------------------------- MODULE RecordedUpdate ----------------------------
(* Updates of one row that commit themselves and their history in one
   statement, beside whatever else can write the row, on PostgreSQL at READ
   COMMITTED. RecordedAutocommit specifies the creates and what the two share:
   how a statement that keeps its snapshot across a wait advances the clock.

   An update first reads its row, outside any transaction, and computes the row
   it wants from it. Its statement then has to replace that row and no other.
   It states the version and the props it read, and PostgreSQL holds the row's
   latest version to them once the statement has the row's lock. A row deleted
   and created again under the id is another row even when both are equal: the
   snapshot does not have it, so the statement finds nothing. No rule below needs
   that: another row has another interval.

   Only a node has a version (Entity). An edge states the instant of its last
   change instead, which two changes within a millisecond share, so an edge that
   was rewritten with equal props passes for the one that was read. Writing over
   it loses nothing. Below, an edge keeps the version 1.

   The row's last change left an interval open, which the statement closes and
   replaces with the next. It closes the one in its snapshot, and opens the next
   only if that one was still open: an edge that was rewritten while the
   statement waited has another (OneOpenInterval). A row that a store without
   history created has none, and the statement could not tell whether one was
   opened while it waited, so it needs one in its snapshot.

   An update that reads no row, and a statement that finds another row, or no
   clock or no open interval in its snapshot, writes nothing. The update runs
   again as a transaction, which reads what is current and merges into that, or
   reports the row missing. An edge that is not there when an update reads it is
   reported missing at once.

   A soft delete of an edge is an update that leaves it deleted (deletes): it
   states the row it read, and its interval is closed and replaced in the same
   way. Whoever finds the edge deleted leaves it so.

   A compare-and-set of a node is an update with a condition (claims): here, that
   no other compare-and-set is in the row. Its read finds the row only if the
   condition holds, and a row it does not find is its answer: it changes nothing
   and takes no lock. Its statement needs no condition, because the row it
   replaces is the one that was read. When the statement declines, the condition
   may hold still, so it is read again before the answer is no, and one that
   holds is left to the transaction, which decides it under the row's lock. The
   transaction's statement may have waited for that lock on a snapshot in which
   the id still named a row that is now deleted. PostgreSQL then finds nothing,
   though another row has the id, and the answer is no: the row it was asked
   about is gone. Only a store without history can put a row there meanwhile.

   The statement takes the graph's lock because every recorded writer holds the
   others off with it. No rule below needs it.

   The other writers are a transaction that updates the row, one that rewrites it
   with equal props, one that deletes and creates it again, a store without history that updates it or replaces it under
   the row's lock alone, a clear, a kind removal, which holds the clock but
   not the graph, and the row when it is of the row's kind, and an erasure. An
   erasure removes the row and every interval of it and takes a revision for
   that. Unlike a clear it keeps the clock row, and with it the origin. *)
EXTENDS Naturals, FiniteSets
CONSTANTS Mutant, Entity
VARIABLES
  row,       \* the row: which one of its id, its version, and the updates in it
  open,      \* the open interval: the revision it starts at, and its image
  clock,     \* the clock row: its incarnation and revision
  issued,    \* anchors of committed revisions
  reissued,  \* an anchor was issued twice
  empty,     \* a statement took a revision and changed no row
  twice,     \* the row was left with two open intervals
  drift,     \* a store without history wrote the row last
  graphLock, rowLock, clockLock,
  stage,     \* each update's progress
  read,      \* the row each one-statement update read
  saw,       \* what its snapshot holds
  landed,    \* which row each finished update, or the foreign one, changed
  removal, revision, \* the kind removal's progress and the revision it read
  others     \* the writers that have not run yet
vars == <<row, open, clock, issued, reissued, empty, twice, drift, graphLock, rowLock,
          clockLock, stage, read, saw, landed, removal, revision, others>>

Ones == {"a", "b"}
Updates == Ones \union {"t"}
Versioned == Entity = "node"
\* A rewrite of a node changes its version, as the update in a transaction does.
Others == {"recreate", "foreign", "replace", "clear", "removal", "erase"}
          \union IF Versioned THEN {} ELSE {"rewrite"}
Writers == Updates \union {"foreign"}
Gone == [id |-> 0, version |-> 0, has |-> {}]
NoInterval == [from |-> 0, version |-> 0, has |-> {}]
Nothing == [id |-> 0, matched |-> FALSE, from |-> 0, incarnation |-> 0]
NoClock == [incarnation |-> 0, revision |-> 0]
Exists == row.id > 0
VARIABLE deletes \* the one-statement updates that are deletes
\* The row is there to update.
Live == Exists /\ row.has \cap deletes = {}
\* What a writer that finds no live row has done: nothing, as a delete should.
NotLive(w) == IF w \in deletes THEN "done" ELSE "missing"
VARIABLE claims  \* the updates that are compare-and-sets
VARIABLE refused \* a compare-and-set answered no while its condition held
Holds(w) == Live /\ (w \in claims => row.has \cap claims = {})
\* The last id a row was given stays taken, so that the next one is another.
VARIABLE lastId
all == <<vars, lastId, deletes, claims, refused>>

RowType == [id: 0..3, version: 0..5, has: SUBSET Writers]
TypeOK == /\ row \in RowType
          /\ open \in [from: 0..7, version: 0..5,
                       has: SUBSET Writers]
          /\ clock \in [incarnation: 0..2, revision: 0..7]
          /\ issued \subseteq ((0..2) \X (1..7))
          /\ reissued \in BOOLEAN /\ empty \in BOOLEAN
          /\ twice \in BOOLEAN /\ drift \in BOOLEAN
          /\ graphLock \in Updates \union {"free"}
          /\ rowLock \in Ones \union {"free", "removal"}
          /\ clockLock \in {"free", "removal"}
          /\ stage \in [Updates -> {"new", "read", "waiting", "graph", "row",
                                    "transaction", "locked", "done", "missing"}]
          /\ read \in [Ones -> RowType]
          /\ saw \in [Ones -> [id: 0..3, matched: BOOLEAN, from: 0..7,
                               incarnation: 0..2]]
          /\ landed \in [Writers -> 0..3]
          /\ removal \in {"new", "row", "clock", "done"} /\ revision \in 0..7
          /\ others \subseteq Others /\ lastId \in 1..3
          /\ deletes \subseteq Ones /\ claims \subseteq Updates
          /\ refused \in BOOLEAN

Init == /\ row = [id |-> 1, version |-> 1, has |-> {}] /\ lastId = 1
        /\ deletes \in IF Entity = "node" THEN {{}} ELSE {{}, {"b"}}
        /\ claims \in IF Entity = "node" THEN {{}, {"a", "b"}} ELSE {{}}
        /\ refused = FALSE
        /\ \/ /\ clock = [incarnation |-> 1, revision |-> 1]
              /\ issued = {<<1, 1>>}
              /\ \/ open = [from |-> 1, version |-> 1, has |-> {}] /\ drift = FALSE
                 \/ open = NoInterval /\ drift = TRUE
           \/ /\ clock = NoClock /\ issued = {} /\ open = NoInterval
              /\ drift = TRUE
        /\ reissued = FALSE /\ empty = FALSE /\ twice = FALSE
        /\ graphLock = "free" /\ rowLock = "free" /\ clockLock = "free"
        /\ stage = [w \in Updates |-> IF w \in Ones THEN "new" ELSE "transaction"]
        /\ read = [w \in Ones |-> Gone] /\ saw = [w \in Ones |-> Nothing]
        /\ landed = [w \in Writers |-> 0]
        /\ removal = "new" /\ revision = 0
        \* Any two of the other writers beside the three updates.
        /\ others \in {some \in SUBSET Others : Cardinality(some) = 2}

\* Commits the revision after `last` and leaves the clock at it.
Incarnation == IF clock.revision = 0 THEN clock.incarnation + 1
               ELSE clock.incarnation
Commit(last) ==
  /\ issued' = issued \union {<<Incarnation, last + 1>>}
  /\ reissued' = (reissued \/ <<Incarnation, last + 1>> \in issued)
  /\ clock' = [incarnation |-> Incarnation, revision |-> last + 1]
Interval(from, image) ==
  [from |-> from, version |-> image.version, has |-> image.has]
Updated(image, w) ==
  [image EXCEPT !.version = IF Versioned THEN @ + 1 ELSE @, !.has = @ \union {w}]

----------------------------------------------------------------------------
\* The one-statement update.

OneReads(w) ==
  /\ stage[w] = "new"
  /\ stage' = [stage EXCEPT ![w] = IF Holds(w) THEN "read"
                                   ELSE IF w \in claims THEN "missing"
                                   ELSE IF Entity = "node" THEN "transaction"
                                   ELSE NotLive(w)]
  /\ read' = [read EXCEPT ![w] = row]
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, graphLock,
                 rowLock, clockLock, saw, landed, removal, revision, others,
                 lastId, deletes, claims, refused>>

Same(w) == /\ Versioned => row.version = read[w].version
           /\ row.has = read[w].has
OneStart(w) ==
  /\ stage[w] = "read"
  /\ stage' = [stage EXCEPT ![w] = "waiting"]
  /\ saw' = [saw EXCEPT ![w] =
       [id |-> row.id, matched |-> Live /\ Same(w), from |-> open.from,
        incarnation |-> IF clock.revision = 0 THEN 0 ELSE clock.incarnation]]
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, graphLock,
                 rowLock, clockLock, read, landed, removal, revision, others,
                 lastId, deletes, claims, refused>>

\* What the snapshot alone decides, before any wait.
Attempts(w) == /\ saw[w].matched
               /\ saw[w].incarnation > 0 \/ Mutant = "keeps-a-row-without-a-clock"
               /\ \/ saw[w].from > 0
                  \/ Mutant \in {"keeps-a-row-without-a-clock",
                                "opens-the-first-interval"}
OneLocksGraph(w) ==
  /\ stage[w] = "waiting"
  /\ graphLock = "free" \/ Mutant = "no-graph-lock"
  /\ graphLock' = IF Attempts(w) /\ Mutant # "no-graph-lock" THEN w ELSE graphLock
  /\ stage' = [stage EXCEPT ![w] = IF Attempts(w) THEN "graph"
                                   ELSE "transaction"]
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, rowLock,
                 clockLock, read, saw, landed, removal, revision, others,
                 lastId, deletes, claims, refused>>

\* The row's lock, and the row as it is then.
Matches(w) == /\ Live
              /\ row.id = saw[w].id
              /\ Same(w) \/ Mutant = "trusts-the-row-it-read"
OneLocksRow(w) ==
  /\ stage[w] = "graph" /\ rowLock = "free"
  /\ IF Matches(w)
     THEN /\ rowLock' = w /\ stage' = [stage EXCEPT ![w] = "row"]
          /\ UNCHANGED graphLock
     ELSE /\ stage' = [stage EXCEPT ![w] = IF Mutant = "advances-without-its-row"
                                           THEN "row" ELSE "transaction"]
          /\ graphLock' = IF Mutant = "advances-without-its-row" THEN w
                          ELSE IF graphLock = w THEN "free" ELSE graphLock
          /\ UNCHANGED rowLock
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, clockLock,
                 read, saw, landed, removal, revision, others, lastId, deletes, claims, refused>>

\* Everything after the last wait, and the commit.
Advances(w) == clock.revision > 0 /\ saw[w].incarnation = clock.incarnation
\* The interval in the snapshot is still the open one.
Closes(w) == IF saw[w].from = 0 THEN Mutant = "opens-the-first-interval"
             ELSE open.from = saw[w].from \/ Mutant = "opens-beside-another"
LeavesTwo(w) == \/ open.from > 0 /\ open.from # saw[w].from
                \/ Mutant = "opens-without-closing"
OneFinishes(w) ==
  /\ stage[w] = "row"
  /\ clockLock = "free" \/ Mutant = "no-clock-lock"
  /\ graphLock' = IF graphLock = w THEN "free" ELSE graphLock
  /\ rowLock' = IF rowLock = w THEN "free" ELSE rowLock
  /\ LET writes == rowLock = w
         commits == Advances(w) /\ (~writes \/ Closes(w))
         after == Updated(read[w], w)
         next == [after EXCEPT !.id = row.id]
     IN /\ IF commits
           THEN Commit(clock.revision) /\ empty' = (empty \/ ~writes)
           ELSE UNCHANGED <<clock, issued, reissued, empty>>
        /\ IF writes /\ (commits \/ Mutant = "keeps-a-row-without-a-clock")
           THEN /\ row' = next
                /\ landed' = [landed EXCEPT ![w] = row.id]
                /\ stage' = [stage EXCEPT ![w] = "done"]
                /\ drift' = FALSE
                /\ open' = IF commits THEN Interval(clock.revision + 1, next)
                           ELSE open
                /\ twice' = (twice \/ (commits /\ LeavesTwo(w)))
           ELSE /\ stage' = [stage EXCEPT ![w] = "transaction"]
                /\ UNCHANGED <<row, landed, drift, open, twice>>
  /\ read' = [read EXCEPT ![w] = Gone] /\ saw' = [saw EXCEPT ![w] = Nothing]
  /\ UNCHANGED <<clockLock, removal, revision, others, lastId, deletes, claims, refused>>

----------------------------------------------------------------------------
\* The update in a transaction, which reads the row under the graph's lock.

TransactionLocksGraph(w) ==
  /\ stage[w] = "transaction" /\ graphLock = "free"
  /\ graphLock' = w /\ stage' = [stage EXCEPT ![w] = "locked"]
  /\ saw' = IF w \in claims THEN [saw EXCEPT ![w] = [Nothing EXCEPT !.id = row.id]]
            ELSE saw
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, rowLock,
                 clockLock, read, landed, removal, revision, others,
                 lastId, deletes, claims, refused>>

\* The row in a compare-and-set's snapshot was replaced while it waited.
WasReplaced(w) == w \in claims /\ saw[w].id > 0 /\ saw[w].id # row.id
TransactionCommits(w) ==
  /\ stage[w] = "locked" /\ rowLock = "free"
  /\ \E finds \in {TRUE} \union (IF WasReplaced(w) THEN {FALSE} ELSE {}) :
     /\ clockLock = "free" \/ ~finds \/ ~Holds(w)
     /\ graphLock' = "free"
     /\ IF finds /\ (Holds(w) \/ (Live /\ Mutant = "transaction-ignores-the-condition"))
        THEN /\ Commit(clock.revision)
             /\ row' = Updated(row, w) /\ drift' = FALSE
             /\ open' = Interval(clock.revision + 1, Updated(row, w))
             /\ landed' = [landed EXCEPT ![w] = row.id]
             /\ stage' = [stage EXCEPT ![w] = "done"]
        ELSE /\ stage' = [stage EXCEPT ![w] = NotLive(w)]
             /\ UNCHANGED <<clock, issued, reissued, row, drift, open, landed>>
     /\ UNCHANGED <<empty, twice, rowLock, clockLock, read, saw, removal, revision,
                    others, lastId, deletes, claims, refused>>

\* A compare-and-set whose statement declined reads its condition again.
ReadsAgain(w) ==
  /\ stage[w] = "transaction" /\ w \in claims
  /\ ~Holds(w) \/ Mutant = "takes-a-decline-for-no"
  /\ stage' = [stage EXCEPT ![w] = "missing"]
  /\ refused' = (refused \/ Holds(w))
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift, graphLock,
                 rowLock, clockLock, read, saw, landed, removal, revision,
                 others, lastId, deletes, claims>>

----------------------------------------------------------------------------
\* The others, each one step after its last wait.

Unlocked == graphLock = "free" /\ rowLock = "free" /\ clockLock = "free"
Fresh == [id |-> lastId + 1, version |-> 1, has |-> {}]

\* A transaction deletes the row and creates it again, equal to the first.
Recreate ==
  /\ "recreate" \in others /\ Unlocked /\ Exists
  /\ others' = others \ {"recreate"}
  /\ Commit(clock.revision) /\ row' = Fresh /\ lastId' = lastId + 1
  /\ open' = Interval(clock.revision + 1, Fresh) /\ drift' = FALSE
  /\ UNCHANGED <<empty, twice, graphLock, rowLock, clockLock, stage, read, saw, landed,
                 removal, revision, deletes, claims, refused>>

\* A transaction updates the row with the props it has.
Rewrite ==
  /\ "rewrite" \in others /\ Unlocked /\ Live
  /\ others' = others \ {"rewrite"}
  /\ Commit(clock.revision)
  /\ open' = Interval(clock.revision + 1, row) /\ drift' = FALSE
  /\ UNCHANGED <<row, empty, twice, graphLock, rowLock, clockLock, stage, read, saw, landed,
                 removal, revision, lastId, deletes, claims, refused>>

\* A store without history updates the row, or replaces it with an equal one.
Foreign ==
  /\ "foreign" \in others /\ rowLock = "free" /\ Live
  /\ others' = others \ {"foreign"}
  /\ row' = Updated(row, "foreign") /\ drift' = TRUE
  /\ landed' = [landed EXCEPT !["foreign"] = row.id]
  /\ UNCHANGED <<open, clock, issued, reissued, empty, twice, graphLock, rowLock,
                 clockLock, stage, read, saw, removal, revision, lastId, deletes, claims, refused>>
Replace ==
  /\ "replace" \in others /\ rowLock = "free" /\ Exists
  /\ others' = others \ {"replace"}
  /\ row' = Fresh /\ lastId' = lastId + 1 /\ drift' = TRUE
  /\ UNCHANGED <<open, clock, issued, reissued, empty, twice, graphLock, rowLock,
                 clockLock, stage, read, saw, landed, removal, revision, deletes, claims, refused>>

Clear ==
  /\ "clear" \in others /\ Unlocked /\ removal \in {"new", "done"}
  /\ others' = others \ {"clear"}
  /\ row' = Gone /\ open' = NoInterval /\ drift' = FALSE
  /\ clock' = [clock EXCEPT !.revision = 0]
  /\ UNCHANGED <<issued, reissued, empty, twice, graphLock, rowLock, clockLock, stage,
                 read, saw, landed, removal, revision, lastId, deletes, claims, refused>>

\* It waits for every lock, then removes the row and its history at a revision
\* of its own, which no interval starts at.
Erase ==
  /\ "erase" \in others /\ (Unlocked \/ Mutant = "erase-skips-the-locks")
  /\ (Exists \/ open.from > 0)
  /\ others' = others \ {"erase"}
  /\ row' = Gone /\ drift' = FALSE
  /\ open' = IF Mutant = "erase-leaves-the-open-interval" THEN open ELSE NoInterval
  /\ IF Mutant = "erase-drops-the-clock"
     THEN clock' = NoClock /\ UNCHANGED <<issued, reissued>>
     ELSE Commit(clock.revision)
  /\ UNCHANGED <<empty, twice, graphLock, rowLock, clockLock, stage, read, saw, landed,
                 removal, revision, lastId, deletes, claims, refused>>

\* A removal of another kind takes no lock on the row.
RemovalStarts ==
  /\ removal = "new" /\ "removal" \in others
  /\ removal' = "row"
  /\ rowLock' \in {rowLock} \union (IF rowLock = "free" THEN {"removal"} ELSE {})
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift,
                 graphLock, clockLock, stage, read, saw, landed, revision,
                 others, lastId, deletes, claims, refused>>
RemovalReads ==
  /\ removal = "row" /\ clockLock = "free"
  /\ removal' = "clock" /\ clockLock' = "removal" /\ revision' = clock.revision
  /\ UNCHANGED <<row, open, clock, issued, reissued, empty, twice, drift,
                 graphLock, rowLock, stage, read, saw, landed, others, lastId, deletes, claims, refused>>
RemovalCommits ==
  /\ removal = "clock"
  /\ removal' = "done" /\ clockLock' = "free"
  /\ Commit(revision)
  /\ IF rowLock = "removal"
     THEN rowLock' = "free" /\ row' = Gone /\ open' = NoInterval /\ drift' = FALSE
     ELSE UNCHANGED <<rowLock, row, open, drift>>
  /\ UNCHANGED <<empty, twice, graphLock, stage, read, saw, landed, revision,
                 others, lastId, deletes, claims, refused>>

Done == /\ \A w \in Updates : stage[w] \in {"done", "missing"}
        /\ UNCHANGED all

Next == \/ \E w \in Ones : OneReads(w) \/ OneStart(w) \/ OneLocksGraph(w)
                           \/ OneLocksRow(w) \/ OneFinishes(w)
        \/ \E w \in Updates : TransactionLocksGraph(w) \/ TransactionCommits(w)
        \/ \E w \in Ones : ReadsAgain(w)
        \/ Rewrite \/ Recreate \/ Foreign \/ Replace \/ Clear \/ Erase
        \/ RemovalStarts \/ RemovalReads \/ RemovalCommits \/ Done
Spec == Init /\ [][Next]_all

\* No two commits have one anchor.
AnchorsAreUnique == ~reissued
\* The open interval describes the row, unless a store without history wrote it.
HistoryFollowsTheRow ==
  ~drift => IF Exists
            THEN /\ open.from > 0 /\ open.from <= clock.revision
                 /\ open.version = row.version /\ open.has = row.has
            ELSE open.from = 0
\* A row has one open interval at a time.
OneOpenInterval == ~twice
\* A finished update is in the row it changed, whatever was written since. So is
\* what a store without history wrote.
NoUpdateIsLost == \A w \in Writers : landed[w] = row.id /\ Exists => w \in row.has
\* A revision an update took names the row it changed.
RevisionsHaveRows == ~empty
\* Of the compare-and-sets that expect one state, one changes the row.
OneClaimWins == Cardinality(row.has \cap claims) <= 1
\* The answer no was true when it was read. One that a transaction gives
\* where the row WasReplaced is about a row that is gone.
RefusalsAreTrue == ~refused
===============================================================================
