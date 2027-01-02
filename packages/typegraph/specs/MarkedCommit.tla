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
   is still aborted by, never from one the caller recovered from: the COMMIT
   after a recovery can succeed and lose its reply.

   Clients whose COMMIT cannot carry a second statement are not modeled. *)
CONSTANTS Plant, Mutant
VARIABLES
  session,    \* the transaction open on the connection
  marked,     \* the session carries this attempt's marker
  abort,      \* the failure that the open transaction is aborted by; kept after
              \* the settlement, as what the transaction ended with
  recovered,  \* the caller recovered from a conflict
  ended,      \* the caller sent a COMMIT or ROLLBACK of its own
  phase,
  released,   \* the raw-SQL handle was handed to the caller
  committed,  \* the transaction TypeGraph's COMMIT made durable
  outcome,
  advice      \* the report says that a conflict ended the transaction
vars == <<session, marked, abort, recovered, ended, phase, released, committed,
          outcome, advice>>
history == <<recovered, ended, advice>>

Sessions == {"idle", "original", "replacement"}
Outcomes == {"none", "success", "rolled-back", "unknown"}

TypeOK == /\ session \in Sessions
          /\ marked \in BOOLEAN
          /\ abort \in {"none", "conflict", "other"}
          /\ recovered \in BOOLEAN /\ ended \in BOOLEAN /\ advice \in BOOLEAN
          /\ phase \in {"new", "body", "checked", "settled"}
          /\ released \in BOOLEAN
          /\ committed \in {"none", "original", "replacement"}
          /\ outcome \in Outcomes

Init == /\ session = "idle" /\ marked = FALSE /\ abort = "none"
        /\ recovered = FALSE /\ ended = FALSE /\ advice = FALSE
        /\ phase = "new" /\ released = FALSE
        /\ committed = "none" /\ outcome = "none"

aborted == abort # "none"

\* What a report that is not a success says about a conflict.
Conflicted == \/ abort = "conflict"
              \/ Mutant = "stale-conflict" /\ recovered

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
       /\ session' = "idle" /\ abort' = "none" /\ ended' = TRUE
       /\ marked' = (marked /\ Mutant = "session-marker")
       /\ UNCHANGED <<recovered, advice, phase, released, committed, outcome>>

Replace == /\ CallerActs /\ session = "idle"
           /\ session' = "replacement"
           /\ UNCHANGED <<marked, abort, history, phase, released, committed, outcome>>

Fail == /\ phase = "body" /\ session # "idle" /\ ~aborted
        /\ abort' \in {"conflict", "other"}
        /\ UNCHANGED <<session, marked, history, phase, released, committed, outcome>>

\* A rollback to a savepoint taken after the marker was planted.
Recover == /\ phase = "body" /\ session # "idle" /\ aborted
           /\ abort' = "none"
           /\ recovered' = (recovered \/ abort = "conflict")
           /\ UNCHANGED <<session, marked, ended, advice, phase, released,
                          committed, outcome>>

\* The server's answer to COMMIT alone.
Commit(checked, replied) ==
  /\ phase' = "settled" /\ session' = "idle" /\ marked' = FALSE
  /\ committed' = IF session = "idle" \/ aborted THEN "none" ELSE session
  /\ outcome' = IF ~checked \/ ~replied THEN "unknown"
                ELSE IF aborted THEN "rolled-back" ELSE "success"
  /\ advice' = (outcome' # "success" /\ Conflicted)
  /\ UNCHANGED <<abort, recovered, ended, released>>

\* An error before the COMMIT: the opener rolls back.
Refuse == /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE
          /\ outcome' = "unknown" /\ advice' = Conflicted
          /\ UNCHANGED <<abort, recovered, ended, released, committed>>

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

ApartCheck == /\ Mutant = "apart" /\ phase = "body"
              /\ IF ~released \/ GuardPasses
                 THEN /\ phase' = "checked"
                      /\ UNCHANGED <<session, marked, abort, history, released, committed, outcome>>
                 ELSE Refuse
ApartCommit == phase = "checked" /\ Commit(TRUE, TRUE)

\* The body rejected: the opener rolls back whatever is open. The body's own
\* error decides the advice then, and nothing was committed after it.
Reject == /\ phase = "body"
          /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE /\ outcome' = "rolled-back"
          /\ UNCHANGED <<abort, history, released, committed>>

Done == phase = "settled" /\ UNCHANGED vars

Next == \/ Begin \/ Release \/ LatePlant \/ End \/ Replace \/ Fail
        \/ Recover \/ Settle \/ LoseReply \/ ApartCheck \/ ApartCommit \/ Reject \/ Done
Spec == Init /\ [][Next]_vars

\* TypeGraph's COMMIT never commits a transaction it did not open.
NoForeignCommit == committed # "replacement"
\* Success is reported only for a commit of the original transaction, and a
\* rollback only when TypeGraph's COMMIT made nothing durable.
KnownOutcome == /\ outcome = "success" => committed = "original"
                /\ outcome = "rolled-back" => committed = "none"
\* A caller that sent no transaction control and follows the advice repeats
\* nothing that is durable.
AdviceIsSafe == advice /\ ~ended => committed = "none"
\* The advice names the failure that ended the transaction.
AdviceNamesTheAbort == advice => abort = "conflict"
=============================================================================
