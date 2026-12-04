-------------------------- MODULE KernelGenerations --------------------------
EXTENDS TransactionSession, Naturals, Sequences

\* A bounded N/N+1 generation with nested U/V units. Old operation and
\* evidence stamps remain available after rollback, release and generation end.
VARIABLES generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
          evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
          baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
          retried, epochV, recoveriesV, evidenceEpochV, overrideStack,
          unoverlaid, callHolding, unitDoomed, heldCallEnded
kvars == <<vars, generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
           evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
           baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
           retried>>
evars == <<epochV, recoveriesV, evidenceEpochV, overrideStack,
           unoverlaid, callHolding, unitDoomed, heldCallEnded>>
allvars == <<kvars, evars>>

KInit ==
  /\ Init
  /\ generation = 1 /\ live = TRUE
  /\ u = "absent" /\ v = "absent" /\ epoch = 0 /\ recoveries = 0
  /\ opGeneration = 1 /\ opEpoch = 0
  /\ evidenceGeneration = 1 /\ evidenceUnit = "none" /\ evidenceEpoch = 0
  /\ sent = 0 /\ charged = 0 /\ baseHits = 0
  /\ staleEvidenceUsed = FALSE /\ staleStatementSent = FALSE
  /\ endedStatementSent = FALSE /\ retried = FALSE
  /\ epochV = 0 /\ recoveriesV = 0 /\ evidenceEpochV = 0
  /\ overrideStack = <<>> /\ unoverlaid = FALSE
  /\ callHolding = TRUE /\ unitDoomed = FALSE /\ heldCallEnded = FALSE

OpenU ==
  /\ live /\ u = "absent"
  /\ u' = "open" /\ opGeneration' = generation /\ opEpoch' = epoch
  /\ UNCHANGED <<generation, live, v, epoch, recoveries,
                  evidenceGeneration, evidenceUnit, evidenceEpoch,
                  sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried>>
OpenV ==
  /\ live /\ u = "open" /\ v = "absent"
  /\ v' = "open"
  /\ UNCHANGED <<generation, live, u, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried>>
ReleaseV ==
  /\ v = "open" /\ v' = "released"
  /\ UNCHANGED <<generation, live, u, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried>>
MintEvidence(which) ==
  /\ live /\ evidenceUnit = "none"
  /\ ((which = "U" /\ u = "open") \/ (which = "V" /\ v = "open"))
  /\ evidenceUnit' = which /\ evidenceGeneration' = generation
  /\ evidenceEpoch' = epoch
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, sent, charged, baseHits,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent,
                  retried>>
RollbackU ==
  /\ live /\ u = "open"
  /\ recoveries < 2
  /\ (recoveries = 0 \/ Mutant = "second-recovery")
  /\ epoch' = epoch + 1 /\ recoveries' = recoveries + 1
  /\ u' = IF Mutant = "rollback-closes-unit" THEN "rolledBack" ELSE "open"
  /\ v' = IF Mutant = "rollback-spares-released" /\ v = "released"
           THEN v ELSE IF v = "absent" THEN "absent" ELSE "rolledBack"
  /\ UNCHANGED <<generation, live, opGeneration, opEpoch,
                  evidenceGeneration, evidenceUnit, evidenceEpoch,
                  sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried>>
RetryInU ==
  /\ live /\ u = "open" /\ recoveries = 1 /\ sent < 3
  /\ opGeneration' = generation /\ opEpoch' = epoch
  /\ sent' = sent + 1 /\ charged' = charged + 1 /\ baseHits' = baseHits + 1
  /\ retried' = TRUE
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  evidenceGeneration, evidenceUnit, evidenceEpoch,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent>>
DispatchCurrent ==
  /\ live /\ u = "open" /\ opGeneration = generation /\ opEpoch = epoch
  /\ sent < 3
  /\ sent' = sent + 1
  /\ charged' = charged + IF Mutant = "override-skips-charge" THEN 0 ELSE 1
  /\ baseHits' = baseHits + IF Mutant = "override-double-next" THEN 2 ELSE 1
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, staleStatementSent,
                  endedStatementSent, retried>>
DispatchStale ==
  /\ live /\ u = "open" /\ opEpoch # epoch /\ sent < 3
  /\ IF Mutant = "stale-op-dispatch"
     THEN /\ sent' = sent + 1 /\ charged' = charged + 1
          /\ baseHits' = baseHits + 1 /\ staleStatementSent' = TRUE
     ELSE /\ UNCHANGED <<sent, charged, baseHits, staleStatementSent>>
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, endedStatementSent, retried>>
UseEvidence ==
  /\ evidenceUnit # "none"
  /\ LET current == live /\ evidenceGeneration = generation
                    /\ u = "open" /\ evidenceEpoch = epoch
                    /\ (evidenceUnit = "U" \/ (v = "open" /\ evidenceEpochV = epochV))
         accepted == current
                     \/ (Mutant = "evidence-generation-only"
                         /\ evidenceGeneration = generation)
                     \/ (Mutant = "evidence-ignores-epoch"
                         /\ live /\ evidenceGeneration = generation
                         /\ u = "open")
                     \/ (Mutant = "evidence-minting-unit-only"
                         /\ live /\ evidenceGeneration = generation
                         /\ ((evidenceUnit = "U" /\ u = "open")
                             \/ (evidenceUnit = "V" /\ v = "open")))
                     \/ (Mutant = "rollback-spares-released"
                         /\ evidenceUnit = "V" /\ v = "released")
     IN staleEvidenceUsed' = (staleEvidenceUsed \/ (accepted /\ ~current))
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits,
                  staleStatementSent, endedStatementSent, retried>>
EndGeneration ==
  /\ live /\ live' = FALSE
  /\ UNCHANGED <<generation, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent, retried>>
DispatchAfterEnd ==
  /\ ~live /\ sent < 3
  /\ IF Mutant = "skip-closed-check"
     THEN /\ sent' = sent + 1 /\ charged' = charged + 1
          /\ baseHits' = baseHits + 1 /\ endedStatementSent' = TRUE
     ELSE /\ UNCHANGED <<sent, charged, baseHits, endedStatementSent>>
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, staleStatementSent, retried>>
NextGeneration ==
  /\ ~live /\ generation = 1
  /\ generation' = 2 /\ live' = TRUE
  /\ u' = "absent" /\ v' = "absent" /\ epoch' = 0 /\ recoveries' = 0
  /\ UNCHANGED <<opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent, retried>>

\* Unit V has its own epoch. An evidence path in V records both U's and V's.
RollbackV ==
  /\ live /\ v = "open" /\ recoveriesV = 0
  /\ epochV' = epochV + 1 /\ recoveriesV' = 1
  /\ UNCHANGED <<kvars, evidenceEpochV, overrideStack, unoverlaid,
                  callHolding, unitDoomed, heldCallEnded>>
MintEvidenceV ==
  /\ live /\ v = "open" /\ evidenceUnit = "none"
  /\ evidenceUnit' = "V" /\ evidenceGeneration' = generation
  /\ evidenceEpoch' = epoch /\ evidenceEpochV' = epochV
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, sent, charged, baseHits,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent,
                  retried, epochV, recoveriesV, overrideStack, unoverlaid,
                  callHolding, unitDoomed, heldCallEnded>>
InstallSessionOverride ==
  /\ live /\ Len(overrideStack) = 0
  /\ overrideStack' = Append(overrideStack, "session")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded>>
InstallCaptureOverride ==
  /\ live /\ Len(overrideStack) < 2
  /\ overrideStack' = Append(overrideStack, "capture")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded>>
InstallOperationOverride ==
  /\ live /\ Len(overrideStack) < 2
  /\ overrideStack' = Append(overrideStack, "operation")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded>>
Unoverlay ==
  /\ live /\ ~unoverlaid /\ Len(overrideStack) > 0
  /\ unoverlaid' = TRUE
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  overrideStack, callHolding, unitDoomed, heldCallEnded>>
ReleaseU ==
  /\ u = "open" /\ v # "open"
  /\ u' = "released" /\ callHolding' = FALSE
  /\ UNCHANGED <<generation, live, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried,
                  epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, unitDoomed, heldCallEnded>>
EndCallHoldingUnit ==
  /\ callHolding /\ u = "open"
  /\ u' = "failed" /\ v' = IF v = "absent" THEN v ELSE "failed"
  /\ callHolding' = FALSE /\ unitDoomed' = TRUE
  /\ heldCallEnded' = TRUE
  /\ UNCHANGED <<generation, live, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried,
                  epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid>>
StartNextGeneration ==
  /\ NextGeneration
  /\ epochV' = 0 /\ recoveriesV' = 0
  /\ overrideStack' = <<>> /\ unoverlaid' = FALSE
  /\ callHolding' = TRUE /\ unitDoomed' = FALSE /\ heldCallEnded' = FALSE
  /\ UNCHANGED evidenceEpochV

KNext ==
  /\ UNCHANGED vars
  /\ (( (OpenU \/ OpenV \/ ReleaseV \/ MintEvidence("U")
           \/ RollbackU \/ RetryInU \/ DispatchCurrent \/ DispatchStale
           \/ UseEvidence \/ EndGeneration \/ DispatchAfterEnd)
         /\ UNCHANGED evars)
      \/ RollbackV \/ MintEvidenceV
      \/ InstallSessionOverride \/ InstallCaptureOverride
      \/ InstallOperationOverride \/ Unoverlay
      \/ ReleaseU \/ EndCallHoldingUnit \/ StartNextGeneration)
KSpec == KInit /\ [][KNext]_allvars

NoStatementAfterGenerationEnd == ~endedStatementSent
NoStaleEvidence == ~staleEvidenceUsed
NoStaleStatement == ~staleStatementSent
AtMostOneRecovery == recoveries <= 1 /\ recoveriesV <= 1
HoldingUnitEndDooms == ~heldCallEnded \/ unitDoomed
HoldingUnitEndReachable == ~heldCallEnded
BaseReachedOncePerDispatch == baseHits = sent
ChargeOncePerStatement == charged = sent
RetryReachable == ~retried
=============================================================================
