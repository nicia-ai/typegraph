-------------------------- MODULE KernelGenerations --------------------------
EXTENDS TransactionSession, Naturals

\* A bounded N/N+1 generation with nested U/V units. Old operation and
\* evidence stamps remain available after rollback, release and generation end.
VARIABLES generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
          evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
          baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
          retried
kvars == <<vars, generation, live, u, v, epoch, recoveries, opGeneration, opEpoch,
           evidenceGeneration, evidenceUnit, evidenceEpoch, sent, charged,
           baseHits, staleEvidenceUsed, staleStatementSent, endedStatementSent,
           retried>>

KInit ==
  /\ Init
  /\ generation = 1 /\ live = TRUE
  /\ u = "absent" /\ v = "absent" /\ epoch = 0 /\ recoveries = 0
  /\ opGeneration = 1 /\ opEpoch = 0
  /\ evidenceGeneration = 1 /\ evidenceUnit = "none" /\ evidenceEpoch = 0
  /\ sent = 0 /\ charged = 0 /\ baseHits = 0
  /\ staleEvidenceUsed = FALSE /\ staleStatementSent = FALSE
  /\ endedStatementSent = FALSE /\ retried = FALSE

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
                    /\ (evidenceUnit = "U" \/ v = "open")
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

KNext ==
  /\ UNCHANGED vars
  /\ (OpenU \/ OpenV \/ ReleaseV
  \/ \E which \in {"U", "V"} : MintEvidence(which)
  \/ RollbackU \/ RetryInU \/ DispatchCurrent \/ DispatchStale
  \/ UseEvidence \/ EndGeneration \/ DispatchAfterEnd \/ NextGeneration)
KSpec == KInit /\ [][KNext]_kvars
NoStatementAfterGenerationEnd == ~endedStatementSent
NoStaleEvidence == ~staleEvidenceUsed
NoStaleStatement == ~staleStatementSent
AtMostOneRecovery == recoveries <= 1
BaseReachedOncePerDispatch == baseHits = sent
ChargeOncePerStatement == charged = sent
RetryReachable == ~retried
=============================================================================
