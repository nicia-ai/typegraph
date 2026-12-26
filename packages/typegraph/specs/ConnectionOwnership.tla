---------------------------- MODULE ConnectionOwnership ----------------------------
(***************************************************************************)
(* Who may send on one physical connection while a TypeGraph-opened        *)
(* transaction frame is open on it.                                        *)
(*                                                                         *)
(* TransactionSession.tla is the contract of the calls inside one          *)
(* transaction. This module is the contract around it: the connection is   *)
(* shared by every operation of a backend built on one serialized client,  *)
(* and the engine has one transaction per connection, so a statement sent  *)
(* by anything else between a frame's BEGIN and its COMMIT or ROLLBACK     *)
(* runs inside that frame.                                                 *)
(*                                                                         *)
(* An operation is a frame (BEGIN, statements, COMMIT or ROLLBACK) or a    *)
(* direct action (a root statement or a managed physical shutdown on its  *)
(* handle). It is issued from outside every frame, or from inside the body *)
(* of an open frame, which may await it before carrying on.                *)
(*                                                                         *)
(* Two things are known of an operation, and a test reads both without     *)
(* asking TypeGraph. `phase` is what the connection saw of it: the         *)
(* statements it sent and what its COMMIT or ROLLBACK met. `reported` is   *)
(* what its promise settled with. The contract is that the two agree: an   *)
(* operation reports the outcome the connection gave its writes.           *)
(*                                                                         *)
(* Design is how an operation meets a held connection: "wait" until the    *)
(* frame completes, refusing what the holder's own body issues (which      *)
(* could only deadlock), or "refuse" outright. Both are the contract.      *)
(*                                                                         *)
(* Mutant names a deliberately weakened rule. "none" is the contract; each *)
(* other value must violate a named invariant (tests/formal).              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Ops,       \* operation slots
  None,      \* model value: no operation
  Outside,   \* model value: issued from outside every frame body
  Design,    \* "wait" | "refuse"
  Mutant

ASSUME Design \in {"wait", "refuse"}

Kinds == {"frame", "direct", "shutdown"}
Phases ==
  {"new", "issued", "open", "closed", "sent",
   "committed", "rolledback", "commit-lost", "rollback-lost"}
  \* new:           not issued
  \* issued:        issued, and nothing sent
  \* open, closed:  a frame after its BEGIN, and after its body settled
  \* sent:          a direct statement completed or the resource closed
  \* committed, rolledback:
  \*                the frame's own COMMIT or ROLLBACK ended a transaction
  \* commit-lost, rollback-lost:
  \*                it found no transaction to end
Reports == {"none", "ok", "error", "refused", "unknown"}
  \* none:     the operation's promise has not settled
  \* ok:       it fulfilled
  \* error:    it rejected after the operation sent a statement
  \* refused:  it rejected with a typed error before the operation sent anything
  \* unknown:  it rejected with the typed unknown-outcome error

VARIABLES
  phase,     \* operation -> what the connection saw of it
  reported,  \* operation -> what its promise settled with
  kind,      \* operation -> kind
  parent,    \* operation -> the frame whose body issued it, Outside, or None before issue
  awaited,   \* operation -> its parent's body awaits it
  holder,    \* the frame the connection is held for, or None
  engine,    \* the frame whose BEGIN opened the engine's transaction, or None
  pending,   \* operation -> it has a write inside the engine's open transaction
  durable,   \* operation -> one of its writes was committed
  gone,      \* operation -> one of its writes was rolled back
  \* History, read only by the invariants:
  foreign,   \* a statement ran in a transaction its operation does not own,
             \* a frame's statement ran outside its transaction, or a
             \* direct statement ran after connection shutdown
  nested     \* a BEGIN reached an engine already in a transaction

vars ==
  <<phase, reported, kind, parent, awaited, holder, engine, pending, durable,
    gone, foreign, nested>>

TypeOK ==
  /\ phase \in [Ops -> Phases]
  /\ reported \in [Ops -> Reports]
  /\ kind \in [Ops -> Kinds]
  /\ parent \in [Ops -> Ops \cup {None, Outside}]
  /\ awaited \in [Ops -> BOOLEAN]
  /\ holder \in Ops \cup {None}
  /\ engine \in Ops \cup {None}
  /\ pending \in [Ops -> BOOLEAN]
  /\ durable \in [Ops -> BOOLEAN]
  /\ gone \in [Ops -> BOOLEAN]
  /\ {foreign, nested} \subseteq BOOLEAN

Init ==
  /\ phase = [o \in Ops |-> "new"]
  /\ reported = [o \in Ops |-> "none"]
  /\ kind = [o \in Ops |-> "frame"]
  /\ parent = [o \in Ops |-> None]
  /\ awaited = [o \in Ops |-> FALSE]
  /\ holder = None
  /\ engine = None
  /\ pending = [o \in Ops |-> FALSE]
  /\ durable = [o \in Ops |-> FALSE]
  /\ gone = [o \in Ops |-> FALSE]
  /\ foreign = FALSE
  /\ nested = FALSE

\* An issued operation that has neither sent nor been refused.
Waiting(o) == phase[o] = "issued" /\ reported[o] = "none"

\* A frame body is blocked while it awaits an operation it issued.
Blocked(o) ==
  \E c \in Ops : parent[c] = o /\ awaited[c] /\ reported[c] = "none"

-----------------------------------------------------------------------------
(* Taking the connection *)

\* The contract holds the connection from BEGIN through COMMIT or ROLLBACK.
\* per-statement-queue serializes statements only, so nothing is ever held.
\* direct-bypasses-queue lets a direct root consumer skip the holder.
\* Shutdown is linearized at physical close, never at wrapper disposal.
\* An earlier waiter still checks the resource when its turn arrives.
Shut == \E o \in Ops : kind[o] = "shutdown" /\ phase[o] = "sent"
Unavailable == Shut /\ Mutant # "dispatch-after-shutdown"
Passes(k) ==
  \/ holder = None
  \/ Mutant = "per-statement-queue"
  \/ k = "direct" /\ Mutant = "direct-bypasses-queue"
  \/ k = "shutdown" /\ Mutant = "shutdown-bypasses-queue"

\* What the first send of an admitted operation does to the connection.
Send(o, k) ==
  IF k = "frame"
    THEN /\ nested' = (nested \/ engine # None)
         /\ engine' = IF engine = None THEN o ELSE engine
         /\ holder' = IF Mutant = "per-statement-queue" THEN holder ELSE o
         /\ phase' = [phase EXCEPT ![o] = "open"]
         /\ UNCHANGED <<pending, durable, foreign>>
    ELSE IF k = "shutdown"
      THEN /\ phase' = [phase EXCEPT ![o] = "sent"]
           /\ UNCHANGED <<holder, engine, nested, pending, durable, foreign>>
    ELSE /\ foreign' = (foreign \/ engine # None \/ Shut)
         /\ pending' = [pending EXCEPT ![o] = engine # None]
         /\ durable' = [durable EXCEPT ![o] = engine = None]
         /\ phase' = [phase EXCEPT ![o] = "sent"]
         /\ UNCHANGED <<holder, engine, nested>>

\* An operation is issued and meets the connection in the same step: it
\* sends, waits for the holder, or is refused.
Issue(o, p, k, a) ==
  /\ phase[o] = "new"
  /\ \/ p = Outside /\ ~a
     \/ p \in Ops /\ phase[p] = "open" /\ ~Blocked(p)
  /\ kind' = [kind EXCEPT ![o] = k]
  /\ parent' = [parent EXCEPT ![o] = p]
  /\ awaited' = [awaited EXCEPT ![o] = a]
  /\ UNCHANGED gone
  /\ IF ~Unavailable /\ Passes(k)
       THEN Send(o, k) /\ UNCHANGED reported
       ELSE /\ LET reentrant == p = holder /\ Mutant # "reentry-waits"
               IN reported' = [reported EXCEPT ![o] =
                    IF Unavailable \/ Design = "refuse" \/ reentrant THEN "refused" ELSE "none"]
            /\ phase' = [phase EXCEPT ![o] = "issued"]
            /\ UNCHANGED <<holder, engine, pending, durable, foreign, nested>>

\* The holder completed: a waiting operation takes the connection.
Grant(o) ==
  /\ Waiting(o)
  /\ holder = None
  /\ IF Unavailable
       THEN /\ reported' = [reported EXCEPT ![o] = "refused"]
            /\ UNCHANGED <<phase, holder, engine, pending, durable, foreign, nested>>
       ELSE Send(o, kind[o]) /\ UNCHANGED reported
  /\ UNCHANGED <<kind, parent, awaited, gone>>

-----------------------------------------------------------------------------
(* Inside a frame *)

Statement(o) ==
  /\ phase[o] = "open"
  /\ ~Blocked(o)
  /\ foreign' = (foreign \/ engine # o)
  /\ pending' = [pending EXCEPT ![o] = pending[o] \/ engine # None]
  /\ durable' = [durable EXCEPT ![o] = durable[o] \/ engine = None]
  /\ UNCHANGED <<phase, reported, kind, parent, awaited, holder, engine, gone,
                 nested>>

\* The body settled and the frame's statements are closed; its COMMIT or
\* ROLLBACK is still to be sent. The connection stays held until then.
\* release-before-commit lets it go here.
Close(o) ==
  /\ phase[o] = "open"
  /\ ~Blocked(o)
  /\ phase' = [phase EXCEPT ![o] = "closed"]
  /\ holder' = IF holder = o /\ Mutant = "release-before-commit" THEN None ELSE holder
  /\ UNCHANGED <<reported, kind, parent, awaited, engine, pending, durable, gone,
                 foreign, nested>>

\* COMMIT or ROLLBACK ends the engine's transaction, whoever opened it, and
\* settles every write pending in it.
End(o, commit) ==
  /\ phase[o] = "closed"
  /\ IF engine = None
       THEN /\ phase' = [phase EXCEPT ![o] =
                 IF commit THEN "commit-lost" ELSE "rollback-lost"]
            /\ UNCHANGED <<pending, durable, gone, foreign>>
       ELSE /\ phase' = [phase EXCEPT ![o] =
                 IF commit THEN "committed" ELSE "rolledback"]
            /\ foreign' = (foreign \/ engine # o)
            /\ durable' = [x \in Ops |-> durable[x] \/ (commit /\ pending[x])]
            /\ gone' = [x \in Ops |-> gone[x] \/ (~commit /\ pending[x])]
            /\ pending' = [x \in Ops |-> FALSE]
  /\ engine' = None
  /\ holder' = IF holder = o THEN None ELSE holder
  /\ UNCHANGED <<reported, kind, parent, awaited, nested>>

-----------------------------------------------------------------------------
(* Settling *)

\* What an operation can report, from what it sent and how the engine
\* answered. An engine answers a COMMIT or ROLLBACK that found no transaction
\* with success or with an error, so the frame reports the outcome it asked
\* for or an unknown one.
Outcomes(o) ==
  CASE phase[o] \in {"sent", "committed"} -> {"ok"}
    [] phase[o] = "rolledback" -> {"error"}
    [] phase[o] = "commit-lost" -> {"ok", "unknown"}
    [] phase[o] = "rollback-lost" -> {"error", "unknown"}
    [] OTHER -> {}

\* The operation's promise settles.
Report(o, r) ==
  /\ reported[o] = "none"
  /\ r \in Outcomes(o)
  /\ reported' = [reported EXCEPT ![o] = r]
  /\ UNCHANGED <<phase, kind, parent, awaited, holder, engine, pending, durable,
                 gone, foreign, nested>>

Next ==
  \/ \E o \in Ops, p \in Ops \cup {Outside}, k \in Kinds, a \in BOOLEAN :
       Issue(o, p, k, a)
  \/ \E o \in Ops : Grant(o) \/ Statement(o) \/ Close(o)
  \/ \E o \in Ops, commit \in BOOLEAN : End(o, commit)
  \/ \E o \in Ops, r \in Reports : Report(o, r)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* The contract *)

\* Every statement runs in the transaction of the frame that sent it, and a
\* direct statement runs on a live connection in no transaction.
NoForeignStatement == ~foreign

ShutdownOutsideFrame == Shut => holder = None /\ engine = None

\* No frame begins on a connection whose transaction is already open.
NoNestedBegin == ~nested

\* No operation has to report that it cannot tell what happened.
KnownOutcome == \A o \in Ops : reported[o] # "unknown"

\* What a frame reported is what its own COMMIT or ROLLBACK did: none
\* reports success or failure after finding no transaction to end.
OwnOutcome ==
  \A o \in Ops :
    /\ reported[o] = "ok" => phase[o] \in {"sent", "committed"}
    /\ reported[o] = "error" => phase[o] = "rolledback"

\* What an operation reported is what happened to its writes: after success
\* each is decided and none was rolled back, after failure none was committed.
Atomic ==
  \A o \in Ops :
    /\ reported[o] = "ok" => ~gone[o] /\ ~pending[o]
    /\ reported[o] = "error" => ~durable[o]

\* No frame body awaits an operation that waits for that frame to complete.
NoSelfWait ==
  \A o \in Ops : (Waiting(o) /\ awaited[o]) => parent[o] # holder

=============================================================================
