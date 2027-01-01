/**
 * Cross-backend contract for the erasure floor: a consumer of recorded history
 * refuses an anchor below it, answers one at it or above it, and a graph
 * without one behaves as before.
 *
 * TypeGraph has no operation that erases yet; `tests/erase-recorded-history.ts`
 * is the transaction one will run. Every erasure here also ends another node in
 * the same commit. Its revision then keeps a recorded row, so that only the
 * floor tells that the span lost one. Each refusal has a control that erases
 * without raising the floor and shows the wrong answer the floor prevents.
 * The interleavings are `tests/formal/history-erasure.test.ts`'s subject; the
 * cases here pin the SQL of each dialect.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  ReadSetUnverifiableError,
  type Store,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import type { EngineRevision } from "../../../src/backend/types";
import { recordedInstantRevision } from "../../../src/core/temporal";
import {
  branch,
  type GraphBranch,
  isErr,
  merge,
  type MergeError,
  mergeIncremental,
  planMergeIncremental,
  type RecordedForkPoint,
  unwrap,
} from "../../../src/graph-merge";
import { type CompiledRowsSql } from "../../../src/query/sql-intent";
import { resolveLineage } from "../../../src/store/recorded-capture";
import { storeBackend } from "../../../src/store/runtime-port";
import { requireDefined } from "../../../src/utils/presence";
import {
  type EraseOptions,
  eraseRecordedHistory,
} from "../../erase-recorded-history";
import { type IntegrationTestContext } from "./test-context";

const Entry = defineNode("EfEntry", {
  schema: z.object({ label: z.string() }),
});
const cites = defineEdge("efCites", { schema: z.object({}) });
const definition = {
  nodes: { EfEntry: { type: Entry } },
  edges: { efCites: { type: cites, from: [Entry], to: [Entry] } },
} as const;
const graph = defineGraph({ id: "erasure_floor", ...definition });
const identityGraph = defineGraph({
  id: "erasure_floor_identity",
  ...definition,
  identity: { sameIdAcrossKinds: "ignore" },
});

type FloorStore = Store<typeof graph>;

const entryId = (id: string) => asNodeId<typeof Entry>(id);
const SUBJECT = { kind: "EfEntry", id: entryId("subject") } as const;
const OTHER = { kind: "EfEntry", id: entryId("other") } as const;

const TRACKING = [
  [
    "recorded relations",
    { history: true },
    (context: IntegrationTestContext) => context.createHistoryStore(graph),
  ],
  [
    "revision journal",
    { revisionTracking: true },
    (context: IntegrationTestContext) =>
      context.createStore(graph, { revisionTracking: true }),
  ],
] as const;

async function anchorNow(store: FloorStore): Promise<EngineRevision> {
  return requireDefined(await store.lineageRevisionNow());
}

/** The subject, a node it cites and a third one, then an anchor, then an edit. */
async function seed(store: FloorStore): Promise<EngineRevision> {
  for (const node of [SUBJECT, OTHER, { id: entryId("kept") }])
    await store.nodes.EfEntry.create({ label: "first" }, { id: node.id });
  await store.edges.efCites.create(SUBJECT, OTHER, {});
  return anchorNow(store);
}

/** Erases the subject in a commit that leaves another row at its revision. */
async function erase(
  store: FloorStore,
  options: EraseOptions = {},
): Promise<number> {
  return requireDefined(
    await eraseRecordedHistory(store, storeBackend(store), SUBJECT, {
      alsoDelete: { kind: "EfEntry", id: "kept" },
      ...options,
    }),
  );
}

/** A store over `backend` that runs `interrupt` once, before a statement. */
function interrupted(
  backend: GraphBackend,
  before: (text: string) => boolean,
  interrupt: () => Promise<unknown>,
): GraphBackend {
  let pending: Promise<unknown> | undefined;
  return deriveBackend(backend, {
    execute: async <T>(query: CompiledRowsSql) => {
      const { sql } = requireDefined(backend.compileSql)(query);
      if (pending === undefined && before(sql)) pending = interrupt();
      await pending;
      return backend.execute<T>(query);
    },
  });
}

async function forkOf(
  context: IntegrationTestContext,
  store: FloorStore,
): Promise<
  Readonly<{ fork: GraphBranch<typeof graph>; forkPoint: RecordedForkPoint }>
> {
  const recorded = requireDefined(await store.recordedNow());
  const fork = unwrap(
    await branch(store, () => context.createIsolatedBackend()),
  );
  return { fork, forkPoint: { recorded, base: fork.base } };
}

export function registerErasureFloorIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("erasure floor", () => {
    it("is the instant of the last erasure, and nothing before one", async () => {
      const store = await context.createHistoryStore(graph);
      expect(await store.recordedErasureFloor()).toBeUndefined();
      await seed(store);
      expect(await store.recordedErasureFloor()).toBeUndefined();

      const first = await erase(store);
      const floor = requireDefined(await store.recordedErasureFloor());
      expect(recordedInstantRevision(floor)).toBe(first);

      // A commit advances the clock and leaves the floor.
      await store.nodes.EfEntry.update(OTHER.id, { label: "second" });
      expect(await store.recordedErasureFloor()).toBe(floor);

      await store.nodes.EfEntry.create({ label: "again" }, { id: SUBJECT.id });
      const second = await erase(store);
      expect(
        recordedInstantRevision(
          requireDefined(await store.recordedErasureFloor()),
        ),
      ).toBe(second);

      await store.clear();
      expect(await store.recordedErasureFloor()).toBeUndefined();
    });

    describe.each(TRACKING)(
      "change lineage from the %s",
      (_name, _options, open) => {
        it("is unbounded below the floor and whole from it", async () => {
          const store = await open(context);
          const before = await seed(store);
          await erase(store);
          const at = await anchorNow(store);
          await store.nodes.EfEntry.update(OTHER.id, { label: "second" });

          expect(await store.changesSince(before)).toEqual({
            kind: "unbounded",
          });
          expect(await store.changesSince(at)).toEqual({
            kind: "keys",
            nodes: [OTHER],
            edges: [],
          });
        });

        it("refuses a read-set fence below the floor and answers one at it", async () => {
          const store = await open(context);
          const before = await seed(store);
          await erase(store);
          const at = await anchorNow(store);
          const check = (anchor: EngineRevision) =>
            store.transaction((tx) =>
              tx.assertUnchangedSince(anchor, [{ node: SUBJECT }]),
            );

          await expect(check(before)).rejects.toThrow(ReadSetUnverifiableError);
          await expect(check(at)).resolves.toBeUndefined();
        });
      },
    );

    it("keeps an erased change out of an answer only with the floor", async () => {
      const store = await context.createHistoryStore(graph);
      const before = await seed(store);
      await erase(store, { without: "floor" });

      const delta = await store.changesSince(before);
      expect(delta.kind === "keys" ? delta.nodes : undefined).toEqual([
        { kind: "EfEntry", id: "kept" },
      ]);
    });

    // The reader holds no lock, so the last statement judges the floor too.
    it.each([
      ["the changed nodes are", TRACKING[0], "recorded_nodes"],
      ["the changed edges are", TRACKING[0], "recorded_edges"],
      ["the journal is", TRACKING[1], "all_complete"],
    ] as const)(
      "answers unbounded when the erasure commits before %s read",
      async (_name, [, options, open], text) => {
        const store = await open(context);
        const anchor = await seed(store);
        await store.nodes.EfEntry.update(OTHER.id, { label: "second" });
        let erased = 0;
        const reader = createStore(
          graph,
          interrupted(
            context.getBackend(),
            (sql) =>
              sql.includes(text) && sql.includes("history_erasure_floor"),
            async () => {
              erased = await erase(store);
            },
          ),
          options,
        );

        // The source a merge prunes its diff by. `store.changesSince()` also
        // probes for identity changes after it, and that probe judges the floor.
        const lineage = requireDefined(resolveLineage(reader));
        expect(
          await lineage.changesSince(storeBackend(reader), anchor, graph.id),
        ).toEqual({ kind: "unbounded" });
        expect(erased).toBeGreaterThan(0);
      },
    );

    it("is judged by the identity probe of a graph with identity", async () => {
      const store = await context.createHistoryStore(identityGraph);
      await store.nodes.EfEntry.create({ label: "first" }, { id: SUBJECT.id });
      const before = requireDefined(await store.lineageRevisionNow());
      await store.nodes.EfEntry.create({ label: "first" }, { id: OTHER.id });
      expect(await store.changesSince(before)).toMatchObject({ kind: "keys" });

      const reader = createStore(
        identityGraph,
        interrupted(
          context.getBackend(),
          (sql) =>
            sql.includes("recorded_identity_assertions") &&
            sql.includes("history_erasure_floor"),
          () =>
            eraseRecordedHistory(store, context.getBackend(), SUBJECT, {
              alsoDelete: OTHER,
            }),
        ),
        { history: true },
      );
      expect(await reader.changesSince(before)).toEqual({ kind: "unbounded" });
      expect(await store.recordedErasureFloor()).toBeDefined();
    });

    it("refuses a merge from a fork point below it", async () => {
      const target = await context.createHistoryStore(graph);
      await seed(target);
      const { fork, forkPoint } = await forkOf(context, target);
      await fork.store.nodes.EfEntry.update(SUBJECT.id, { label: "branch" });
      await erase(target);
      const input = { forkPoint, target, branches: [fork] };

      for (const run of [planMergeIncremental, mergeIncremental]) {
        const result = await run(input);
        if (!isErr<unknown, MergeError>(result))
          throw new Error("expected a refusal");
        expect(result.error).toMatchObject({
          name: "BaseVersionMismatchError",
          details: { reason: "recorded-fork-point-erased" },
        });
      }
      expect(await target.nodes.EfEntry.getById(SUBJECT.id)).toBeUndefined();
    });

    it("refuses the merge's commit when an erased id was created again after the plan", async () => {
      const target = await context.createHistoryStore(graph);
      await seed(target);
      const { fork, forkPoint } = await forkOf(context, target);
      await fork.store.nodes.EfEntry.update(SUBJECT.id, { label: "branch" });
      let interruptions = 0;
      const committing = createStore(
        graph,
        deriveBackend(context.getBackend(), {
          transaction: async (run, options) => {
            interruptions += 1;
            if (interruptions === 1) {
              await erase(target);
              await target.nodes.EfEntry.create(
                { label: "successor" },
                { id: SUBJECT.id },
              );
            }
            return context.getBackend().transaction(run, options);
          },
        }),
        { history: true },
      );

      const result = await mergeIncremental({
        forkPoint,
        target: committing,
        branches: [fork],
      });
      if (!isErr(result)) throw new Error("expected a refusal");
      expect(result.error).toMatchObject({
        details: { reason: "recorded-fork-point-erased" },
      });
      expect(await target.nodes.EfEntry.getById(SUBJECT.id)).toMatchObject({
        label: "successor",
      });
    });

    it("merges from a fork point at it", async () => {
      const target = await context.createHistoryStore(graph);
      await seed(target);
      await erase(target);
      const { fork, forkPoint } = await forkOf(context, target);
      await fork.store.nodes.EfEntry.update(OTHER.id, { label: "branch" });
      await target.nodes.EfEntry.create({ label: "new" }, { id: SUBJECT.id });

      unwrap(await mergeIncremental({ forkPoint, target, branches: [fork] }));
      expect(await target.nodes.EfEntry.getById(OTHER.id)).toMatchObject({
        label: "branch",
      });
    });

    it("makes a merge compare a branch in full when the branch erased", async () => {
      const target = await context.createHistoryStore(graph);
      await seed(target);
      const { fork } = await forkOf(context, target);
      await erase(fork.store);

      unwrap(await merge(target, [fork]));
      expect(await target.nodes.EfEntry.getById(SUBJECT.id)).toBeUndefined();
      expect(await target.nodes.EfEntry.getById(OTHER.id)).toBeDefined();
    });
  });
}
