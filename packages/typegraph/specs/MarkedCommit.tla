----------------------------- MODULE MarkedCommit -----------------------------
(* The PostgreSQL transaction TypeGraph opens, hands out as raw SQL, and
   commits. The caller can end that transaction through the handle, and can
   open another on the same connection. A COMMIT sent then would commit work
   TypeGraph never opened and report it as its own.

   The evidence is a transaction-local marker. The session keeps it for exactly
   as long as the transaction that planted it lives, so its presence identifies
   that transaction. The marker is planted by the BEGIN's own submission
   (Plant = "begin") or ahead of the first statement the caller sends through
   the handle (Plant = "release").

   Settle sends one text, "<guard>; commit". The server runs it in order on one
   session, with nothing in between, and abandons the rest at the first error.
   Hence one action checks and commits. ApartCheck and ApartCommit model the
   two-statement form: the caller can still act between them, which is the
   window sharing the submission closes.

   A statement of the caller that fails aborts the transaction it runs in,
   until the caller rolls back to a savepoint it took before. Whether the
   failure was a conflict decides the advice: a caller that sent no
   transaction control runs the transaction again when the report says that a
   conflict ended it. So the advice must come from the failure the transaction
   is still aborted by, never from one the caller recovered from.

   TypeGraph does not see that failure, only the replies (seen). A statement can
   run on the server and its reply never reach the client, which then knows
   nothing of the transaction's state: a rollback to a savepoint may have
   recovered it, and a COMMIT may have made it durable. Such a reply clears what
   was seen before it. The opener's own ROLLBACK, sent once the body rejected,
   clears nothing: what ended the transaction was decided before it.

   One submission can hold several statements and gets one reply, which is a
   failure when its last statement failed: whether an earlier one recovered the
   transaction does not show. So the last failure seen decides, not the first. A
   statement refused for its own text in a transaction that a conflict aborted
   looks the same, and costs that conflict its mention.

   When the reply to the COMMIT is lost, the driver sends a ROLLBACK (Cleanup),
   which can fail as well, and may pass that failure on in place of the lost
   reply. It says nothing of the COMMIT: the outcome stays unknown.

   The callback can run another transaction on another connection and reject with
   what that one reports: that a conflict rolled it back. The report is true of
   that transaction and says nothing of this one. The retry loop runs a callback
   again when it sees such a report, which it may do only while the handle is not
   out (RejectForeign).

   Clients whose COMMIT cannot carry a second statement are not modeled. *)
CONSTANTS Plant, Mutant
VARIABLES
  session,    \* the transaction open on the connection
  marked,     \* the session carries this attempt's marker
  abort,      \* the failure that the open transaction is aborted by; kept after
              \* the settlement, as what the transaction ended with
  seen,       \* the failure the replies say the transaction is aborted by
  unclear,    \* a reply was lost, or a failure seen that did not abort
  ended,      \* the caller sent a COMMIT or ROLLBACK of its own
  phase,
  released,   \* the raw-SQL handle was handed to the caller
  committed,  \* the transaction TypeGraph's COMMIT made durable
  outcome,
  advice,     \* the report says that a conflict ended the transaction
  lost,       \* the reply to TypeGraph's COMMIT was lost
  foreign     \* the body rejected with another transaction's report
vars == <<session, marked, abort, seen, unclear, ended, phase, released, committed,
          outcome, advice, lost, foreign>>
history == <<seen, unclear, ended, advice, lost, foreign>>

Sessions == {"idle", "original", "replacement"}
\* "rejected" is the callback's own error, which says nothing of the database.
\* "replayable" is a report passed on for the retry loop to act on.
Outcomes == {"none", "success", "rolled-back", "unknown", "rejected", "replayable"}
Failures == {"none", "conflict", "other"}

TypeOK == /\ session \in Sessions
          /\ marked \in BOOLEAN
          /\ abort \in Failures /\ seen \in Failures
          /\ unclear \in BOOLEAN /\ ended \in BOOLEAN /\ advice \in BOOLEAN
          /\ lost \in BOOLEAN /\ foreign \in BOOLEAN
          /\ phase \in {"new", "body", "checked", "cleanup", "settled"}
          /\ released \in BOOLEAN
          /\ committed \in {"none", "original", "replacement"}
          /\ outcome \in Outcomes

Init == /\ session = "idle" /\ marked = FALSE /\ abort = "none"
        /\ seen = "none" /\ unclear = FALSE /\ ended = FALSE /\ advice = FALSE
        /\ lost = FALSE /\ foreign = FALSE
        /\ phase = "new" /\ released = FALSE
        /\ committed = "none" /\ outcome = "none"

aborted == abort # "none"

\* What was seen, once a reply was lost.
Forgotten == IF Mutant = "keep-unread" THEN seen ELSE "none"

\* What is seen once a submission failed with f.
Seen(f) == IF Mutant = "first-failure-kept" /\ seen # "none" THEN seen ELSE f

Begin == /\ phase = "new"
         /\ session' = "original" /\ phase' = "body"
         /\ marked' = (Plant = "begin")
         /\ UNCHANGED <<abort, history, released, committed, outcome>>

\* Handing the handle out. A marker not planted by BEGIN is sent here, ahead
\* of everything the caller can send through the handle.
Release == /\ phase = "body" /\ ~released
           /\ released' = TRUE
           /\ marked' = (marked \/ Mutant # "late-plant")
           /\ UNCHANGED <<session, abort, history, phase, committed, outcome>>

\* The mutant plants on whatever the caller left open.
LatePlant == /\ Mutant = "late-plant"
             /\ released /\ phase = "body" /\ session # "idle" /\ ~marked
             /\ marked' = TRUE
             /\ UNCHANGED <<session, abort, history, phase, released, committed, outcome>>

CallerActs == released /\ phase \in {"body", "checked"}

\* The caller's own COMMIT or ROLLBACK. SET LOCAL ends with its transaction.
End == /\ CallerActs /\ session # "idle"
       /\ session' = "idle" /\ abort' = "none" /\ seen' = "none"
       /\ ended' = TRUE
       /\ marked' = (marked /\ Mutant = "session-marker")
       /\ UNCHANGED <<unclear, advice, lost, foreign, phase, released, committed, outcome>>

Replace == /\ CallerActs /\ session = "idle"
           /\ session' = "replacement"
           /\ UNCHANGED <<marked, abort, history, phase, released, committed, outcome>>

Fail == /\ phase = "body" /\ session # "idle" /\ ~aborted
        /\ abort' \in {"conflict", "other"}
        /\ seen' = Seen(abort')
        /\ UNCHANGED <<session, marked, unclear, ended, advice, lost, foreign, phase,
                       released, committed, outcome>>

\* A rollback to a savepoint taken after the marker was planted.
Recover == /\ phase = "body" /\ session # "idle" /\ aborted
           /\ abort' = "none"
           /\ seen' = IF Mutant = "stale-conflict" THEN seen ELSE "none"
           /\ UNCHANGED <<session, marked, unclear, ended, advice, lost, foreign, phase,
                          released, committed, outcome>>

\* One submission that recovers the transaction and then fails.
RecoverAndFail == /\ phase = "body" /\ session # "idle" /\ aborted
                  /\ abort' \in {"conflict", "other"}
                  /\ seen' = Seen(abort')
                  /\ UNCHANGED <<session, marked, unclear, ended, advice, lost, foreign,
                                 phase, released, committed, outcome>>

\* A statement that an aborted transaction refuses for its text, not for the
\* abort: a rollback to a savepoint that does not exist.
Misspell == /\ phase = "body" /\ session # "idle" /\ aborted
            /\ seen' = Seen("other") /\ unclear' = TRUE
            /\ UNCHANGED <<session, marked, abort, ended, advice, lost, foreign, phase,
                           released, committed, outcome>>

\* A statement whose reply is lost, for one a client-side timeout: it may have
\* been the rollback to a savepoint.
LoseAnswer == /\ phase = "body" /\ session # "idle"
              /\ abort' \in {abort, "none"}
              /\ seen' = Forgotten /\ unclear' = TRUE
              /\ UNCHANGED <<session, marked, ended, advice, lost, foreign, phase,
                             released, committed, outcome>>

\* The server's answer to COMMIT alone.
Commit(checked, replied) ==
  /\ phase' = IF replied THEN "settled" ELSE "cleanup"
  /\ lost' = ~replied
  /\ session' = "idle" /\ marked' = FALSE
  /\ committed' = IF session = "idle" \/ aborted THEN "none" ELSE session
  /\ outcome' = IF ~checked THEN "unknown"
                ELSE IF ~replied
                  THEN IF Mutant = "lost-reply-rolled-back" THEN "rolled-back"
                       ELSE "unknown"
                ELSE IF aborted THEN "rolled-back" ELSE "success"
  /\ seen' = IF replied THEN seen ELSE Forgotten
  /\ unclear' = (unclear \/ ~replied)
  /\ advice' = (outcome' # "success" /\ seen' = "conflict")
  /\ UNCHANGED <<abort, ended, foreign, released>>

\* An error before the COMMIT: the opener rolls back.
Refuse == /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE
          /\ outcome' = "unknown" /\ advice' = (seen = "conflict")
          /\ UNCHANGED <<abort, seen, unclear, ended, lost, foreign, released, committed>>

\* An aborted transaction refuses the guard itself. Before the handle is out
\* nothing can have ended the transaction, and the COMMIT goes alone.
GuardPasses == marked /\ ~aborted

Answer(replied) ==
  IF ~released \/ Mutant = "no-guard" THEN Commit(TRUE, replied)
  ELSE IF Mutant = "check-after-commit" THEN Commit(GuardPasses, replied)
  ELSE IF GuardPasses THEN Commit(TRUE, replied) ELSE Refuse

Settle == phase = "body" /\ Mutant # "apart" /\ Answer(TRUE)
\* The connection is lost after the server received the COMMIT.
LoseReply == phase = "body" /\ Mutant # "apart" /\ Answer(FALSE)

\* The driver's own ROLLBACK after the lost reply, which the server can refuse
\* with a failure of any kind.
Cleanup == /\ phase = "cleanup" /\ phase' = "settled"
           /\ \/ UNCHANGED <<seen, outcome, advice>>
              \/ \E f \in {"conflict", "other"}:
                   /\ seen' = IF Mutant = "cleanup-advises" THEN f ELSE seen
                   /\ outcome' = IF Mutant = "cleanup-failure-rolled-back"
                                 THEN "rolled-back" ELSE outcome
                   /\ advice' = (seen' = "conflict")
           /\ UNCHANGED <<session, marked, abort, unclear, ended, released,
                          committed, lost, foreign>>

ApartCheck == /\ Mutant = "apart" /\ phase = "body"
              /\ IF ~released \/ GuardPasses
                 THEN /\ phase' = "checked"
                      /\ UNCHANGED <<session, marked, abort, history, released, committed, outcome>>
                 ELSE Refuse
ApartCommit == phase = "checked" /\ Commit(TRUE, TRUE)

\* The body rejected with an error of its own: the opener rolls back whatever
\* is open, and passes that error on.
Reject == /\ phase = "body"
          /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE /\ outcome' = "rejected"
          /\ UNCHANGED <<abort, history, released, committed>>

\* The body rejected with the refusal of a statement in the aborted transaction,
\* so TypeGraph reports the abort. The mutant reads the evidence after the
\* rollback succeeded.
RejectRefused ==
  /\ phase = "body" /\ aborted
  /\ phase' = "settled" /\ session' = "idle" /\ marked' = FALSE
  /\ outcome' = IF released THEN "unknown" ELSE "rolled-back"
  /\ seen' = IF Mutant = "cleanup-clears" THEN "none" ELSE seen
  /\ advice' = (seen' = "conflict")
  /\ UNCHANGED <<abort, unclear, ended, lost, foreign, released, committed>>

\* The body rejected with the report of a conflict in another transaction.
RejectForeign ==
  /\ phase = "body"
  /\ phase' = "settled" /\ session' = "idle" /\ marked' = FALSE
  /\ foreign' = TRUE /\ advice' = TRUE
  /\ outcome' = IF released /\ Mutant # "foreign-report-passes" THEN "unknown"
                ELSE "replayable"
  /\ UNCHANGED <<abort, seen, unclear, ended, lost, released, committed>>

Done == phase = "settled" /\ UNCHANGED vars

Next == \/ Begin \/ Release \/ LatePlant \/ End \/ Replace \/ Fail
        \/ Recover \/ RecoverAndFail \/ Misspell \/ LoseAnswer \/ Settle
        \/ LoseReply \/ Cleanup \/ ApartCheck \/ ApartCommit
        \/ Reject \/ RejectRefused \/ RejectForeign \/ Done
Spec == Init /\ [][Next]_vars

\* TypeGraph's COMMIT never commits a transaction it did not open.
NoForeignCommit == committed # "replacement"
\* Success is reported only for a commit of the original transaction, and a
\* rollback only when TypeGraph's COMMIT made nothing durable.
KnownOutcome == /\ outcome = "success" => committed = "original"
                /\ outcome \in {"rolled-back", "rejected", "replayable"}
                     => committed = "none"
\* A caller that sent no transaction control and follows the advice repeats
\* nothing that is durable.
AdviceIsSafe == advice /\ ~ended => committed = "none"
\* Nothing that the retry loop would run again leaves a transaction whose handle
\* was out: the caller may have committed through it.
ReplayIsSafe == outcome = "replayable" => ~released
\* The advice names the failure that ended the transaction, or is about the
\* error the body rejected with.
AdviceNamesTheAbort == advice /\ ~foreign => abort = "conflict"
\* A lost reply to the COMMIT is never reported as an answer to it.
LostIsUnknown == lost => outcome = "unknown" /\ ~advice
\* A report of a transaction that a conflict ended says so, unless the replies
\* leave the cause in doubt.
AdviceIsComplete ==
  outcome \in {"rolled-back", "unknown"} /\ abort = "conflict" /\ ~unclear => advice
=============================================================================
