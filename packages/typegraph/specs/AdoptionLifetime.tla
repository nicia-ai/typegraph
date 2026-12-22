--------------------------- MODULE AdoptionLifetime ---------------------------
(* One adoption boundary with a synchronous lifetime probe. Use observes
   a direct handoff, callback entry, or dispatch through a retained binding.
   For the last case the decision is synchronous with the driver send,
   and a pinned transaction client (PGlite) witnesses its own closure.
   Report is the synchronous decision to return the context, receipt or dispatch
   after all required work. The caller must keep the transaction open
   until it receives the result. Neither observation commits.
   The callback succeeds and no other errors occur. The caller can end
   the binding before Use or Report. Replace requires a witnessed end or
   a managed BEGIN. An unobserved raw restart cannot be distinguished.
   Statement admission and savepoints are modeled by TransactionSession. *)
CONSTANT Mutant
VARIABLES interval, phase, usedIdle, success
vars == <<interval, phase, usedIdle, success>>

Init == /\ interval = "idle" /\ phase = "new"
        /\ usedIdle = FALSE /\ success = FALSE

Begin == /\ phase = "new" /\ interval = "idle"
         /\ interval' = "original"
         /\ UNCHANGED <<phase, usedIdle, success>>

End == /\ phase # "settled" /\ interval = "original"
       /\ interval' = "ended"
       /\ UNCHANGED <<phase, usedIdle, success>>

Replace == /\ phase # "settled" /\ interval = "ended"
           /\ interval' = "replacement"
           /\ UNCHANGED <<phase, usedIdle, success>>

Live == interval = "original"
CanUse == Live \/ Mutant = "skip-entry"
CanReturn == Live \/ Mutant = "skip-return"
             \/ (interval = "replacement" /\ Mutant = "accept-replacement")

Use == /\ phase = "new" /\ CanUse
       /\ phase' = "issued" /\ usedIdle' = ~Live
       /\ UNCHANGED <<interval, success>>

Report(ok) ==
    /\ phase # "settled"
    /\ IF phase = "new" THEN ~CanUse /\ ~ok ELSE ok = CanReturn
    /\ phase' = "settled" /\ success' = ok
    /\ UNCHANGED <<interval, usedIdle>>

Next == Begin \/ End \/ Replace \/ Use \/ (\E ok \in BOOLEAN : Report(ok))
        \/ (phase = "settled" /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars

NoIdleUse == ~usedIdle
NoFalseSuccess == success => Live
=============================================================================
