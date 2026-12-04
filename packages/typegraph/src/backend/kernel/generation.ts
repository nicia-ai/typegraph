/**
 * Generations (s8 §11.0, §14.2): opening one (Init / adoption), the root
 * autocommit session, and the end of a generation (TLA `Settle`, `Commit`,
 * `Reject`, `EngineEnded`, `LockOrderLost`). The scope is the backend object:
 * opening a generation copies no member (s8 §6 H4).
 */
import { CompilerInvariantError } from "../../errors";
import type { GraphCommandSession, TransactionBackend } from "../types";
import type {
  GenerationKind,
  GenerationOwner,
  GenerationStatements,
  GenerationView,
  KernelSession,
} from "./api";
import { endEngine } from "./failures";
import { removeSessionOverrides } from "./overrides";
import { ownedSession } from "./ownership";
import { GenerationRecord, type KernelState } from "./records";
import { REFUSAL, refuse } from "./refusals";

/** (Init / adoption) `statements` is `undefined` exactly for kind `"autocommit"`. */
export function openGeneration<B extends TransactionBackend>(
  kernel: KernelState,
  backend: B,
  session: GraphCommandSession,
  owner: GenerationOwner,
  kind: GenerationKind,
  statements: GenerationStatements | undefined,
): KernelSession<B> {
  if ((kind === "autocommit") !== (statements === undefined)) {
    throw new CompilerInvariantError(
      "A generation has its own statements exactly when it is a transaction.",
      { kind, statements: statements !== undefined },
    );
  }
  return new GenerationRecord(
    kernel,
    backend,
    session,
    owner,
    kind,
    statements,
  );
}

/** The autocommit session of a root backend: one per backend object, allocated on first use. */
export function rootSession<B extends TransactionBackend>(
  kernel: KernelState,
  backend: B,
): KernelSession<B> {
  const existing = kernel.rootSessions.get(backend);
  if (existing !== undefined) return existing as GenerationRecord<B>;
  const created = new GenerationRecord(
    kernel,
    backend,
    "root",
    "typegraph",
    "autocommit",
    undefined,
  );
  kernel.rootSessions.set(backend, created);
  return created;
}

/** Wakes the generation's drain waiters: a call ended or a base invocation settled. */
export function notifyDrain(generation: GenerationRecord): void {
  const waiters = generation.drainWaiters;
  if (waiters === undefined) return;
  generation.drainWaiters = undefined;
  for (const wake of waiters) wake();
}

/** Resolves once `drainBeforeSettle` no longer holds (TLA `Settled`). */
async function drained(
  kernel: KernelState,
  generation: GenerationRecord,
): Promise<void> {
  while (kernel.predicates.drainBeforeSettle(generation)) {
    await new Promise<void>((resolve) => {
      (generation.drainWaiters ??= []).push(resolve);
    });
  }
}

/** A generation that commits and rolls back: autocommit has neither. */
function transactionalGeneration(
  kernel: KernelState,
  session: KernelSession,
  entry: string,
): GenerationRecord {
  const generation = ownedSession(kernel, session);
  if (generation.kind === "autocommit") {
    throw new CompilerInvariantError(
      `The autocommit generation has no ${entry}.`,
      { entry },
    );
  }
  return generation;
}

/**
 * [Settle] Records how the callback settled, at once: the spec's `Settle`
 * has no drain guard. Later `startCall`s refuse `SETTLING`.
 */
export function settle(
  kernel: KernelState,
  session: KernelSession,
  how: "returned" | "threw",
): void {
  const generation = transactionalGeneration(kernel, session, "settle");
  if (generation.outcome !== "open" || generation.settle !== "running") {
    throw new CompilerInvariantError(
      "A generation's callback settles once, while the generation is open.",
      { settle: generation.settle, outcome: generation.outcome },
    );
  }
  generation.settle = how;
}

/** The generation ended: nothing it registered stays reachable from it (s8 §6 H4). */
function endGeneration(
  generation: GenerationRecord,
  outcome: "committed" | "rejected",
): void {
  generation.outcome = outcome;
  generation.units.clear();
  generation.retiredUnits.clear();
  generation.unitHolder = undefined;
  generation.innermost = generation.root;
  generation.surface = undefined;
  removeSessionOverrides(generation);
}

/** [Commit] After the drain; the outcome is COMMIT's reply (G4). */
export async function commit(
  kernel: KernelState,
  session: KernelSession,
): Promise<void> {
  const generation = transactionalGeneration(kernel, session, "commit");
  await drained(kernel, generation);
  if (generation.outcome !== "open") refuse(REFUSAL.GENERATION_ENDED);
  if (generation.settle !== "returned") {
    throw new CompilerInvariantError(
      "A generation commits only after its callback returned.",
      { settle: generation.settle },
    );
  }
  if (generation.gen !== "live") refuse(REFUSAL.ENGINE_ENDED);
  if (generation.doomed) refuse(REFUSAL.GENERATION_DOOMED);
  if (generation.owner === "typegraph" && generation.statements !== undefined) {
    try {
      await generation.statements.commit();
    } catch (error) {
      endGeneration(generation, "rejected");
      throw error;
    }
  }
  endGeneration(generation, "committed");
}

/** [Reject] After the drain: the callback threw, or the generation cannot commit. */
export async function reject(
  kernel: KernelState,
  session: KernelSession,
): Promise<void> {
  const generation = transactionalGeneration(kernel, session, "reject");
  await drained(kernel, generation);
  if (generation.outcome !== "open") refuse(REFUSAL.GENERATION_ENDED);
  const rejectable =
    generation.settle === "threw" ||
    (generation.settle === "returned" &&
      (generation.doomed || generation.gen !== "live"));
  if (!rejectable) {
    throw new CompilerInvariantError(
      "A generation rejects only after its callback threw, or once it cannot commit.",
      {
        settle: generation.settle,
        doomed: generation.doomed,
        gen: generation.gen,
      },
    );
  }
  if (generation.owner === "typegraph" && generation.statements !== undefined) {
    try {
      await generation.statements.rollback();
    } finally {
      endGeneration(generation, "rejected");
    }
    return;
  }
  endGeneration(generation, "rejected");
}

/** [EngineEnded / LockOrderLost] */
export function engineEnded(
  kernel: KernelState,
  session: KernelSession,
  how: "ended" | "aborted",
): void {
  endEngine(transactionalGeneration(kernel, session, "engineEnded"), how);
}

/** Read-only state for predicates and KT: a snapshot, never the live record. */
export function view(
  kernel: KernelState,
  session: KernelSession,
): GenerationView {
  const generation = ownedSession(kernel, session);
  const units = new Map(
    [...generation.units].map(([id, unit]) => [
      id,
      Object.freeze({
        parent: unit.parent,
        holder: unit.holder,
        state: unit.state,
        epoch: unit.epoch,
        pending: unit.pending,
      }),
    ]),
  );
  return Object.freeze({
    gen: generation.gen,
    doomed: generation.doomed,
    settle: generation.settle,
    calls: new Map(generation.calls),
    unitHolder: generation.unitHolder,
    units,
    retiredUnits: new Map(generation.retiredUnits),
    outcome: generation.outcome,
  });
}
