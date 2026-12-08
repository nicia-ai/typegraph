/**
 * The transition log's write plumbing: one note per structural cause, buffered
 * through recorded-capture checkpoint/restore exactly like every other touch,
 * sealed with the session, and absent entirely with `history: false`.
 *
 * `readIdentityTransitions` reads by module path directly — it is the
 * internal reader `identityTransitionsOf` (`replay.ts`) and the public
 * `store.identity.transitionsOf` both walk through, not a second copy of
 * the query.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  ConfigurationError,
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphDef,
} from "../src";
import {
  batchPointReadVerdict,
  statementExecutionVerdict,
} from "../src/backend/capabilities/resolve";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { withOverrides } from "../src/backend/statements";
import {
  type RecordedInstant,
  recordedInstantRevision,
} from "../src/core/temporal";
import { defineGraphExtension } from "../src/graph-extension";
import { identityReferenceKey } from "../src/identity/reference";
import { applyIdentityChangesForContext } from "../src/identity/service-interchange-write";
import { type IdentityCallContext } from "../src/identity/service-types";
import { type PlainNodeRef } from "../src/identity/sql-target";
import {
  advanceIdentityTransitionCut,
  diffClosureTransitions,
  identityTransitionIdSequence,
  type IdentityTransitionRow,
  pruneIdentityTransitions,
  pruneIdentityTransitionsForContext,
  readIdentityTransitionRetention,
  readIdentityTransitions,
  transitionAssertionIds,
} from "../src/identity/transition-log";
import { createSqlSchema } from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledStatementSql } from "../src/query/sql-intent";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import {
  createRecordedTransactionScope,
  hasPendingIdentityTransitionNotes,
  runRecordedTransactionSavepoint,
  withRecordedIdentityMutationTarget,
} from "../src/store/recorded-capture";
import { storeRuntime } from "../src/store/runtime-port";
import { withBackendRead, withBackendWrite } from "../src/store/statements";
import { compareCodePoints } from "../src/utils/compare";
import { generateId } from "../src/utils/id";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "identity_transition_log",
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

const PERSON_CLASS_REFS = [
  { kind: "Person", id: "a" },
  { kind: "Person", id: "b" },
  { kind: "Person", id: "c" },
];

function requireRecordedNow(
  recordedNow: RecordedInstant | undefined,
): RecordedInstant {
  if (recordedNow === undefined) {
    throw new Error("expected a recorded instant");
  }
  return recordedNow;
}

function readTransitions<G extends GraphDef>(
  ctx: IdentityCallContext<G>,
  classReferences: readonly Readonly<{
    kind: string;
    id: string;
  }>[] = PERSON_CLASS_REFS,
) {
  return readIdentityTransitions(ctx.backend, ctx.schema, ctx.graphId, {
    classRefs: classReferences,
    limit: 200,
  });
}

/** Each `cause` row as `class <- prior` (`<- -` for "no prior class"), sorted, so a test pins the EXACT record set. */
function transitionHops(
  rows: readonly IdentityTransitionRow[],
  cause: IdentityTransitionRow["cause"],
): readonly string[] {
  return rows
    .filter((row) => row.cause === cause)
    .map((row) => {
      const prior =
        row.prior_class_kind === undefined ?
          "-"
        : `${row.prior_class_kind}:${row.prior_class_id}`;
      return `${row.class_kind}:${row.class_id} <- ${prior}`;
    })
    .toSorted();
}

describe("identity transition log", () => {
  it("mints ids that sort in recording order within one flush", () => {
    const transitionIdAt = identityTransitionIdSequence();
    // Past one base-36 digit and past two, where an unpadded position would
    // sort "10" before "2".
    const positions = [0, 1, 2, 9, 10, 35, 36, 37, 1295, 1296, 50_000];
    const ids = positions.map((position) => transitionIdAt(position));

    expect(new Set(ids).size).toBe(positions.length);
    expect(
      ids.toSorted((left, right) => compareCodePoints(left, right)),
    ).toEqual(ids);
    expect(new Set(ids.map((id) => id.length)).size).toBe(1);
    expect(() => transitionIdAt(-1)).toThrow(/outside the range/);
    expect(() => transitionIdAt(1.5)).toThrow(/outside the range/);
  });

  it("gives separate flushes separate id prefixes", () => {
    const first = identityTransitionIdSequence();
    const second = identityTransitionIdSequence();
    expect(first(0)).not.toBe(second(0));
  });

  it("notes an assert transition when assertSame fuses two singletons", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx);
    const assertRows = rows.filter((row) => row.cause === "assert");
    expect(assertRows.length).toBeGreaterThanOrEqual(1);
    expect(assertRows[0]?.assertion_ids.length).toBe(1);
  });

  // Load-bearing: `scope.after` keyset-pages `readIdentityTransitions` past a
  // prior page's last row — this is what lets `walkClassLineage` (replay.ts)
  // read a fixed-point round to exhaustion via many small pages instead of
  // one read capped at a fixed ceiling. Mutation check: change the cursor
  // filter's `recorded_revision > ${scope.after.recordedRevision}` to `>=`
  // (transition-log.ts) and this fails: the second page re-includes the
  // first page's own last row (and any earlier same-revision row), so
  // `collected` gains a duplicate the equality check catches before the
  // bounded round guard below would otherwise mask an infinite loop as a
  // length mismatch.
  it("keyset-pages past scope.after, converging to the same rows a single unbounded read returns", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    const [firstAssertion] = await store.identity.assertionsOf({
      kind: "Person",
      id: "a",
    });
    if (firstAssertion === undefined) throw new Error("expected an assertion");
    await store.identity.retractAssertion(firstAssertion.id);
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );

    const ctx = storeRuntime(store).identityContext();
    const everything = await readTransitions(ctx);
    expect(everything.length).toBeGreaterThanOrEqual(3);

    const pageSize = 1;
    const collected: IdentityTransitionRow[] = [];
    let after:
      Readonly<{ recordedRevision: number; transitionId: string }> | undefined;
    // Bounded by `everything.length + 1` rounds: a correct pager finishes in
    // exactly `everything.length` rounds (one row per page), so one extra
    // round of slack still turns a broken, non-advancing cursor into a
    // length/content mismatch below rather than an unbounded loop.
    for (let round = 0; round <= everything.length; round += 1) {
      const page = await readIdentityTransitions(
        ctx.backend,
        ctx.schema,
        ctx.graphId,
        {
          classRefs: PERSON_CLASS_REFS,
          limit: pageSize,
          ...(after === undefined ? {} : { after }),
        },
      );
      collected.push(...page);
      if (page.length < pageSize) break;
      const last = page.at(-1);
      if (last === undefined) break;
      after = {
        recordedRevision: last.recorded_revision,
        transitionId: last.transition_id,
      };
    }

    expect(collected.map((row) => row.transition_id)).toEqual(
      everything.map((row) => row.transition_id),
    );
  });

  it("notes a retract transition when a same assertion is retracted", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    const asserted = await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    await store.identity.retractAssertion(asserted.assertion.id);
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx);
    const retractRows = rows.filter((row) => row.cause === "retract");
    // A 2-member class fully dissolving into two singletons produces TWO
    // records — one per departing member, since NEITHER retains the other as
    // a class-mate to carry the reverse-lineage hop (see diffClosureTransitions'
    // same-canonical-but-shrunk-membership rule, proven load-bearing by the
    // exhaustiveness property test). Every record still names the retracted
    // assertion.
    expect(retractRows.length).toBe(2);
    for (const row of retractRows) {
      expect(row.assertion_ids).toEqual([asserted.assertion.id]);
    }
  });

  it("notes a fold transition for a same-id cross-kind create, and a restore transition on resurrection", async () => {
    const Org = defineNode("Org", { schema: z.object({ name: z.string() }) });
    const foldGraph = defineGraph({
      id: "identity_transition_log_fold",
      nodes: { Person: { type: Person }, Org: { type: Org } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      foldGraph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "shared" });
    await store.nodes.Org.create({ name: "A Org" }, { id: "shared" });
    const ctx = storeRuntime(store).identityContext();
    const sharedReferences = [
      { kind: "Person", id: "shared" },
      { kind: "Org", id: "shared" },
    ];
    const rows = await readTransitions(ctx, sharedReferences);
    // Two singletons fold into one class labelled by its code-point-least
    // member: one record, neither side having had a prior (>=2 member) class.
    expect(transitionHops(rows, "fold")).toEqual(["Org:shared <- -"]);

    await store.nodes.Org.delete(asNodeId("shared"));
    await store.nodes.Org.create({ name: "A Org 2" }, { id: "shared" });
    const afterRestore = await readTransitions(ctx, sharedReferences);
    const restoreRows = afterRestore.filter((row) => row.cause === "restore");
    expect(restoreRows.length).toBeGreaterThanOrEqual(1);
  });

  // Load-bearing: `replaceAffectedClosure` diffs its recomputed classes BY
  // MEMBER. Handing that diff the root-keyed distinct components instead
  // (`buildDistinctComponents` without `indexComponentsByMember`) finds a new
  // class for the union-find root only, so every other member's record is
  // silently skipped — here the `Person:c` class's absorption into `Person:a`.
  it("records every absorbed class when bulkAssertSame fuses two existing classes", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    for (const id of ["a", "b", "c", "d"]) {
      await store.nodes.Person.create({ name: id }, { id });
    }
    await store.identity.bulkAssertSame([
      { a: { kind: "Person", id: "a" }, b: { kind: "Person", id: "b" } },
      { a: { kind: "Person", id: "c" }, b: { kind: "Person", id: "d" } },
    ]);
    const ctx = storeRuntime(store).identityContext();
    const references = ["a", "b", "c", "d"].map((id) => ({
      kind: "Person",
      id,
    }));
    const beforeFuse = await readTransitions(ctx, references);
    expect(transitionHops(beforeFuse, "assert")).toEqual([
      "Person:a <- -",
      "Person:c <- -",
    ]);

    await store.identity.bulkAssertSame([
      { a: { kind: "Person", id: "b" }, b: { kind: "Person", id: "c" } },
    ]);
    const afterFuse = await readTransitions(ctx, references);
    // `Person:a` survives as the label but its member set grew (a
    // self-referential record), and the `Person:c` class became `Person:a`.
    expect(transitionHops(afterFuse, "assert")).toEqual([
      "Person:a <- -",
      "Person:a <- Person:a",
      "Person:a <- Person:c",
      "Person:c <- -",
    ]);
  });

  it("records the absorbed class when a same-id create folds into an existing multi-member class", async () => {
    const Org = defineNode("Org", { schema: z.object({ name: z.string() }) });
    const foldGraph = defineGraph({
      id: "identity_transition_log_fold_class",
      nodes: { Person: { type: Person }, Org: { type: Org } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      foldGraph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "shared" });
    await store.nodes.Person.create({ name: "Z" }, { id: "z" });
    await store.identity.assertSame(
      { kind: "Person", id: "shared" },
      { kind: "Person", id: "z" },
    );
    await store.nodes.Org.create({ name: "A Org" }, { id: "shared" });
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx, [
      { kind: "Org", id: "shared" },
      { kind: "Person", id: "shared" },
      { kind: "Person", id: "z" },
    ]);
    expect(transitionHops(rows, "fold")).toEqual([
      "Org:shared <- -",
      "Org:shared <- Person:shared",
    ]);
  });

  it("notes a detach transition when a member of a class is soft-deleted", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    const asserted = await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    await store.nodes.Person.delete(asNodeId("a"));
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx);
    const detachRows = rows.filter((row) => row.cause === "detach");
    expect(detachRows.length).toBeGreaterThanOrEqual(1);
    for (const row of detachRows) {
      expect(row.assertion_ids).toEqual([asserted.assertion.id]);
    }
  });

  it("checkpoints and restores buffered identity-transition notes exactly like every other touch", async () => {
    // `noteIdentityTransition` "buffers alongside `touched`, is included
    // in `checkpoint()` / `restore()` exactly as `touched` is". The only
    // shipped rollback seam over a capture session is
    // `runRecordedTransactionSavepoint` (used today by the archival import's
    // per-edge retry, which never touches identity) — so this drives it
    // directly, through `createRecordedTransactionScope` (both exported for
    // exactly this kind of capture-session test; see
    // `recorded-capture-write-parity.test.ts`), to prove a note taken inside
    // a savepoint that rolls back never reaches the flushed table, while one
    // taken inside a savepoint that releases does.
    const backend = createTestBackend();
    const statementExecution = statementExecutionVerdict(backend);
    expect(statementExecution.supported).toBe(true);
    if (!statementExecution.supported) return;
    const schema = createSqlSchema(backend.tableNames);
    const graphId = "identity_transition_log_checkpoint";
    const rolledBackDraft = {
      cause: "fold",
      classRef: { kind: "Person", id: "rolled-back" },
      assertionIds: [],
      validAt: new Date().toISOString(),
    } as const;
    const releasedDraft = {
      cause: "fold",
      classRef: { kind: "Person", id: "released" },
      assertionIds: [],
      validAt: new Date().toISOString(),
    } as const;

    await backend.transaction(async (target) => {
      const captureOperation = enterOperation(
        openTransactionSession(target, "adopted"),
      );
      const scope = createRecordedTransactionScope(
        captureOperation,
        captureOperation.backend,
        batchPointReadVerdict(backend),
        schema,
      );
      const captured = withOverrides(
        captureOperation,
        scope.captureOverrides,
        "restate",
      ).backend;
      await runRecordedTransactionSavepoint(
        captureOperation,
        captured,
        statementExecution,
        "typegraph_identity_transition_checkpoint_test",
        async () => {
          await withRecordedIdentityMutationTarget(
            captureOperation,
            captured,
            (_rawTarget, _touch, noteTransition) => {
              noteTransition(graphId, rolledBackDraft);
              return Promise.resolve();
            },
          );
          return {
            action: "rollback",
            value: undefined,
            cause: new Error("expected test rollback"),
          };
        },
      );
      await withRecordedIdentityMutationTarget(
        captureOperation,
        captured,
        (_rawTarget, _touch, noteTransition) => {
          noteTransition(graphId, releasedDraft);
          return Promise.resolve();
        },
      );
      await scope.flush();
    });

    const rows = await withBackendRead(backend, (operation) =>
      readIdentityTransitions(operation, schema, graphId, {
        classRefs: [rolledBackDraft.classRef, releasedDraft.classRef],
        limit: 200,
      }),
    );
    expect(rows.map((row) => row.class_id)).toEqual(["released"]);
  });

  it("reports pending identity notes only for the graph that took them", async () => {
    // Every public path runs one store's writes per capture session, so two
    // graphs' notes meet in one session only through the session API
    // itself; this drives it directly to pin the per-graph answer.
    const backend = createTestBackend();
    const schema = createSqlSchema(backend.tableNames);
    const notedGraphId = "identity_transition_log_pending_noted";
    const otherGraphId = "identity_transition_log_pending_other";

    await backend.transaction(async (target) => {
      const captureOperation = enterOperation(
        openTransactionSession(target, "adopted"),
      );
      const scope = createRecordedTransactionScope(
        captureOperation,
        captureOperation.backend,
        batchPointReadVerdict(backend),
        schema,
      );
      const captured = withOverrides(
        captureOperation,
        scope.captureOverrides,
        "restate",
      ).backend;
      expect(
        hasPendingIdentityTransitionNotes(captureOperation, notedGraphId),
      ).toBe(false);
      await withRecordedIdentityMutationTarget(
        captureOperation,
        captured,
        (_rawTarget, _touch, noteTransition) => {
          noteTransition(notedGraphId, {
            cause: "fold",
            classRef: { kind: "Person", id: "pending" },
            assertionIds: [],
            validAt: new Date().toISOString(),
          });
          return Promise.resolve();
        },
      );
      const pending = {
        noted: hasPendingIdentityTransitionNotes(
          captureOperation,
          notedGraphId,
        ),
        other: hasPendingIdentityTransitionNotes(
          captureOperation,
          otherGraphId,
        ),
      };
      console.log("pending notes by graph:", pending);
      expect(pending).toEqual({ noted: true, other: false });
      await scope.flush();
    });
  });

  it("throws the sealed-session ConfigurationError for a note taken after flush", async () => {
    // `noteIdentityTransition` "throws the same already-sealed
    // `ConfigurationError` after `flush`" — `noteIdentityTransition`
    // (`RecordedCaptureSession`) carries its own copy of that check (with
    // `{ entity: "identity-transition", graphId }` details), but
    // `withRecordedIdentityMutationTarget` calls `session.assertOpen()`
    // BEFORE handing the caller its `noteTransition` callback, so a
    // synchronous note-after-flush attempt through the shipped seam observes
    // that generic sealed error first — the SAME error class and message the
    // design promises, whichever of the two checks actually fires.
    const backend = createTestBackend();
    const statementExecution = statementExecutionVerdict(backend);
    expect(statementExecution.supported).toBe(true);
    if (!statementExecution.supported) return;
    const schema = createSqlSchema(backend.tableNames);
    const graphId = "identity_transition_log_sealed";

    await backend.transaction(async (target) => {
      const captureOperation = enterOperation(
        openTransactionSession(target, "adopted"),
      );
      const scope = createRecordedTransactionScope(
        captureOperation,
        captureOperation.backend,
        batchPointReadVerdict(backend),
        schema,
      );
      const captured = withOverrides(
        captureOperation,
        scope.captureOverrides,
        "restate",
      ).backend;
      await scope.flush();
      let caught: unknown;
      try {
        await withRecordedIdentityMutationTarget(
          captureOperation,
          captured,
          (_rawTarget, _touch, noteTransition) => {
            noteTransition(graphId, {
              cause: "fold",
              classRef: { kind: "Person", id: "too-late" },
              assertionIds: [],
              validAt: new Date().toISOString(),
            });
            return Promise.resolve();
          },
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      expect((caught as ConfigurationError).message).toMatch(/sealed/i);
    });
  });

  it("writes zero transition rows with history: false", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: false },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx, [{ kind: "Person", id: "a" }]);
    expect(rows.length).toBe(0);
  });

  it("a rebuild writes no transition and advances no revision; a prune writes none and ALSO advances no revision", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    const ctx = storeRuntime(store).identityContext();
    const before = await readTransitions(ctx);
    const beforeRebuildRevision = recordedInstantRevision(
      requireRecordedNow(await store.recordedNow()),
    );
    await storeRuntime(store).rebuildIdentityClosure();
    const afterRebuild = await readTransitions(ctx);
    expect(afterRebuild.length).toBe(before.length);
    // A rebuild follows the SAME non-advancing contract as a prune: it
    // recomputes derived state from unchanged truth and never advances the
    // content revision — pinned here in the same direction pruning is pinned
    // below, so a regression that starts advancing EITHER one fails loudly.
    expect(
      recordedInstantRevision(requireRecordedNow(await store.recordedNow())),
    ).toBe(beforeRebuildRevision);

    // beforeRecorded prunes rows strictly BEFORE that revision, so the
    // watermark must be advanced past the assert's own commit — one more
    // write, then read the new high-water mark.
    await store.nodes.Person.create({ name: "C" }, { id: "c" });
    const recordedNow = requireRecordedNow(await store.recordedNow());
    const revisionBeforePrune = recordedInstantRevision(recordedNow);
    const pruneResult = await pruneIdentityTransitionsForContext(
      ctx,
      storeRuntime(store).backend,
      {
        beforeRecorded: recordedNow,
      },
    );
    expect(pruneResult.pruned).toBe(before.length);
    const afterPrune = await readTransitions(ctx);
    expect(afterPrune.length).toBe(0);

    // The binding contract (it supersedes an earlier draft of the
    // same design): "a prune does NOT advance the content revision (same
    // as rebuildIdentityClosure)." Pinned in the SAME direction as the
    // rebuild above — a prune that started advancing the revision would fail
    // here, exactly as a rebuild that started would fail above.
    const revisionAfterPrune = recordedInstantRevision(
      requireRecordedNow(await store.recordedNow()),
    );
    expect(revisionAfterPrune).toBe(revisionBeforePrune);

    // The OTHER direction of the pin: an ORDINARY write, unlike either
    // maintenance operation, unambiguously DOES advance the revision — proof
    // this assertion methodology can actually detect an advance, so the two
    // "no advance" checks above are not vacuously trivial.
    await store.nodes.Person.create({ name: "D" }, { id: "d" });
    const revisionAfterOrdinaryWrite = recordedInstantRevision(
      requireRecordedNow(await store.recordedNow()),
    );
    expect(revisionAfterOrdinaryWrite).toBeGreaterThan(revisionAfterPrune);
  });

  it("pruneIdentityTransitions(store, options) — the Store-based public shape — prunes through the same path", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    await store.nodes.Person.create({ name: "C" }, { id: "c" });
    const recordedNow = await store.recordedNow();
    if (recordedNow === undefined) {
      throw new Error("expected a recorded instant");
    }
    const pruneResult = await pruneIdentityTransitions(store, {
      beforeRecorded: recordedNow,
    });
    expect(pruneResult.pruned).toBeGreaterThanOrEqual(1);
    const ctx = storeRuntime(store).identityContext();
    const afterPrune = await readTransitions(ctx);
    expect(afterPrune.length).toBe(0);
  });

  it("the retention cut writer ignores a cut at or below the stored one, per axis, and never touches the other axis", async () => {
    // Prune raises its own request to the stored watermark under the graph
    // lock, so only this writer's guard stands between a lower write from any
    // other caller (archival restore, a racing session) and a lowered cut.
    const backend = createTestBackend();
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    const ctx = storeRuntime(store).identityContext();
    const stored = () =>
      withBackendRead(backend, (operation) =>
        readIdentityTransitionRetention(operation, ctx.schema, ctx.graphId),
      );
    const advance = (
      axis: "pruned" | "restored-pruned",
      revision: number,
      recordedAt: string,
    ) =>
      withBackendWrite(backend, (operation) =>
        advanceIdentityTransitionCut(
          operation,
          ctx.schema,
          ctx.graphId,
          axis,
          { revision, recordedAt },
          "transition-prune",
        ),
      );

    expect(await stored()).toEqual({});

    // A restore creates the row: nothing was pruned locally.
    await advance("restored-pruned", 5, "2025-12-01T00:00:00.000Z");
    expect(await stored()).toEqual({
      pruned: undefined,
      restoredPruned: { revision: 5, recordedAt: "2025-12-01T00:00:00.000Z" },
    });

    await advance("pruned", 7, "2026-01-01T00:00:00.000Z");
    await advance("pruned", 3, "2026-02-01T00:00:00.000Z");
    await advance("pruned", 7, "2026-03-01T00:00:00.000Z");
    await advance("restored-pruned", 4, "2026-03-01T00:00:00.000Z");
    expect(await stored()).toEqual({
      pruned: { revision: 7, recordedAt: "2026-01-01T00:00:00.000Z" },
      restoredPruned: { revision: 5, recordedAt: "2025-12-01T00:00:00.000Z" },
    });

    await advance("pruned", 9, "2026-04-01T00:00:00.000Z");
    await advance("restored-pruned", 12, "2026-05-01T00:00:00.000Z");
    expect(await stored()).toEqual({
      pruned: { revision: 9, recordedAt: "2026-04-01T00:00:00.000Z" },
      restoredPruned: {
        revision: 12,
        recordedAt: "2026-05-01T00:00:00.000Z",
      },
    });
  });

  it("notes a window-end transition when a class member's validity window is narrowed", async () => {
    // Fold-based class, not an explicit assertion: an assertion's own valid-time
    // window would have to end BEFORE the node's proposed validTo, or
    // requireNodeValidityEndCompatible refuses the write outright (correctly —
    // that refusal is the guard this note site sits behind). Same-id folding
    // carries no assertion window to conflict with.
    const Org = defineNode("Org", { schema: z.object({ name: z.string() }) });
    const foldGraph = defineGraph({
      id: "identity_transition_log_window_end",
      nodes: { Person: { type: Person }, Org: { type: Org } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      foldGraph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "shared" });
    await store.nodes.Org.create({ name: "A Org" }, { id: "shared" });
    const farFuture = new Date(Date.now() + 1_000_000_000).toISOString();
    await store.nodes.Person.update(
      asNodeId("shared"),
      {},
      { validTo: farFuture },
    );
    const ctx = storeRuntime(store).identityContext();
    const rows = await readTransitions(ctx, [
      { kind: "Person", id: "shared" },
      { kind: "Org", id: "shared" },
    ]);
    const windowEndRows = rows.filter((row) => row.cause === "window-end");
    expect(windowEndRows.length).toBeGreaterThanOrEqual(1);
  });

  // Load-bearing: reopening a window moves the membership boundary back just
  // as narrowing it did, so every update path that can carry `clearValidTo` or
  // `validTo` notes it through the one identity window-end owner. Revert
  // check: skip the owner for a cleared end (the old `validTo !== undefined`
  // gate) and the reopen notes nothing; drop its call from the batch upsert
  // path and the bulk narrowing notes nothing.
  it("notes a window-end transition for every move of a class member's window end, including a cleared one", async () => {
    const Org = defineNode("Org", { schema: z.object({ name: z.string() }) });
    const foldGraph = defineGraph({
      id: "identity_transition_log_window_reopen",
      nodes: { Person: { type: Person }, Org: { type: Org } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      foldGraph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "shared" });
    await store.nodes.Org.create({ name: "A Org" }, { id: "shared" });
    const orgRef = { kind: "Org", id: "shared" } as const;
    async function windowEndCount(): Promise<number> {
      const history = await store.identity.transitionsOf(orgRef);
      return history.transitions.filter(
        (transition) => transition.cause === "window-end",
      ).length;
    }
    const farFuture = new Date(Date.now() + 1_000_000_000).toISOString();

    await store.nodes.Person.update(
      asNodeId("shared"),
      {},
      { validTo: farFuture },
    );
    expect(await windowEndCount()).toBe(1);

    await store.nodes.Person.update(
      asNodeId("shared"),
      {},
      { clearValidTo: true },
    );
    expect(await windowEndCount()).toBe(2);

    // Already open: nothing moved, so no boundary is manufactured.
    await store.nodes.Person.upsertById(
      "shared",
      { name: "A" },
      { clearValidTo: true },
    );
    expect(await windowEndCount()).toBe(2);

    await store.nodes.Person.bulkUpsertById([
      { id: "shared", props: { name: "A" }, validTo: farFuture },
    ]);
    expect(await windowEndCount()).toBe(3);

    await store.nodes.Person.bulkUpsertById([
      { id: "shared", props: { name: "A" }, clearValidTo: true },
    ]);
    expect(await windowEndCount()).toBe(4);
  });

  // Load-bearing: the note describes a row write, so it is taken only once
  // that write has succeeded. Revert check: note the transition inside
  // `requireNodeValidityEndCompatible` again (before the row write) and each
  // refused update below leaves a `window-end` transition and a receipt with
  // `identity.transitions: 1` for a transaction that wrote nothing.
  it("leaves no window-end transition for an update refused and caught inside a transaction", async () => {
    const Org = defineNode("Org", { schema: z.object({ name: z.string() }) });
    const foldGraph = defineGraph({
      id: "identity_transition_log_window_refused",
      nodes: { Person: { type: Person }, Org: { type: Org } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      foldGraph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "shared" });
    await store.nodes.Org.create({ name: "A Org" }, { id: "shared" });
    const invertedEnd = new Date(Date.now() - 3_600_000).toISOString();
    const recordedBefore = await store.recordedNow();

    const outcome = await store.transactionWithReceipt(async (tx) => {
      const refusals = [
        () =>
          tx.nodes.Org.update(asNodeId("shared"), {}, { validTo: invertedEnd }),
        () =>
          tx.nodes.Org.upsertById(
            "shared",
            { name: "A Org" },
            { validTo: invertedEnd },
          ),
        () =>
          tx.nodes.Org.bulkUpsertById([
            { id: "shared", props: { name: "A Org" }, validTo: invertedEnd },
          ]),
      ];
      for (const refused of refusals) {
        await expect(refused()).rejects.toThrow(/validity window/i);
      }
    });

    expect(outcome.receipt.writes.total).toBe(0);
    expect(outcome.receipt.writes.identity.transitions).toBe(0);
    const history = await store.identity.transitionsOf({
      kind: "Person",
      id: "shared",
    });
    expect(
      history.transitions.filter(
        (transition) => transition.cause === "window-end",
      ),
    ).toEqual([]);
    expect(await store.recordedNow()).toEqual(recordedBefore);
  });

  // Load-bearing: `store.evolve()` runs the identity schema-commit preflight
  // on the raw commit transaction, which no capture session is bound to, so a
  // history store must bind one itself or every note the preflight takes is
  // dropped. A lagging closure is the reachable shape that makes the
  // preflight's rebuild change membership. Revert check: drop the
  // `capture` from `Store#identitySchemaPreflight` and the evolve
  // records no transition.
  it("records the schema-transition notes an evolve's identity preflight takes on a history store", async () => {
    const backend = createTestBackend();
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    await store.identity.assertSame(
      { kind: "Person", id: "a" },
      { kind: "Person", id: "b" },
    );
    const schema = createSqlSchema(backend.tableNames);
    const executeStatement = requireDefined(backend.executeStatement);
    await executeStatement(
      asCompiledStatementSql(sql`
        DELETE FROM ${schema.identityClosureTable}
        WHERE graph_id = ${store.graphId}
      `),
    );

    const evolved = await store.evolve(
      defineGraphExtension({
        nodes: { Tag: { properties: { label: { type: "string" } } } },
      }),
    );
    const rows = await readTransitions(storeRuntime(evolved).identityContext());
    expect(transitionHops(rows, "schema-transition")).toEqual([
      "Person:a <- -",
    ]);
  });

  it("notes a kind-drop transition when Store.removeKinds() cascades a folded class", async () => {
    const extensionGraph = defineGraph({
      id: "identity_transition_log_kind_drop",
      nodes: { Person: { type: Person } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const [store] = await createAdapterStoreWithSchema(
      extensionGraph,
      createTestBackend(),
      { history: true },
    );
    const evolved = await store.evolve(
      defineGraphExtension({
        nodes: { Tag: { properties: { label: { type: "string" } } } },
      }),
    );
    const person = await evolved.nodes.Person.create({ name: "Alice" });
    const tag = await evolved.getNodeCollectionOrThrow("Tag").create({
      label: "author",
    });
    const asserted = await evolved.identity.assertSame(person, tag);

    const removed = await evolved.removeKinds(["Tag"]);
    const ctx = storeRuntime(removed).identityContext();
    const rows = await readIdentityTransitions(
      ctx.backend,
      ctx.schema,
      ctx.graphId,
      {
        classRefs: [
          { kind: "Person", id: person.id },
          { kind: "Tag", id: tag.id },
        ],
        limit: 200,
      },
    );
    const kindDropRows = rows.filter((row) => row.cause === "kind-drop");
    expect(kindDropRows.length).toBeGreaterThanOrEqual(1);
    for (const row of kindDropRows) {
      expect(row.assertion_ids).toEqual([asserted.assertion.id]);
    }
  });

  it("notes a schema-transition cause when first enablement folds a pre-existing same-id pair", async () => {
    // `schema-transition` is `identitySchemaCommitPreflight`'s cause
    // whenever the closure changed and NO node kind was dropped —
    // distinguishing it from `kind-drop`, the other cause the same preflight
    // can emit. First enablement on a database that already holds a same-id
    // pair across kinds is the simplest reachable case: the enablement
    // rebuild folds Person/shared and Author/shared into one class with
    // nothing dropped.
    //
    // Previously skipped: `prepareStoreWithSchema` (src/store/store.ts) runs
    // the FIRST schema commit — including a first enablement — against the
    // RAW constructor-argument `backend`, before `StoreImplementation`'s own
    // constructor wraps it with `createRecordedBackend` (history capture).
    // `identitySchemaCommitPreflight` now binds a capture session directly
    // to its OWN schema-commit transaction target when the caller threads
    // `historyEnabled` (via `SchemaManagerOptions.historyEnabled`,
    // `prepareStoreWithSchema`'s `ensureOptions`) — the same
    // `createRecordedTransactionScope` pattern
    // `Store#removeIdentityKindsInSchemaPreflight` already used for its own
    // schema-commit transaction — so this no longer depends on a Store
    // object existing yet.
    const GRAPH_ID = "identity_transition_log_schema_transition";
    const Author = defineNode("Author", {
      schema: z.object({ penName: z.string() }),
    });
    const disabledGraph = defineGraph({
      id: GRAPH_ID,
      nodes: { Person: { type: Person }, Author: { type: Author } },
      edges: {},
    });
    const enabledGraph = defineGraph({
      id: GRAPH_ID,
      nodes: { Person: { type: Person }, Author: { type: Author } },
      edges: {},
      identity: { sameIdAcrossKinds: "fold" },
    });
    const { backend } = createLocalSqliteBackend();
    try {
      const [disabledStore] = await createStoreWithSchema(
        disabledGraph,
        backend,
        { history: true },
      );
      await disabledStore.nodes.Person.create(
        { name: "Alice" },
        { id: "shared" },
      );
      await disabledStore.nodes.Author.create(
        { penName: "A." },
        { id: "shared" },
      );

      const [enabledStore] = await createStoreWithSchema(
        enabledGraph,
        backend,
        { history: true },
      );
      const ctx = storeRuntime(enabledStore).identityContext();
      const rows = await readTransitions(ctx, [
        { kind: "Person", id: "shared" },
        { kind: "Author", id: "shared" },
      ]);
      const schemaTransitionRows = rows.filter(
        (row) => row.cause === "schema-transition",
      );
      expect(schemaTransitionRows.length).toBeGreaterThanOrEqual(1);
      // The other droppedNodeKinds branch of the SAME site must not have
      // fired instead.
      expect(rows.some((row) => row.cause === "kind-drop")).toBe(false);
    } finally {
      await backend.close();
    }
  });

  it("notes a reconcile transition, carrying decision provenance, for a governed apply", async () => {
    const [store] = await createAdapterStoreWithSchema(
      graph,
      createTestBackend(),
      { history: true },
    );
    await store.nodes.Person.create({ name: "A" }, { id: "a" });
    await store.nodes.Person.create({ name: "B" }, { id: "b" });
    const ctx = storeRuntime(store).identityContext();
    const assertionId = generateId();
    const now = new Date().toISOString();
    await applyIdentityChangesForContext(
      ctx,
      storeRuntime(store).backend,
      [],
      [
        {
          id: assertionId,
          relation: "same",
          a: { kind: "Person", id: "a" },
          b: { kind: "Person", id: "b" },
          validFrom: now,
        },
      ],
      { branchId: "branch-a", mergePlanDigest: "digest-abc" },
    );
    const rows = await readTransitions(ctx);
    const reconcileRows = rows.filter((row) => row.cause === "reconcile");
    expect(reconcileRows.length).toBeGreaterThanOrEqual(1);
    expect(reconcileRows[0]?.assertion_ids).toEqual([assertionId]);
    expect(reconcileRows[0]?.decision).toEqual({
      branchId: "branch-a",
      mergePlanDigest: "digest-abc",
    });
  });
});

describe("transition records over a large class", () => {
  const MEMBER_COUNT = 400;
  const members: readonly PlainNodeRef[] = Array.from(
    { length: MEMBER_COUNT },
    (_, index) => ({
      kind: "Person",
      id: `m${String(index).padStart(4, "0")}`,
    }),
  );
  const chain = members.slice(1).map((member, index) => ({
    id: `a${String(index)}`,
    rel: "same" as const,
    a_kind: "Person",
    a_id: requireDefined(members[index]).id,
    b_kind: "Person",
    b_id: member.id,
  }));

  /** An array that counts how many elements iteration has handed out. */
  function countingClass(
    nodes: readonly PlainNodeRef[],
    counter: { reads: number },
  ): readonly PlainNodeRef[] {
    return new Proxy([...nodes], {
      get(target, property, receiver) {
        if (property === Symbol.iterator) {
          return function* iterate() {
            for (const node of target) {
              counter.reads += 1;
              yield node;
            }
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
  }

  it("reads a class once however many of its members report it", () => {
    const counter = { reads: 0 };
    const merged = countingClass(members, counter);
    const oldClassOf = new Map<string, readonly PlainNodeRef[]>();
    const newClassOf = new Map<string, readonly PlainNodeRef[]>();
    for (const member of members) {
      oldClassOf.set(identityReferenceKey(member), [member]);
      newClassOf.set(identityReferenceKey(member), merged);
    }

    const records = diffClosureTransitions(members, oldClassOf, newClassOf);

    expect(records).toHaveLength(1);
    expect(counter.reads).toBeLessThanOrEqual(MEMBER_COUNT);
  });

  it("names, for a class split into singletons, only the assertions at each singleton", () => {
    const oldClassOf = new Map<string, readonly PlainNodeRef[]>();
    const newClassOf = new Map<string, readonly PlainNodeRef[]>();
    for (const member of members) {
      oldClassOf.set(identityReferenceKey(member), members);
      newClassOf.set(identityReferenceKey(member), [member]);
    }

    const records = diffClosureTransitions(members, oldClassOf, newClassOf);
    const ids = transitionAssertionIds(records, chain);

    expect(records).toHaveLength(MEMBER_COUNT);
    // Every chain link has two endpoints, so each id is named by two records
    // and the log is linear in the batch, not MEMBER_COUNT ids per record.
    expect(ids.flat()).toHaveLength(2 * chain.length);
    expect(ids[0]).toEqual(["a0"]);
    expect(ids[1]).toEqual(["a0", "a1"]);
  });
});
