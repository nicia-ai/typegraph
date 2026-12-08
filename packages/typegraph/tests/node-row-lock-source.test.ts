/**
 * Source-routed node-row locks (B1b-O1 and B1b-O2).
 *
 * B1b-O1: An ordered-read miss in `lockNodeRows` through a `withOverrides`
 * overlay raises the replay error and dooms the native transaction through
 * `fenceTargetOf(source)`, so `store.transaction` rejects on commit even when
 * the callback catches the replay error and returns normally.
 *
 * B1b-O2: `lockNodeRow(..., "update")` issues `getNode` and no `lockNodes`
 * when the source's row-lock plan is `"none"` (SQLite) and `lockNodes` with
 * no `getNode` when the plan is `"row-lock"` (PGlite); and the row-lock plan
 * read through root, transaction, and overlay sources equals
 * `resolveNodeRowLockPlan(resolveWriteFencePlan(<target backend>))`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { resolveNodeRowLockPlan } from "../src/backend/capabilities/node-row-lock-plan";
import { batchPointReadVerdict } from "../src/backend/capabilities/resolve";
import { resolveWriteFencePlan } from "../src/backend/capabilities/write-fence";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts, withOverrides } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import {
  TransactionConflictError,
  TransactionDoomedError,
} from "../src/errors";
import {
  holdNodeRowsByKind,
  lockNodeRow,
  lockNodeRows,
} from "../src/store/operations/node-row-locks";
import { transactionBackend } from "../src/store/runtime-port";
import { withRootWrite } from "../src/store/statements";
import { enterTransactionOperation } from "./test-utils";

const GRAPH_ID = "node_row_lock_source";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: GRAPH_ID,
  nodes: { Person: { type: Person } },
  edges: {},
});

const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

function sqliteBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  closers.push(() => backend.close());
  return backend;
}

async function pgliteBackend(): Promise<GraphBackend> {
  const { backend } = await createLocalPgliteBackend();
  closers.push(() => backend.close());
  return backend;
}

describe("B1b-O1: ordered-read miss doom routing through an overlay", () => {
  it("throws the replay error and dooms the native transaction so commit rejects (PGlite)", async () => {
    const backend = await pgliteBackend();
    const [store] = await createStoreWithSchema(graph, backend);
    const lowerId = "a-lower";
    const higherId = "b-higher";
    await store.nodes.Person.create({ name: "Lower" }, { id: lowerId });
    await store.nodes.Person.create({ name: "Higher" }, { id: higherId });
    const verdict = batchPointReadVerdict(backend);

    let replayError: unknown;
    let commitError: unknown;
    try {
      await store.transaction(async (tx) => {
        const operation = enterTransactionOperation(transactionBackend(tx));
        let firstUpdateLockCall = true;
        const overlay = withOverrides(
          operation,
          {
            lockNodes: async (next, graphId, kind, ids, lock) => {
              const rows = await next(graphId, kind, ids, lock);
              if (lock === "update" && firstUpdateLockCall) {
                firstUpdateLockCall = false;
                return rows.filter((row) => row.id !== lowerId);
              }
              return rows;
            },
            getNodes: (next, graphId, kind, ids) => next(graphId, kind, ids),
            getNode: (next, graphId, kind, id) => next(graphId, kind, id),
          },
          "restate",
        );

        try {
          await lockNodeRows(
            overlay,
            GRAPH_ID,
            Person.kind,
            [lowerId, higherId],
            "update",
            verdict,
          );
        } catch (error) {
          replayError = error;
        }
        return "callback-returned";
      });
    } catch (error) {
      commitError = error;
    }

    expect(replayError).toBeInstanceOf(TransactionConflictError);
    if (!(replayError instanceof TransactionConflictError)) {
      throw new Error(
        "Expected ordered-read miss to throw TransactionConflictError",
      );
    }
    expect(replayError.message).toContain("ordered node-row planning read");

    expect(commitError).toBeInstanceOf(TransactionDoomedError);
    if (!(commitError instanceof TransactionDoomedError)) {
      throw new Error(
        "Expected store.transaction to reject with TransactionDoomedError",
      );
    }
    expect(commitError.cause).toBe(replayError);
  });
});

type LockPlanCase = Readonly<{
  name: string;
  open: () => GraphBackend | Promise<GraphBackend>;
  expectedPlanKind: "none" | "row-lock";
  expectedCounts: Readonly<{ getNode: number; lockNodes: number }>;
}>;

const LOCK_PLAN_CASES: readonly LockPlanCase[] = [
  {
    name: "SQLite",
    open: sqliteBackend,
    expectedPlanKind: "none",
    expectedCounts: { getNode: 1, lockNodes: 0 },
  },
  {
    name: "PGlite",
    open: pgliteBackend,
    expectedPlanKind: "row-lock",
    expectedCounts: { getNode: 0, lockNodes: 1 },
  },
];

describe.each(LOCK_PLAN_CASES)(
  "B1b-O2: node-row lock plan and statement choice ($name)",
  ({ open, expectedPlanKind, expectedCounts }) => {
    it("issues getNode under plan none and lockNodes under plan row-lock", async () => {
      const backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);
      const alice = await store.nodes.Person.create(
        { name: "Alice" },
        { id: "a" },
      );

      await backend.transaction(async (transaction) => {
        const operation = enterTransactionOperation(transaction);
        const counts = { getNode: 0, lockNodes: 0 };
        const recording = withOverrides(
          operation,
          {
            getNode: (next, graphId, kind, id) => {
              counts.getNode += 1;
              return next(graphId, kind, id);
            },
            lockNodes: (next, graphId, kind, ids, lock) => {
              counts.lockNodes += 1;
              return next(graphId, kind, ids, lock);
            },
          },
          "restate",
        );

        const row = await lockNodeRow(
          recording,
          GRAPH_ID,
          Person.kind,
          alice.id,
          "update",
        );
        expect(row?.id).toBe(alice.id);
        expect(counts).toEqual(expectedCounts);

        const held = await holdNodeRowsByKind(
          operation,
          GRAPH_ID,
          new Map([[Person.kind, new Map([[alice.id, undefined]])]]),
          batchPointReadVerdict(backend),
        );
        expect(held.get(Person.kind)?.get(alice.id)?.id).toBe(
          expectedPlanKind === "none" ? undefined : alice.id,
        );
      });
    });

    it("resolves the same row-lock plan across root, transaction, and overlay sources", async () => {
      const backend = await open();
      const [store] = await createStoreWithSchema(graph, backend);

      const rootPlan = await withRootWrite(store, (rootOperation) =>
        Promise.resolve(
          resolveNodeRowLockPlan(operationFacts(rootOperation).writeFencePlan),
        ),
      );
      expect(rootPlan).toEqual(
        resolveNodeRowLockPlan(resolveWriteFencePlan(backend)),
      );
      expect(rootPlan.kind).toBe(expectedPlanKind);

      await backend.transaction((transaction) => {
        const operation = enterTransactionOperation(transaction);
        const overlay = withOverrides(operation, {}, "restate");
        const expectedTransactionPlan = resolveNodeRowLockPlan(
          resolveWriteFencePlan(transaction),
        );

        expect(
          resolveNodeRowLockPlan(operationFacts(operation).writeFencePlan),
        ).toEqual(expectedTransactionPlan);
        expect(
          resolveNodeRowLockPlan(operationFacts(overlay).writeFencePlan),
        ).toEqual(expectedTransactionPlan);
        expect(expectedTransactionPlan.kind).toBe(expectedPlanKind);
        return Promise.resolve();
      });
    });
  },
);
