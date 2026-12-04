---------------------------- MODULE KernelCoverage ----------------------------
(* TransactionSession with the kernel's one free choice made deterministic: *)
(* the doom decision inside DoomChoices. Every other action is the spec's,  *)
(* under its own name, so one trace is checked against either module. Each *)
(* step here is a TransactionSession step (CallEnd is the spec's CallEnd    *)
(* conjoined with one more constraint), so conformance here implies         *)
(* conformance to the contract. KT-1 pins its counts (KT spec).             *)
(*                                                                          *)
(* The trailing "/\ c = c" and "/\ TRUE" are not noise: everystate names a *)
(* step after the innermost operator, so a bare "TS!X(c)" alias would name *)
(* the action "TS!X"; the conjunct keeps the name "X".                      *)
EXTENDS Naturals, FiniteSets
CONSTANTS Calls, NoCall, Engine, Mutant
VARIABLES gen, doomed, cb, call, unit, unitState, tx,
          partial, lateFail, misadmit, needless, deadStmt, overlap, undrained, lostRecovery, stray
TS == INSTANCE TransactionSession
vars == TS!vars
Results == TS!Results
Nets == TS!Nets

\* DEFAULT_KERNEL_PREDICATES.doomOnCallEnd, where the contract leaves a choice:
\* an ok call never dooms; a non-ok call whose net effect is unknown dooms;
\* otherwise doomed is unchanged.
KernelDoom(c, r, n) ==
  LET choices == TS!DoomChoices(c, r, n)
  IN IF Cardinality(choices) = 1 THEN CHOOSE b \in choices : TRUE
     ELSE doomed \/ (r # "ok" /\ n = "unknown")

CallStart(c) == TS!CallStart(c) /\ c = c
Read(c) == TS!Read(c) /\ c = c
Write(c) == TS!Write(c) /\ c = c
StatementError(c) == TS!StatementError(c) /\ c = c
SavepointOpen(c) == TS!SavepointOpen(c) /\ c = c
RollbackTo(c) == TS!RollbackTo(c) /\ c = c
RollbackToFailed(c) == TS!RollbackToFailed(c) /\ c = c
Release(c) == TS!Release(c) /\ c = c
StepFailedAfterEffect(c) == TS!StepFailedAfterEffect(c) /\ c = c
CallEnd(c, r, n) == TS!CallEnd(c, r, n) /\ doomed' = KernelDoom(c, r, n)
EngineEnded == TS!EngineEnded /\ TRUE
LockOrderLost == TS!LockOrderLost /\ TRUE
Settle(how) == TS!Settle(how) /\ how = how
Commit == TS!Commit /\ TRUE
Reject == TS!Reject /\ TRUE

Next ==
  \/ \E c \in Calls :
       \/ CallStart(c) \/ Read(c) \/ Write(c) \/ StatementError(c)
       \/ SavepointOpen(c) \/ RollbackTo(c) \/ RollbackToFailed(c) \/ Release(c)
       \/ StepFailedAfterEffect(c)
       \/ \E r \in Results, n \in Nets : CallEnd(c, r, n)
  \/ EngineEnded
  \/ LockOrderLost
  \/ \E how \in {"returned", "threw"} : Settle(how)
  \/ Commit
  \/ Reject

Init == TS!Init
Spec == Init /\ [][Next]_vars

TypeOK == TS!TypeOK
NoPartialCommit == TS!NoPartialCommit
NoCommitAfterLateFailure == TS!NoCommitAfterLateFailure
NoCommitOnLostGeneration == TS!NoCommitOnLostGeneration
NoCommitAfterFailedRecovery == TS!NoCommitAfterFailedRecovery
NoStrayCommit == TS!NoStrayCommit
NoMisadmission == TS!NoMisadmission
NoNeedlessDoom == TS!NoNeedlessDoom
NoStatementOnDeadGeneration == TS!NoStatementOnDeadGeneration
NoUnitBesideSibling == TS!NoUnitBesideSibling
DrainBeforeSettle == TS!DrainBeforeSettle

StateView == <<gen, doomed, cb, call, unit, unitState, tx>>
=============================================================================
