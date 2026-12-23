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

   A statement of the caller that fails aborts the transaction it runs in.
   Savepoints, and the clients whose COMMIT cannot carry a second statement,
   are not modeled here. *)
CONSTANTS Plant, Mutant
VARIABLES
  session,    \* the transaction open on the connection
  marked,     \* the session carries this attempt's marker
  aborted,    \* the open transaction is aborted
  phase,
  released,   \* the raw-SQL handle was handed to the caller
  committed,  \* the transaction TypeGraph's COMMIT made durable
  outcome
vars == <<session, marked, aborted, phase, released, committed, outcome>>

Sessions == {"idle", "original", "replacement"}
Outcomes == {"none", "success", "rolled-back", "unknown"}

TypeOK == /\ session \in Sessions
          /\ marked \in BOOLEAN /\ aborted \in BOOLEAN
          /\ phase \in {"new", "body", "checked", "settled"}
          /\ released \in BOOLEAN
          /\ committed \in {"none", "original", "replacement"}
          /\ outcome \in Outcomes

Init == /\ session = "idle" /\ marked = FALSE /\ aborted = FALSE
        /\ phase = "new" /\ released = FALSE
        /\ committed = "none" /\ outcome = "none"

Begin == /\ phase = "new"
         /\ session' = "original" /\ phase' = "body"
         /\ marked' = (Plant = "begin")
         /\ UNCHANGED <<aborted, released, committed, outcome>>

\* Handing the handle out. A marker not planted by BEGIN is sent here, ahead
\* of everything the caller can send through the handle.
Release == /\ phase = "body" /\ ~released
           /\ released' = TRUE
           /\ marked' = (marked \/ Mutant # "late-plant")
           /\ UNCHANGED <<session, aborted, phase, committed, outcome>>

\* The mutant plants on whatever the caller left open.
LatePlant == /\ Mutant = "late-plant"
             /\ released /\ phase = "body" /\ session # "idle" /\ ~marked
             /\ marked' = TRUE
             /\ UNCHANGED <<session, aborted, phase, released, committed, outcome>>

CallerActs == released /\ phase \in {"body", "checked"}

\* The caller's own COMMIT or ROLLBACK. SET LOCAL ends with its transaction.
End == /\ CallerActs /\ session # "idle"
       /\ session' = "idle" /\ aborted' = FALSE
       /\ marked' = (marked /\ Mutant = "session-marker")
       /\ UNCHANGED <<phase, released, committed, outcome>>

Replace == /\ CallerActs /\ session = "idle"
           /\ session' = "replacement"
           /\ UNCHANGED <<marked, aborted, phase, released, committed, outcome>>

Fail == /\ phase = "body" /\ session # "idle" /\ ~aborted
        /\ aborted' = TRUE
        /\ UNCHANGED <<session, marked, phase, released, committed, outcome>>

\* The server's answer to COMMIT alone.
Commit(checked) ==
  /\ phase' = "settled" /\ session' = "idle"
  /\ marked' = FALSE /\ aborted' = FALSE
  /\ committed' = IF session = "idle" \/ aborted THEN "none" ELSE session
  /\ outcome' = IF ~checked THEN "unknown"
                ELSE IF aborted THEN "rolled-back" ELSE "success"
  /\ UNCHANGED released

\* An error before the COMMIT: the opener rolls back.
Refuse == /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE /\ aborted' = FALSE
          /\ outcome' = "unknown"
          /\ UNCHANGED <<released, committed>>

\* An aborted transaction refuses the guard itself. Before the handle is out
\* nothing can have ended the transaction, and the COMMIT goes alone.
GuardPasses == marked /\ ~aborted

Settle ==
  /\ phase = "body" /\ Mutant # "apart"
  /\ IF ~released \/ Mutant = "no-guard" THEN Commit(TRUE)
     ELSE IF Mutant = "check-after-commit" THEN Commit(GuardPasses)
     ELSE IF GuardPasses THEN Commit(TRUE) ELSE Refuse

ApartCheck == /\ Mutant = "apart" /\ phase = "body"
              /\ IF ~released \/ GuardPasses
                 THEN /\ phase' = "checked"
                      /\ UNCHANGED <<session, marked, aborted, released, committed, outcome>>
                 ELSE Refuse
ApartCommit == phase = "checked" /\ Commit(TRUE)

\* The body rejected: the opener rolls back whatever is open.
Reject == /\ phase = "body"
          /\ phase' = "settled" /\ session' = "idle"
          /\ marked' = FALSE /\ aborted' = FALSE /\ outcome' = "rolled-back"
          /\ UNCHANGED <<released, committed>>

Done == phase = "settled" /\ UNCHANGED vars

Next == \/ Begin \/ Release \/ LatePlant \/ End \/ Replace \/ Fail
        \/ Settle \/ ApartCheck \/ ApartCommit \/ Reject \/ Done
Spec == Init /\ [][Next]_vars

\* TypeGraph's COMMIT never commits a transaction it did not open.
NoForeignCommit == committed # "replacement"
\* Success is reported only for a commit of the original transaction, and a
\* rollback only when TypeGraph's COMMIT made nothing durable.
KnownOutcome == /\ outcome = "success" => committed = "original"
                /\ outcome = "rolled-back" => committed = "none"
=============================================================================
