---------------------------- MODULE TransactionSession ----------------------------
(***************************************************************************)
(* The contract of one TypeGraph-owned transaction (store.transaction), as *)
(* seen from outside TypeGraph.                                            *)
(*                                                                         *)
(* Every action is something a test can observe without asking TypeGraph: *)
(* a public Store call starting or ending (with its error class), a SQL    *)
(* statement the driver sent (and whether it failed), the database ending  *)
(* the transaction on its own, the callback settling, and the transaction  *)
(* promise settling. Whether the transaction is doomed is hidden: the spec *)
(* infers it from what TypeGraph later refuses, so a trace of the real     *)
(* code is checked against the contract, not against TypeGraph's own      *)
(* bookkeeping.                                                            *)
(*                                                                         *)
(* A call's net effect (`net`) is ground truth taken by the test harness:  *)
(* whether the database differs after the call from before it, within the  *)
(* transaction. "unknown" when calls overlapped and the difference cannot  *)
(* be attributed.                                                          *)
(*                                                                         *)
(* Mutant names a deliberately weakened rule. "none" is the contract; each *)
(* other value must violate a named invariant (tests/formal).              *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets

CONSTANTS
  Calls,      \* call slots; the harness reuses a slot once its call ends
  NoCall,     \* model value: no call holds the savepoint unit
  Engine,     \* "sqlite" | "pg"
  Mutant

ASSUME Engine \in {"sqlite", "pg"}

Results == {"ok", "refusal", "failure", "refused"}
  \* ok:       the call resolved
  \* refusal:  a TypeGraph constraint/validation error (user or constraint category)
  \* failure:  anything else (driver error, system error, injected fault)
  \* refused:  a typed call-level refusal (TRANSACTION_DOOMED, TRANSACTION_CALL_REFUSED,
  \*           TRANSACTION_CLOSED, TRANSACTION_ROLLED_BACK)
Nets == {"yes", "no", "unknown"}

VARIABLES
  gen,         \* "live" | "aborted" (PostgreSQL statement error) | "ended" (engine ended it)
  doomed,      \* hidden: TypeGraph has made the transaction uncommittable
  cb,          \* "running" | "returned" | "threw"
  call,        \* call slot -> "idle" | "active" | "refusing"
  unit,        \* the call holding the savepoint unit, or NoCall
  unitState,   \* "none" | "open" | "aborted" | "rolledback"
  tx,          \* "open" | "committed" | "rejected"
  \* History, read only by the invariants:
  partial,     \* some call ended unsuccessfully after changing the database
  lateFail,    \* an admitted call failed after the callback returned
  misadmit,    \* a call was admitted that the contract refuses
  needless,    \* doom after a refusal TypeGraph proved changed nothing
  deadStmt,    \* a statement went to a generation that cannot take one
  overlap,     \* a savepoint unit opened beside an active sibling
  undrained,   \* the transaction settled while a call was still in flight
  lostRecovery \* a savepoint rollback failed

vars == <<gen, doomed, cb, call, unit, unitState, tx,
          partial, lateFail, misadmit, needless, deadStmt, overlap, undrained, lostRecovery>>
history == <<partial, lateFail, misadmit, needless, deadStmt, overlap, undrained, lostRecovery>>

TypeOK ==
  /\ gen \in {"live", "aborted", "ended"}
  /\ doomed \in BOOLEAN
  /\ cb \in {"running", "returned", "threw"}
  /\ call \in [Calls -> {"idle", "active", "refusing"}]
  /\ unit \in Calls \cup {NoCall}
  /\ unitState \in {"none", "open", "aborted", "rolledback"}
  /\ tx \in {"open", "committed", "rejected"}
  /\ {partial, lateFail, misadmit, needless, deadStmt, overlap, undrained, lostRecovery}
       \subseteq BOOLEAN

Init ==
  /\ gen = "live"
  /\ doomed = FALSE
  /\ cb = "running"
  /\ call = [c \in Calls |-> "idle"]
  /\ unit = NoCall
  /\ unitState = "none"
  /\ tx = "open"
  /\ partial = FALSE /\ lateFail = FALSE /\ misadmit = FALSE /\ needless = FALSE
  /\ deadStmt = FALSE /\ overlap = FALSE /\ undrained = FALSE /\ lostRecovery = FALSE

Open == tx = "open"
Drained == \A c \in Calls : call[c] = "idle"

-----------------------------------------------------------------------------
(* Admission *)

\* The contract: a call is refused, before any statement, when the transaction
\* is doomed, the engine can no longer run it, the callback has settled, or
\* another call holds the savepoint unit.
MustRefuse(c) ==
  \/ doomed
  \/ gen # "live"
  \/ cb # "running"
  \/ unit \notin {NoCall, c}

Refuses(c) ==
  \/ doomed /\ Mutant # "admit-when-doomed"
  \/ gen # "live" /\ Mutant # "ignore-engine-abort"
  \/ cb # "running" /\ Mutant # "admit-after-settle"
  \/ unit \notin {NoCall, c}

CallStart(c) ==
  /\ Open
  /\ call[c] = "idle"
  /\ call' = [call EXCEPT ![c] = IF Refuses(c) THEN "refusing" ELSE "active"]
  /\ misadmit' = (misadmit \/ (MustRefuse(c) /\ ~Refuses(c)))
  /\ UNCHANGED <<gen, doomed, cb, unit, unitState, tx,
                 partial, lateFail, needless, deadStmt, overlap, undrained, lostRecovery>>

-----------------------------------------------------------------------------
(* Statements, as the driver saw them *)

Sendable(c) ==
  /\ gen = "live"
  /\ ~doomed
  /\ ~(unit = c /\ unitState = "aborted")

\* A statement attributed to an active call. Under ignore-engine-abort the
\* code keeps sending after PostgreSQL aborted; the contract does not.
CanSend(c) ==
  /\ Open
  /\ call[c] = "active"
  /\ (Sendable(c) \/ (Mutant = "ignore-engine-abort" /\ gen = "aborted"))

SendStatement(c) ==
  /\ deadStmt' = (deadStmt \/ ~Sendable(c))
  /\ UNCHANGED <<doomed, cb, call, tx, partial, lateFail, misadmit, needless, overlap, undrained,
                 lostRecovery>>

Read(c) == CanSend(c) /\ SendStatement(c) /\ UNCHANGED <<gen, unit, unitState>>
Write(c) == CanSend(c) /\ SendStatement(c) /\ UNCHANGED <<gen, unit, unitState>>

\* A statement the engine rejected. SQLite keeps the transaction; PostgreSQL
\* aborts it, or only the open savepoint when the failing call holds one.
StatementError(c) ==
  /\ CanSend(c)
  /\ SendStatement(c)
  /\ IF Engine = "pg"
       THEN IF unit = c /\ unitState = "open"
              THEN /\ unitState' = "aborted"
                   /\ UNCHANGED <<gen, unit>>
              ELSE /\ gen' = "aborted"
                   /\ UNCHANGED <<unit, unitState>>
       ELSE UNCHANGED <<gen, unit, unitState>>

\* SQLite ended the transaction itself (RAISE(ROLLBACK), SQLITE_FULL, ...).
EngineEnded ==
  /\ Open
  /\ Engine = "sqlite"
  /\ gen = "live"
  /\ gen' = "ended"
  /\ UNCHANGED <<doomed, cb, call, unit, unitState, tx, history>>

-----------------------------------------------------------------------------
(* The savepoint unit: one call's exclusive rollback boundary *)

SavepointOpen(c) ==
  /\ CanSend(c)
  /\ unit = NoCall
  /\ LET beside == \E d \in Calls \ {c} : call[d] = "active"
     IN /\ (~beside \/ Mutant = "open-unit-beside-sibling")
        /\ overlap' = (overlap \/ beside)
  /\ unit' = c
  /\ unitState' = "open"
  /\ deadStmt' = (deadStmt \/ ~Sendable(c))
  /\ UNCHANGED <<gen, doomed, cb, call, tx, partial, lateFail, misadmit, needless, undrained,
                 lostRecovery>>

RollbackTo(c) ==
  /\ Open
  /\ call[c] = "active"
  /\ unit = c
  /\ unitState \in {"open", "aborted"}
  /\ unitState' = "rolledback"
  /\ UNCHANGED <<gen, doomed, cb, call, unit, tx, history>>

\* A failed recovery cannot restore the call's old state.
RollbackToFailed(c) ==
  /\ Open
  /\ call[c] = "active"
  /\ unit = c
  /\ unitState \in {"open", "aborted"}
  /\ unitState' = "rolledback"
  /\ doomed' = (doomed \/ Mutant # "ignore-recovery-failure")
  /\ lostRecovery' = TRUE
  /\ UNCHANGED <<gen, cb, call, unit, tx,
                 partial, lateFail, misadmit, needless, deadStmt, overlap, undrained>>

Release(c) ==
  /\ Open
  /\ call[c] = "active"
  /\ unit = c
  /\ unitState \in {"open", "rolledback"}
  /\ unit' = NoCall
  /\ unitState' = "none"
  /\ UNCHANGED <<gen, doomed, cb, call, tx, history>>

-----------------------------------------------------------------------------
(* A call ends *)

\* MustDoom: a call that did not succeed and whose effects survive, a call on
\* an aborted PostgreSQL transaction, or an admitted call failing after the
\* callback returned. MustNotDoom: a refusal TypeGraph made with no net
\* change, on a healthy transaction, while the callback runs: the caller may
\* catch it and continue. Anything else (a failure with no visible change)
\* may doom conservatively.
DoomChoices(c, r, n) ==
  LET late == cb # "running"
      admittedFailure == call[c] = "active" /\ r \in {"refusal", "failure"}
      mustDoom ==
        \/ r # "ok" /\ n = "yes" /\ Mutant # "ignore-partial-write"
        \/ r # "ok" /\ gen = "aborted" /\ Mutant # "ignore-engine-abort"
        \/ admittedFailure /\ late /\ Mutant # "ignore-late-failure"
      mustNotDoom ==
        /\ r \in {"refusal", "refused"}
        /\ n = "no"
        /\ gen = "live"
        /\ ~late
  IN IF mustDoom THEN {TRUE}
     ELSE IF mustNotDoom
       THEN IF Mutant = "doom-refusals" /\ r = "refusal" THEN {TRUE} ELSE {doomed}
     ELSE {doomed, TRUE}

CallEnd(c, r, n) ==
  /\ Open
  /\ call[c] \in {"active", "refusing"}
  /\ r \in Results
  /\ n \in Nets
  /\ unit # c
  \* A refused call issued no statement and changed nothing.
  /\ call[c] = "refusing" => (r = "refused" /\ n = "no")
  \* An admitted call is refused only once the transaction cannot continue.
  /\ (call[c] = "active" /\ r = "refused") => (doomed \/ gen # "live")
  /\ doomed' \in DoomChoices(c, r, n)
  /\ needless' = (needless \/ (~doomed /\ doomed'
                    /\ r \in {"refusal", "refused"} /\ n = "no"
                    /\ gen = "live" /\ cb = "running"))
  /\ partial' = (partial \/ (r # "ok" /\ n = "yes"))
  /\ lateFail' = (lateFail \/ (cb # "running" /\ call[c] = "active"
                                /\ r \in {"refusal", "failure"}))
  /\ call' = [call EXCEPT ![c] = "idle"]
  /\ UNCHANGED <<gen, cb, unit, unitState, tx, misadmit, deadStmt, overlap, undrained,
                 lostRecovery>>

-----------------------------------------------------------------------------
(* The callback and the transaction promise *)

Settle(how) ==
  /\ Open
  /\ cb = "running"
  /\ how \in {"returned", "threw"}
  /\ cb' = how
  /\ UNCHANGED <<gen, doomed, call, unit, unitState, tx, history>>

\* TypeGraph waits for admitted calls before it commits or rolls back.
Settled == Drained \/ Mutant = "skip-drain"

Commit ==
  /\ Open
  /\ cb = "returned"
  /\ Settled
  /\ ~doomed
  /\ gen = "live"
  /\ unit = NoCall
  /\ tx' = "committed"
  /\ undrained' = (undrained \/ ~Drained)
  /\ UNCHANGED <<gen, doomed, cb, call, unit, unitState,
                 partial, lateFail, misadmit, needless, deadStmt, overlap, lostRecovery>>

Reject ==
  /\ Open
  /\ cb # "running"
  /\ Settled
  /\ (cb = "threw" \/ doomed \/ gen # "live")
  /\ tx' = "rejected"
  /\ undrained' = (undrained \/ ~Drained)
  /\ UNCHANGED <<gen, doomed, cb, call, unit, unitState,
                 partial, lateFail, misadmit, needless, deadStmt, overlap, lostRecovery>>

-----------------------------------------------------------------------------

Next ==
  \/ \E c \in Calls :
       \/ CallStart(c) \/ Read(c) \/ Write(c) \/ StatementError(c)
       \/ SavepointOpen(c) \/ RollbackTo(c) \/ RollbackToFailed(c) \/ Release(c)
       \/ \E r \in Results, n \in Nets : CallEnd(c, r, n)
  \/ EngineEnded
  \/ \E how \in {"returned", "threw"} : Settle(how)
  \/ Commit
  \/ Reject

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* What the contract promises *)

NoPartialCommit == tx = "committed" => ~partial
NoCommitAfterLateFailure == tx = "committed" => ~lateFail
NoCommitOnLostGeneration == tx = "committed" => gen = "live"
NoCommitAfterFailedRecovery == tx = "committed" => ~lostRecovery
NoMisadmission == ~misadmit
NoNeedlessDoom == ~needless
NoStatementOnDeadGeneration == ~deadStmt
NoUnitBesideSibling == ~overlap
DrainBeforeSettle == ~undrained

=============================================================================
