---------------------------- MODULE HistoryErasure ----------------------------
(* The erasure of a subject's history beside the consumers that reason from it.

   An erasure removes a subject, one node here with its incident edges, and
   every row the recorded relations hold of it. An identity assertion of the
   subject is an edge here: it links the subject to another node, it goes whole
   with either, and the entries of the identity transition log that name it or
   the subject are its rows at the revisions it changed. What is left cannot say that
   something is missing: a revision that also wrote another row still has a row.
   So the erasure commits a floor, its own revision, with the removal, and a
   consumer that starts below the floor is refused instead of answered.

   Every statement reads the rows committed when it starts, as on PostgreSQL at
   READ COMMITTED. A consumer is one of:
   - "reader": what changed since an anchor, in several statements without a
     lock. First the clock, the origin and the floor; then whether each revision
     left a row; then the changed nodes and the changed edges, in any order.
     Each of these last carries the origin and the floor of its own snapshot.
     One check before them is not enough, and neither is a check on one of them.
     The probe for changed identity assertions is one more of these.
   - "journal": the same question of a store without history, which a journal
     answers in one statement after the first.
   - "fence": the same question inside a transaction that holds the graph lock.
   - "replay": which identity changes are in a range of revisions, given by its
     first. It reads the recorded assertions and the log in many statements
     without a lock, and then the floor: what an erasure took from any of them,
     a floor read afterwards tells. Two nodes that only the subject linked come
     apart in the past that is left, and the erasure's own revision, at which
     they came apart live, has lost its entry as well.
   - "incremental": a merge from a recorded fork point. Its plan reads the
     ancestor in the recorded relations and the target live, without a lock. Its
     commit holds the lock and checks the floor again.
   - "saved": such a plan, applied later by a commit that refuses a target whose
     revision moved. Nothing checks the fork point then, so the plan must.
   - "snapshot": a merge into the target it forked from, fenced the same way.

   The branch of a merge edited the subject. A merge that finds the subject in
   the ancestor but not in the target leaves it deleted; one that does not find
   it in the ancestor takes the branch's for a new node. Of two edits it may keep
   the target's. It deletes what the target had deleted, or what its branch did.
   A commit writes or deletes a row only while it is what the plan saw: absent,
   or at that version and with that content. Versions restart when an id is
   created again, so a version cannot tell a node from its successor, and a
   successor with the same content leads to the same plan. The commit of a merge
   from a fork point that is a store of its own has the same rule, and no floor
   to check.

   The consumers do not act on each other, so a behaviour has one. An erasure
   may leave a row of another subject at its revision or may not. Writers and
   clear() are one step, as the lock makes them. A graph without an identity
   that outlives clear() cannot tell a later history from its own, so a clear is
   modeled for the reader, whose statements it can fall between; the fence and
   the merge commits check the origin under the lock, and a pinned read's is
   RecordedRead's subject. *)
EXTENDS Naturals, FiniteSets
CONSTANTS Mutant, Last, Contents
VARIABLES
  clock,   \* the graph's revision
  floor,   \* the erasure floor, 0 when there is none
  version, \* the live subject's version, 0 when there is no live subject
  holds,   \* what its row holds, 0 when there is none
  linked,  \* the subject's edge is live
  nodes, edges, others, \* the revisions at which the relations hold a row of the
                        \* subject, of its edges, and of other subjects
  wasNode, wasEdge,     \* the revisions at which each changed, erased or not
  cleared, \* the graph was cleared and has another origin
  lock,    \* who holds the graph lock
  erase,   \* the erasure: "idle", "locked", "found" or "done"
  found,   \* the revisions of the rows the erasure found, nodes then edges
  misreported, \* an erasure reported a removal that was not complete
  role,    \* which consumer this behaviour has
  step,    \* the consumer's progress
  since,   \* the consumer's anchor or fork point
  seen,    \* the revision the consumer read from the clock
  keyed,   \* the reader's key statements that have run
  missed,  \* a change of the subject up to seen is missing from the answer
  base,    \* the plan found the subject in the ancestor
  planned, \* the version the plan saw, 0 for none
  read,    \* what the plan read in the row, 0 for none
  overwrote, \* a merge wrote or deleted a row its plan had not read
  erased,  \* the subject was erased after the merge's branch forked
  revived  \* a merge wrote a branch's copy of an erased subject

graph == <<clock, floor, version, holds, linked, nodes, edges, others, wasNode, wasEdge, cleared>>
eraser == <<erase, found, misreported>>
consumer == <<since, seen, keyed, missed, base, planned, read, overwrote, revived>>
vars == <<graph, lock, eraser, role, step, consumer, erased>>

\* A merge's commit may follow the last revision the others make.
Revisions == 1..(Last + 1)
Merges == {"incremental", "saved", "snapshot"}
Readers == {"reader", "journal"}
Roles == Merges \cup Readers \cup {"fence", "replay"}
Keys == {"nodes", "edges", "identity"}
Ends == {"bounded", "unbounded", "erased", "merged", "refused"}
Nobody == "nobody"

TypeOK ==
  /\ clock \in 0..(Last + 1) /\ floor \in 0..Last /\ version \in 0..(Last + 1) /\ linked \in BOOLEAN
  /\ nodes \subseteq Revisions /\ edges \subseteq Revisions /\ others \subseteq Revisions
  /\ wasNode \subseteq Revisions /\ wasEdge \subseteq Revisions
  /\ cleared \in BOOLEAN /\ lock \in {Nobody, "erase", "consumer"}
  /\ erase \in {"idle", "locked", "found", "done"}
  /\ found \in (SUBSET Revisions) \X (SUBSET Revisions)
  /\ role \in Roles
  /\ step \in {"new", "forked", "fenced", "opened", "counted", "ancestor", "planned", "locked"} \cup Ends
  /\ since \in 0..Last /\ seen \in 0..Last /\ keyed \subseteq Keys
  /\ base \in BOOLEAN /\ planned \in 0..Last
  /\ holds \in 0..Contents /\ read \in 0..Contents /\ overwrote \in BOOLEAN
  /\ missed \in BOOLEAN /\ erased \in BOOLEAN
  /\ misreported \in BOOLEAN /\ revived \in BOOLEAN

Init ==
  /\ clock = 1 /\ floor = 0 /\ version = 1 /\ holds = 1 /\ linked = FALSE
  /\ nodes = {1} /\ wasNode = {1} /\ edges = {} /\ wasEdge = {} /\ others = {1}
  /\ cleared = FALSE /\ lock = Nobody
  /\ erase = "idle" /\ found = <<{}, {}>> /\ misreported = FALSE
  /\ role \in Roles /\ step = "new"
  /\ since = 0 /\ seen = 0 /\ keyed = {} /\ missed = FALSE
  /\ base = FALSE /\ planned = 0 /\ read = 0 /\ overwrote = FALSE
  /\ erased = FALSE /\ revived = FALSE

-------------------------------------------------------------------------------
Next1 == clock + 1

\* A captured commit: some of the subject, its edge, and another subject. An edge
\* needs its endpoint, and a node's delete takes its edges.
Write(node, edge, other) ==
  /\ lock = Nobody /\ clock < Last /\ (node # "keep" \/ edge \/ other)
  /\ node = "delete" => version > 0 /\ ~edge
  /\ edge => version > 0 \/ node = "put"
  /\ clock' = Next1
  /\ version' = CASE node = "put" -> version + 1
                  [] node = "delete" -> 0
                  [] OTHER -> version
  /\ holds' \in CASE node = "put" -> IF role \in Merges THEN 1..Contents ELSE {1}
                   [] node = "delete" -> {0}
                   [] OTHER -> {holds}
  /\ nodes' = IF node = "keep" THEN nodes ELSE nodes \cup {Next1}
  /\ wasNode' = IF node = "keep" THEN wasNode ELSE wasNode \cup {Next1}
  /\ linked' = (edge \/ (linked /\ node # "delete"))
  /\ LET moved == IF edge \/ (linked /\ node = "delete") THEN {Next1} ELSE {} IN
     /\ edges' = edges \cup moved
     /\ wasEdge' = wasEdge \cup moved
  /\ others' = IF other THEN others \cup {Next1} ELSE others
  /\ UNCHANGED <<floor, cleared, lock, eraser, role, step, consumer, erased>>

\* The clock's row goes with the history, and the floor with it. A store that
\* only keeps a journal seeds the clock again, above where it was.
Clear ==
  /\ role \in Readers /\ lock = Nobody /\ ~cleared
  /\ role = "journal" => clock < Last
  /\ cleared' = TRUE /\ clock' = (IF role = "journal" THEN Next1 ELSE 0) /\ floor' = 0 /\ version' = 0 /\ holds' = 0 /\ linked' = FALSE
  /\ nodes' = {} /\ edges' = {} /\ others' = {}
  /\ UNCHANGED <<wasNode, wasEdge, lock, eraser, role, step, consumer, erased>>

-------------------------------------------------------------------------------
\* The erasure's transaction. Nothing it does is visible before it commits.
EraseLock ==
  /\ erase = (IF Mutant = "finds-before-the-lock" THEN "found" ELSE "idle")
  /\ lock = Nobody /\ clock < Last
  /\ lock' = "erase" /\ erase' = "locked"
  /\ UNCHANGED <<graph, found, misreported, role, step, consumer, erased>>

EraseFind ==
  /\ erase = (IF Mutant = "finds-before-the-lock" THEN "idle" ELSE "locked")
  /\ found' = <<nodes, IF Mutant = "erases-by-entity" THEN {} ELSE edges>>
  /\ erase' = "found"
  /\ UNCHANGED <<graph, lock, misreported, role, step, consumer, erased>>

\* A removal that finds nothing changes nothing.
EraseNothing ==
  /\ erase = (IF Mutant = "finds-before-the-lock" THEN "locked" ELSE "found")
  /\ lock = "erase" /\ found = <<{}, {}>> /\ version = 0
  /\ erase' = "done"
  /\ misreported' = (misreported \/ nodes # {} \/ edges # {})
  /\ lock' = IF Mutant = "nothing-keeps-the-lock" THEN lock ELSE Nobody
  /\ UNCHANGED <<graph, found, role, step, consumer, erased>>

EraseCommit(other) ==
  /\ erase = (IF Mutant = "finds-before-the-lock" THEN "locked" ELSE "found")
  /\ lock = "erase" /\ (found # <<{}, {}>> \/ version > 0)
  /\ LET at == IF Mutant = "keeps-the-revision" THEN clock ELSE Next1 IN
     /\ clock' = at
     /\ floor' = CASE Mutant = "raises-no-floor" -> floor
                   [] Mutant = "floor-below-the-revision" -> at - 1
                   [] OTHER -> at
     /\ wasNode' = IF version > 0 THEN wasNode \cup {at} ELSE wasNode
     /\ wasEdge' = IF linked THEN wasEdge \cup {at} ELSE wasEdge
     /\ others' = IF other THEN others \cup {at} ELSE others
  /\ version' = 0 /\ holds' = 0 /\ linked' = FALSE
  /\ nodes' = nodes \ found[1] /\ edges' = edges \ found[2]
  /\ misreported' = (misreported \/ nodes' # {} \/ edges' # {})
  /\ erase' = "done" /\ lock' = Nobody /\ found' = <<{}, {}>>
  /\ erased' = (step # "new")
  /\ UNCHANGED <<cleared, role, step, consumer>>

-------------------------------------------------------------------------------
\* THE decision every consumer shares: the span from an anchor at the floor or
\* above it is whole.
Below(anchor) == IF Mutant = "refuses-the-floor-itself" /\ floor > 0
                 THEN anchor <= floor ELSE anchor < floor
Own == ~cleared \/ Mutant = "trusts-another-origin"
Span(anchor, upTo) == (anchor + 1)..upTo
Evidenced(anchor, upTo) == Span(anchor, upTo) \subseteq nodes \cup edges \cup others
\* The rows name no change of the key, which changed in the span.
Omits(rows, was, anchor, upTo) ==
  was \cap Span(anchor, upTo) # {} /\ ~(\E revision \in rows : revision > anchor)

\* The anchor was minted earlier, when the clock said so.
ReaderOpen ==
  /\ role \in Readers /\ step = "new"
  /\ since' \in 0..(IF cleared THEN Last ELSE clock) /\ seen' = clock
  /\ step' = CASE cleared -> "unbounded"
               [] Below(since') -> "erased"
               [] since' = clock -> IF role = "journal" THEN "bounded" ELSE "counted"
               [] OTHER -> "opened"
  /\ UNCHANGED <<graph, lock, eraser, role, keyed, missed, base, planned, read, overwrote, revived, erased>>

ReaderCount ==
  /\ role = "reader" /\ step = "opened"
  /\ step' = IF Evidenced(since, seen) THEN "counted" ELSE "unbounded"
  /\ UNCHANGED <<graph, lock, eraser, role, consumer, erased>>

\* Every key statement judges the floor of its own snapshot.
Carries(key) == CASE Mutant = "checks-before-the-last" -> FALSE
                  [] Mutant = "one-statement-carries" -> key = "nodes"
                  [] OTHER -> TRUE
ReaderKeys(key) ==
  /\ role = "reader" /\ step = "counted" /\ key \notin keyed
  /\ LET rows == CASE key = "nodes" -> nodes [] key = "edges" -> edges [] OTHER -> {}
         was == CASE key = "nodes" -> wasNode [] key = "edges" -> wasEdge [] OTHER -> {}
         next == IF keyed \cup {key} = Keys THEN "bounded" ELSE "counted"
     IN /\ missed' = (missed \/ Omits(rows, was, since, seen))
        /\ step' = CASE ~Own -> "unbounded"
                     [] Carries(key) /\ Below(since) -> "erased"
                     [] OTHER -> next
  /\ keyed' = keyed \cup {key}
  /\ UNCHANGED <<graph, lock, eraser, role, since, seen, base, planned, read, overwrote, revived, erased>>

JournalRead ==
  /\ role = "journal" /\ step = "opened"
  /\ missed' = (Omits(nodes, wasNode, since, seen) \/ Omits(edges, wasEdge, since, seen))
  /\ step' = CASE ~Own -> "unbounded"
               [] Below(since) /\ Mutant # "checks-before-the-last" -> "erased"
               [] ~Evidenced(since, seen) -> "unbounded"
               [] OTHER -> "bounded"
  /\ UNCHANGED <<graph, lock, eraser, role, since, seen, keyed, base, planned, read, overwrote, revived, erased>>

\* A range that starts at a revision needs what changed since the one before it.
ReplayOpen ==
  /\ role = "replay" /\ step = "new"
  /\ since' \in 0..clock /\ seen' = clock
  /\ step' = IF Mutant = "replay-judges-first" /\ Below(since') THEN "erased" ELSE "opened"
  /\ UNCHANGED <<graph, lock, eraser, role, keyed, missed, base, planned, read, overwrote, revived, erased>>

ReplayRead ==
  /\ role = "replay" /\ step = "opened"
  /\ missed' = Omits(edges, wasEdge, since, seen) /\ step' = "counted"
  /\ UNCHANGED <<graph, lock, eraser, role, since, seen, keyed, base, planned, read, overwrote, revived, erased>>

ReplayFloor ==
  /\ role = "replay" /\ step = "counted"
  /\ step' = CASE Mutant = "replay-judges-first" -> "bounded"
               [] Mutant = "replay-trusts-the-erasing-revision" /\ since + 1 = floor -> "bounded"
               [] Below(since) -> "erased"
               [] OTHER -> "bounded"
  /\ UNCHANGED <<graph, lock, eraser, role, consumer, erased>>

-------------------------------------------------------------------------------
ConsumerLock ==
  /\ lock = Nobody
  /\ step = (IF role = "fence" THEN "new" ELSE "planned") /\ role \notin Readers \cup {"replay"}
  /\ lock' = "consumer" /\ step' = "locked"
  /\ UNCHANGED <<graph, eraser, role, consumer, erased>>

\* Its statements run under the lock, so they read one state.
FenceDecide ==
  /\ role = "fence" /\ step = "locked"
  /\ since' \in 0..clock /\ seen' = clock
  /\ step' = CASE Below(since') /\ Mutant # "fence-ignores-the-floor" -> "erased"
               [] ~Evidenced(since', clock) -> "unbounded"
               [] OTHER -> "bounded"
  /\ missed' = (Omits(nodes, wasNode, since', clock) \/ Omits(edges, wasEdge, since', clock))
  /\ lock' = Nobody
  /\ UNCHANGED <<graph, eraser, role, keyed, base, planned, read, overwrote, revived, erased>>

-------------------------------------------------------------------------------
Fork ==
  /\ role \in Merges /\ step = "new" /\ version > 0
  /\ since' = clock /\ step' = "forked" /\ erased' = FALSE
  /\ UNCHANGED <<graph, lock, eraser, role, seen, keyed, missed, base, planned, read, overwrote, revived>>

Recorded == role # "snapshot"
\* A plan first notes the target's revision, to tell at its end that it moved.
PlanFence ==
  /\ role \in Merges /\ step = "forked"
  /\ seen' = clock /\ step' = "fenced"
  /\ UNCHANGED <<graph, lock, eraser, role, since, keyed, missed, base, planned, read, overwrote, revived, erased>>

PlanOpen ==
  /\ role \in Merges /\ step = "fenced"
  /\ step' = CASE Recorded /\ Below(since) /\ Mutant # "plan-ignores-the-floor" -> "refused"
               [] ~Recorded /\ clock # since -> "refused"
               [] OTHER -> "opened"
  /\ UNCHANGED <<graph, lock, eraser, role, consumer, erased>>

PlanAncestor ==
  /\ role \in Merges /\ step = "opened"
  /\ base' = IF Recorded THEN \E revision \in nodes : revision <= since ELSE version > 0
  /\ step' = "ancestor"
  /\ UNCHANGED <<graph, lock, eraser, role, since, seen, keyed, missed, planned, read, overwrote, revived, erased>>

PlanTarget ==
  /\ role \in Merges /\ step = "ancestor"
  /\ planned' = version /\ read' = holds /\ step' = "planned"
  /\ UNCHANGED <<graph, lock, eraser, role, since, seen, keyed, missed, base, overwrote, revived, erased>>

\* A planner that sees the target move refuses at once. That only saves work: no
\* invariant needs it.
PlanRefuse ==
  /\ role \in Merges /\ step \in {"fenced", "opened", "ancestor", "planned"} /\ clock # seen
  /\ step' = "refused"
  /\ UNCHANGED <<graph, lock, eraser, role, consumer, erased>>

\* What the commit checks under the lock, and the plan's write of the subject.
Holds == CASE role = "incremental" -> ~Below(since) \/ Mutant = "commit-ignores-the-floor"
           [] OTHER -> clock = seen \/ Mutant = "saved-plan-is-unfenced"
Brings == planned > 0 \/ ~base
SameRow == CASE Mutant = "commit-trusts-the-version" -> version = planned
             [] Mutant = "commit-ignores-an-absent-row" -> planned = 0 \/ (version = planned /\ holds = read)
             [] OTHER -> version = planned /\ holds = read

MergeRefuse ==
  /\ role \in Merges /\ step = "locked" /\ (~Holds \/ ~SameRow)
  /\ step' = "refused" /\ lock' = Nobody
  /\ UNCHANGED <<graph, eraser, role, consumer, erased>>

\* A commit may write rows of the target's own changes again, or nothing. One
\* that wrote nothing may still advance the revision, and a delete of a row that
\* is absent writes nothing.
MergeCommit(node, edge, other) ==
  /\ role \in Merges /\ step = "locked" /\ Holds
  /\ node # "keep" => SameRow
  /\ node = "put" => Brings
  /\ node = "delete" => base
  /\ edge => linked /\ node # "delete"
  /\ LET writes == node = "put" \/ (node = "delete" /\ version > 0)
         moved == edge \/ (node = "delete" /\ linked)
     IN /\ clock' \in (IF writes \/ moved \/ other THEN {Next1} ELSE {clock, Next1})
        /\ nodes' = IF writes THEN nodes \cup {Next1} ELSE nodes
        /\ wasNode' = IF writes THEN wasNode \cup {Next1} ELSE wasNode
        /\ edges' = IF moved THEN edges \cup {Next1} ELSE edges
        /\ wasEdge' = IF moved THEN wasEdge \cup {Next1} ELSE wasEdge
  /\ version' = CASE node = "put" -> version + 1 [] node = "delete" -> 0 [] OTHER -> version
  /\ holds' = CASE node = "put" -> 1 [] node = "delete" -> 0 [] OTHER -> holds
  /\ linked' = (linked /\ node # "delete")
  /\ others' = IF other THEN others \cup {Next1} ELSE others
  /\ overwrote' = (node # "keep" /\ holds # read)
  /\ revived' = (node = "put" /\ erased)
  /\ step' = "merged" /\ lock' = Nobody
  /\ UNCHANGED <<floor, cleared, eraser, role, since, seen, keyed, missed, base, planned, read, erased>>

-------------------------------------------------------------------------------
\* The model's clock is bounded. Otherwise a behaviour ends when the consumer is
\* answered and the lock is free. A waiter that nobody lets in is a deadlock.
Done == /\ step \in Ends \/ clock = Last
        /\ lock = Nobody
        /\ UNCHANGED vars

Next ==
  \/ \E node \in {"keep", "put", "delete"}, edge, other \in BOOLEAN : Write(node, edge, other)
  \/ Clear
  \/ EraseLock \/ EraseFind \/ EraseNothing \/ \E other \in BOOLEAN : EraseCommit(other)
  \/ ReaderOpen \/ FenceDecide \/ ReaderCount \/ \E key \in Keys : ReaderKeys(key)
  \/ ReplayOpen \/ ReplayRead \/ ReplayFloor
  \/ JournalRead \/ ConsumerLock \/ Fork \/ PlanFence \/ PlanOpen \/ PlanAncestor \/ PlanTarget \/ PlanRefuse
  \/ MergeRefuse
  \/ \E node \in {"keep", "put", "delete"}, edge, other \in BOOLEAN : MergeCommit(node, edge, other)
  \/ Done
Spec == Init /\ [][Next]_vars

\* A bounded answer names every change of the subject up to the clock it read.
NoSilentOmission == step = "bounded" => ~missed
\* No merge brings back a copy of a subject that was erased after its fork.
NoResurrection == ~revived
\* No merge writes over, or deletes, a row that its plan has not read.
NoLostWrite == ~overwrote
\* A reported erasure left no row of the subject.
ReportIsTrue == ~misreported
\* The floor refuses only what starts below it.
CompleteFromTheFloor == step = "erased" => since < floor \/ cleared
===============================================================================
