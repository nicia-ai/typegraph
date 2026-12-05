-------------------------- MODULE KernelGenerations --------------------------
EXTENDS TransactionSession, Naturals, Sequences

\* A bounded N/N+1 generation with nested U/V units. Old operation and
\* evidence stamps remain available after rollback, release and generation end.
VARIABLES generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
          evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
          baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
          retried, epochV, recoveriesV, evidenceEpochV, overrideStack,
          unoverlaid, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
          unitOpAfterEnd
kvars == <<vars, generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
           evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
           baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
           retried>>
evars == <<epochV, recoveriesV, evidenceEpochV, overrideStack,
           unoverlaid, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
           unitOpAfterEnd>>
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
  /\ opUnit = "U" /\ opEpochV = 0 /\ unitOpAfterEnd = FALSE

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
  /\ (live \/ Mutant = "release-v-after-end")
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
  /\ (opUnit = "U" \/ (opUnit = "V" /\ v = "open" /\ opEpochV = epochV))
  /\ sent < 3
  /\ sent' = sent + 1
  /\ charged' = charged + IF Mutant = "override-skips-charge" THEN 0 ELSE 1
  /\ baseHits' = baseHits + IF Mutant = "override-double-next" THEN 2 ELSE 1
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, staleStatementSent,
                  endedStatementSent, retried>>
DispatchStale ==
  /\ live /\ u = "open" /\ opUnit = "U" /\ opEpoch # epoch /\ sent < 3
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
                  callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
MintEvidenceV ==
  /\ live /\ v = "open" /\ evidenceUnit = "none"
  /\ evidenceUnit' = "V" /\ evidenceGeneration' = generation
  /\ evidenceEpoch' = epoch /\ evidenceEpochV' = epochV
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, sent, charged, baseHits,
                  staleEvidenceUsed, staleStatementSent, endedStatementSent,
                  retried, epochV, recoveriesV, overrideStack, unoverlaid,
                  callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
InstallSessionOverride ==
  /\ live /\ Len(overrideStack) = 0
  /\ overrideStack' = Append(overrideStack, "session")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
InstallCaptureOverride ==
  /\ live /\ Len(overrideStack) < 2
  /\ overrideStack' = Append(overrideStack, "capture")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
InstallOperationOverride ==
  /\ live /\ Len(overrideStack) < 3
  /\ overrideStack' = Append(overrideStack, "operation")
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
Unoverlay ==
  /\ live /\ ~unoverlaid /\ Len(overrideStack) > 0
  /\ unoverlaid' = TRUE
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  overrideStack, callHolding, unitDoomed, heldCallEnded, opUnit, opEpochV,
                  unitOpAfterEnd>>
ReleaseU ==
  /\ (live \/ Mutant = "release-after-end")
  /\ u = "open" /\ v # "open"
  /\ u' = "released" /\ callHolding' = FALSE
  /\ unitOpAfterEnd' = (unitOpAfterEnd \/ ~live)
  /\ UNCHANGED <<generation, live, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried,
                  epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, unitDoomed, heldCallEnded, opUnit, opEpochV>>
EndCallHoldingUnit ==
  /\ (live \/ Mutant = "end-call-after-end")
  /\ callHolding /\ u = "open"
  /\ u' = "failed" /\ v' = IF v = "absent" THEN v ELSE "failed"
  /\ callHolding' = FALSE /\ unitDoomed' = TRUE
  /\ heldCallEnded' = TRUE
  /\ unitOpAfterEnd' = (unitOpAfterEnd \/ ~live)
  /\ UNCHANGED <<generation, live, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, sent, charged, baseHits, staleEvidenceUsed,
                  staleStatementSent, endedStatementSent, retried,
                  epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, opUnit, opEpochV>>
StartNextGeneration ==
  /\ NextGeneration
  /\ epochV' = 0 /\ recoveriesV' = 0
  /\ overrideStack' = <<>> /\ unoverlaid' = FALSE
  /\ callHolding' = TRUE /\ unitDoomed' = FALSE /\ heldCallEnded' = FALSE
  /\ UNCHANGED <<evidenceEpochV, opUnit, opEpochV, unitOpAfterEnd>>

\* A child operation carries the entire U/V epoch path. Returning from V
\* restores the parent's operation; a rollback in V leaves the old child
\* operation available for a stale dispatch attempt.
OpenUOperation ==
  /\ OpenU /\ opUnit' = "U" /\ opEpochV' = epochV
  /\ UNCHANGED <<epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded,
                  unitOpAfterEnd>>
OpenVOperation ==
  /\ (live \/ Mutant = "open-v-after-end")
  /\ v = "open" /\ opUnit = "U" /\ opEpoch = epoch
  /\ opUnit' = "V" /\ opEpochV' = epochV
  /\ unitOpAfterEnd' = (unitOpAfterEnd \/ ~live)
  /\ UNCHANGED <<kvars, epochV, recoveriesV, evidenceEpochV,
                  overrideStack, unoverlaid, callHolding, unitDoomed,
                  heldCallEnded>>
ReleaseVOperation ==
  /\ ReleaseV /\ opUnit' = "U"
  /\ unitOpAfterEnd' = (unitOpAfterEnd \/ ~live)
  /\ UNCHANGED <<epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded,
                  opEpochV>>
RetryInUOperation ==
  /\ RetryInU /\ opUnit' = "U" /\ opEpochV' = epochV
  /\ UNCHANGED <<epochV, recoveriesV, evidenceEpochV, overrideStack,
                  unoverlaid, callHolding, unitDoomed, heldCallEnded,
                  unitOpAfterEnd>>
DispatchStaleV ==
  /\ live /\ v = "open" /\ opUnit = "V" /\ opEpochV # epochV
  /\ IF Mutant = "stale-op-dispatch"
     THEN /\ sent' = sent + 1 /\ charged' = charged + 1
          /\ baseHits' = baseHits + 1 /\ staleStatementSent' = TRUE
     ELSE /\ UNCHANGED <<sent, charged, baseHits, staleStatementSent>>
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, endedStatementSent, retried,
                  evars>>
DispatchOldGeneration ==
  /\ live /\ generation = 2 /\ opGeneration = 1 /\ sent < 3
  /\ IF Mutant = "stale-op-dispatch"
     THEN /\ sent' = sent + 1 /\ charged' = charged + 1
          /\ baseHits' = baseHits + 1 /\ staleStatementSent' = TRUE
     ELSE /\ UNCHANGED <<sent, charged, baseHits, staleStatementSent>>
  /\ UNCHANGED <<generation, live, u, v, epoch, recoveries,
                  opGeneration, opEpoch, evidenceGeneration, evidenceUnit,
                  evidenceEpoch, staleEvidenceUsed, endedStatementSent, retried,
                  evars>>

KOpenV == OpenV /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KMintEvidenceU == MintEvidence("U") /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KRollbackU == RollbackU /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KDispatchCurrent == DispatchCurrent /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KDispatchStale == DispatchStale /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KUseEvidence == UseEvidence /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KEndGeneration == EndGeneration /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KDispatchAfterEnd == DispatchAfterEnd /\ UNCHANGED vars /\ UNCHANGED evars /\ TRUE
KOpenUOperation == OpenUOperation /\ UNCHANGED vars /\ TRUE
KOpenVOperation == OpenVOperation /\ UNCHANGED vars /\ TRUE
KReleaseVOperation == ReleaseVOperation /\ UNCHANGED vars /\ TRUE
KRetryInUOperation == RetryInUOperation /\ UNCHANGED vars /\ TRUE
KDispatchStaleV == DispatchStaleV /\ UNCHANGED vars /\ TRUE
KDispatchOldGeneration == DispatchOldGeneration /\ UNCHANGED vars /\ TRUE
KRollbackV == RollbackV /\ UNCHANGED vars /\ TRUE
KMintEvidenceV == MintEvidenceV /\ UNCHANGED vars /\ TRUE
KInstallSessionOverride == InstallSessionOverride /\ UNCHANGED vars /\ TRUE
KInstallCaptureOverride == InstallCaptureOverride /\ UNCHANGED vars /\ TRUE
KInstallOperationOverride == InstallOperationOverride /\ UNCHANGED vars /\ TRUE
KUnoverlay == Unoverlay /\ UNCHANGED vars /\ TRUE
KReleaseU == ReleaseU /\ UNCHANGED vars /\ TRUE
KEndCallHoldingUnit == EndCallHoldingUnit /\ UNCHANGED vars /\ TRUE
KStartNextGeneration == StartNextGeneration /\ UNCHANGED vars /\ TRUE

KNext ==
  \/ KOpenV
  \/ KMintEvidenceU
  \/ KRollbackU
  \/ KDispatchCurrent
  \/ KDispatchStale
  \/ KUseEvidence
  \/ KEndGeneration
  \/ KDispatchAfterEnd
  \/ KOpenUOperation
  \/ KOpenVOperation
  \/ KReleaseVOperation
  \/ KRetryInUOperation
  \/ KDispatchStaleV
  \/ KDispatchOldGeneration
  \/ KRollbackV
  \/ KMintEvidenceV
  \/ KInstallSessionOverride
  \/ KInstallCaptureOverride
  \/ KInstallOperationOverride
  \/ KUnoverlay
  \/ KReleaseU
  \/ KEndCallHoldingUnit
  \/ KStartNextGeneration
KSpec == KInit /\ [][KNext]_allvars

NoStatementAfterGenerationEnd == ~endedStatementSent
NoUnitOpAfterGenerationEnd == ~unitOpAfterEnd
NoStaleEvidence == ~staleEvidenceUsed
NoStaleStatement == ~staleStatementSent
AtMostOneRecovery == recoveries <= 1 /\ recoveriesV <= 1
HoldingUnitEndDooms == ~heldCallEnded \/ unitDoomed
HoldingUnitEndReachable == ~heldCallEnded
BaseReachedOncePerDispatch == baseHits = sent
ChargeOncePerStatement == charged = sent
RetryReachable == ~retried
=============================================================================
