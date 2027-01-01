import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphDef,
  partOf,
  type Store,
} from "../../../src";
import { sql } from "../../../src/backend";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../../src/backend/derive-backend";
import type { JsonValue } from "../../../src/core";
import {
  applyMergePlanInTransaction,
  branch,
  captureStoreOperationTarget,
  getStoreOperation,
  listStoreOperationsQuoting,
  operateStore,
  planMerge,
  redactStoreOperation,
  type StoreOperationApply,
  type StoreOperationLookup,
  type StoreOperationRequest,
  type StoreOperationTarget,
} from "../../../src/graph-merge";
import { isErr, unwrap } from "../../../src/graph-merge/result";
import { storeOperationsTableName } from "../../../src/query/compiler/schema";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationTestContext } from "./test-context";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "store_operation",
  nodes: {
    Item: {
      type: Item,
      unique: [
        { name: "name", fields: ["name"], scope: "kind", collation: "binary" },
      ],
    },
  },
  edges: {},
});
const commandSchema = z.object({ id: z.string(), name: z.string() }).strict();

function request(
  target: StoreOperationTarget,
  key = "key",
): StoreOperationRequest {
  return {
    target,
    idempotencyKey: key,
    metadata: { caller: "example", version: 1 },
    mutation: { id: "created", name: "created" },
  };
}
const applyCreate: StoreOperationApply<typeof graph> = async (tx, mutation) => {
  const command = commandSchema.parse(mutation);
  const node = await tx.nodes.Item.create(
    { name: command.name },
    { id: command.id },
  );
  return { id: node.id };
};

const Album = defineNode("Album", { schema: z.object({}) });
const Track = defineNode("Track", { schema: z.object({}) });
const trackOf = defineEdge("trackOf", { schema: z.object({}) });
const albumGraph = defineGraph({
  id: "store_operation_album",
  nodes: {
    Album: { type: Album, onDelete: "cascade" },
    Track: { type: Track, onDelete: "cascade" },
  },
  edges: {
    trackOf: {
      type: trackOf,
      from: [Track],
      to: [Album],
      cardinality: "one",
    },
  },
  ontology: [partOf(Track, Album, { via: trackOf })],
});

/** Commits an operation that only stores what it is given. */
async function storeEvidence(
  store: Store<typeof graph>,
  target: StoreOperationTarget,
  idempotencyKey: string,
  mutation: JsonValue,
  metadata: JsonValue = {},
): Promise<void> {
  unwrap(
    await operateStore(
      store,
      { target, idempotencyKey, metadata, mutation },
      () => Promise.resolve({}),
    ),
  );
}

export function registerStoreOperationIntegrationTests(
  context: IntegrationTestContext,
): void {
  /** Every stored operation of the store's graph, column for column. */
  function storedOperations<G extends GraphDef>(
    store: Store<G>,
  ): Promise<readonly Readonly<Record<string, unknown>>[]> {
    return context.getBackend().execute(
      asCompiledRowsSql(sql`
        SELECT * FROM ${sql.identifier(storeOperationsTableName(store.revisionSchema))}
        WHERE graph_id = ${store.graphId} ORDER BY idempotency_key
      `),
    );
  }

  describe("redacted Store operations", () => {
    it.each(["history", "revision tracking"] as const)(
      "keeps only the key, and refuses it before the mutation runs (%s)",
      async (mode) => {
        const store: Store<typeof graph> =
          mode === "history" ?
            await context.createHistoryStore(graph)
          : await context.createStore(graph, { revisionTracking: true });
        const input = request(await captureStoreOperationTarget(store));
        const lookup = { target: input.target, idempotencyKey: "key" };
        unwrap(await operateStore(store, input, applyCreate));
        await storeEvidence(store, input.target, "neighbor", { id: "kept" });
        const [, neighbor] = await storedOperations(store);

        expect(unwrap(await redactStoreOperation(store, lookup))).toEqual({
          outcome: "redacted",
        });

        // The exact row: the earlier release reads it too, and it must refuse
        // this format rather than take the key for a new one.
        const redactedRow = {
          graph_id: graph.id,
          origin: input.target.owner.origin,
          scope: input.target.scope,
          idempotency_key: "key",
          operation_digest: "redacted",
          evidence: '{"formatVersion":3,"redacted":true}',
        };
        expect(await storedOperations(store)).toEqual([redactedRow, neighbor]);

        let calls = 0;
        const apply = (): Promise<JsonValue> => {
          calls += 1;
          return Promise.resolve({});
        };
        const changed = { ...input, mutation: { id: "other", name: "other" } };
        for (const result of [
          await operateStore(store, input, apply),
          await operateStore(store, changed, apply),
          await getStoreOperation(store, input),
          await getStoreOperation(store, changed),
          await getStoreOperation(store, lookup),
        ])
          expect(result).toMatchObject({
            success: false,
            error: {
              name: "DurableOperationRedactedError",
              code: "GRAPH_MERGE_OPERATION_REDACTED",
              details: { idempotencyKey: "key" },
            },
          });
        expect(calls).toBe(0);

        expect(unwrap(await redactStoreOperation(store, lookup))).toEqual({
          outcome: "already-redacted",
        });
        expect(await storedOperations(store)).toEqual([redactedRow, neighbor]);
        // The graph itself is not the evidence, and stays.
        expect(await store.nodes.Item.count()).toBe(1);
      },
    );

    it("reports an unknown key as absent and writes nothing", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      await storeEvidence(store, input.target, "neighbor", { id: "created" });
      const before = await storedOperations(store);

      expect(
        unwrap(
          await redactStoreOperation(store, {
            target: input.target,
            idempotencyKey: "key",
          }),
        ),
      ).toEqual({ outcome: "absent" });

      expect(await storedOperations(store)).toEqual(before);
      expect(
        unwrap(await operateStore(store, input, applyCreate)).outcome,
      ).toBe("applied");
    });

    it("refuses a redaction for another graph or storage namespace", async () => {
      const store = await context.createHistoryStore(graph);
      const target = await captureStoreOperationTarget(store);
      await storeEvidence(store, target, "key", {});
      for (const foreign of [
        { ...target, graphId: "another" },
        { ...target, scope: "0".repeat(32) },
      ])
        expect(
          await redactStoreOperation(store, {
            target: foreign,
            idempotencyKey: "key",
          }),
        ).toMatchObject({
          success: false,
          error: { details: { reason: "target-mismatch" } },
        });
      expect(
        unwrap(
          await getStoreOperation(store, { target, idempotencyKey: "key" }),
        ),
      ).toBeDefined();
    });

    it("finds an id at any depth, as a whole string or key, and nothing else", async () => {
      const store = await context.createHistoryStore(graph);
      const target = await captureStoreOperationTarget(store);
      const odd = String.raw`a"b\c é`;
      await storeEvidence(store, target, "depth", { a: [{ b: "ann" }] });
      await storeEvidence(store, target, "key", { patch: { ann: 1 } });
      await storeEvidence(store, target, "metadata", {}, ["ann"]);
      await storeEvidence(store, target, "odd", { id: odd });
      await storeEvidence(store, target, "other", {
        ids: ["anna", "joann", "Ann", 'say "ann"'],
        // No jsonb on PostgreSQL holds this one.
        text: "\u0000",
      });
      unwrap(
        await operateStore(
          store,
          { target, idempotencyKey: "result", metadata: {}, mutation: {} },
          () => Promise.resolve({ id: "ann" }),
        ),
      );

      const keysQuoting = async (...ids: string[]) => {
        const page = unwrap(await listStoreOperationsQuoting(store, { ids }));
        expect(page.hasMore).toBe(false);
        return page.operations.map(({ idempotencyKey }) => idempotencyKey);
      };
      expect(await keysQuoting("ann")).toEqual([
        "depth",
        "key",
        "metadata",
        "result",
      ]);
      expect(await keysQuoting(odd, "anna")).toEqual(["odd", "other"]);
      expect(await keysQuoting("an", "nobody")).toEqual([]);
      expect(await keysQuoting()).toEqual([]);
    });

    it("finds a composition part that only the receipt names", async () => {
      const store = await context.createHistoryStore(albumGraph);
      const target = await captureStoreOperationTarget(store);
      const album = await store.nodes.Album.create({}, { id: "album" });
      const track = await store.nodes.Track.create({}, { id: "track" });
      await store.edges.trackOf.create(track, album, {});
      unwrap(
        await operateStore(
          store,
          { target, idempotencyKey: "drop", metadata: {}, mutation: {} },
          async (tx) => {
            await tx.nodes.Album.delete(album.id);
            return {};
          },
        ),
      );
      const quoting = { ids: ["track"] };
      expect(unwrap(await listStoreOperationsQuoting(store, quoting))).toEqual({
        operations: [{ target, idempotencyKey: "drop" }],
        hasMore: false,
      });
    });

    it("pages through the operations and leaves redacted ones out", async () => {
      const store = await context.createHistoryStore(graph);
      const target = await captureStoreOperationTarget(store);
      const keys = ["a", "b", "c", "d", "e"];
      for (const key of keys)
        await storeEvidence(store, target, key, { id: "ann" });

      const seen: StoreOperationLookup[] = [];
      for (let more = true; more;) {
        const page = unwrap(
          await listStoreOperationsQuoting(store, {
            ids: ["ann"],
            limit: 2,
            after: seen.at(-1),
          }),
        );
        expect(page.operations.length).toBeLessThanOrEqual(2);
        seen.push(...page.operations);
        more = page.hasMore && seen.length < 10;
      }
      expect(seen).toEqual(
        keys.map((idempotencyKey) => ({ target, idempotencyKey })),
      );

      for (const operation of seen)
        unwrap(await redactStoreOperation(store, operation));
      expect(
        unwrap(
          await listStoreOperationsQuoting(store, { ids: ["ann", "redacted"] }),
        ),
      ).toEqual({ operations: [], hasMore: false });
      for (const options of [
        { ids: ["ann"], limit: 0 },
        { ids: ["ann"], limit: 1001 },
        { ids: [""] },
      ])
        expect(await listStoreOperationsQuoting(store, options)).toMatchObject({
          success: false,
          error: { name: "DurableOperationRequestError" },
        });
    });

    it("reaches evidence of a retired allocation and of an older format", async () => {
      const store = await context.createHistoryStore(graph);
      const target = await captureStoreOperationTarget(store);
      await storeEvidence(store, target, "old", { id: "ann" });
      await requireDefined(context.getBackend().executeStatement)(
        asCompiledStatementSql(sql`
          UPDATE ${sql.identifier(storeOperationsTableName(store.revisionSchema))}
          SET evidence = ${'{"formatVersion":1,"mutation":"ann"}'} WHERE graph_id = ${store.graphId}
        `),
      );
      await store.rotateAllocationOwner(target.owner);

      const { operations } = unwrap(
        await listStoreOperationsQuoting(store, { ids: ["ann"] }),
      );
      expect(operations).toEqual([{ target, idempotencyKey: "old" }]);
      expect(
        unwrap(
          await redactStoreOperation(store, requireDefined(operations[0])),
        ),
      ).toEqual({ outcome: "redacted" });
      expect(JSON.stringify(await storedOperations(store))).not.toContain(
        "ann",
      );
    });
  });

  describe("durable Store operations", () => {
    it("persists exact evidence and replays canonical requests through a fresh Store", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      const applied = unwrap(await operateStore(store, input, applyCreate));
      expect(applied.outcome).toBe("applied");
      expect(applied.evidence.receipt.writes.nodes["Item"]).toBe(1);
      const recorded = requireDefined(applied.evidence.receipt.recorded);
      expect(
        await store
          .asOfRecorded(recorded)
          .nodes.Item.getById(asNodeId("created")),
      ).toMatchObject({ name: "created" });
      const [reopened] = await createStoreWithSchema(
        graph,
        deriveBackend(context.getBackend(), {}),
        { history: true },
      );
      const replayed = unwrap(
        await operateStore(
          reopened,
          {
            ...input,
            metadata: { version: 1, caller: "example" },
            mutation: { name: "created", id: "created" },
          },
          () => {
            throw new Error("replay invoked mutation");
          },
        ),
      );
      expect(replayed.outcome).toBe("replayed");
      expect(replayed.evidence).toEqual(applied.evidence);
      expect(unwrap(await getStoreOperation(reopened, input))).toEqual(
        applied.evidence,
      );
      expect(await store.recordedNow()).toBe(recorded);
    });

    it("retires copied outcome authorization when a fork rotates its owner", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      unwrap(await operateStore(store, input, applyCreate));
      await store.rotateAllocationOwner(input.target.owner);
      for (const result of [
        await getStoreOperation(store, input),
        await operateStore(store, input, applyCreate),
      ]) {
        expect(result).toMatchObject({
          success: false,
          error: { code: "GRAPH_ALLOCATION_OWNER_MISMATCH" },
        });
      }
      const next = {
        ...request(await captureStoreOperationTarget(store)),
        mutation: { id: "fork-created", name: "fork-created" },
      };
      expect(unwrap(await getStoreOperation(store, next))).toBeUndefined();
      expect(unwrap(await operateStore(store, next, applyCreate)).outcome).toBe(
        "applied",
      );
      expect(await store.nodes.Item.getById(asNodeId("created"))).toBeDefined();
    });

    it("refuses reuse of a caller key with changed mutation or metadata", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      unwrap(await operateStore(store, input, applyCreate));
      for (const conflicting of [
        { ...input, metadata: { caller: "different" } },
        { ...input, mutation: { id: "other", name: "other" } },
      ]) {
        const result = await operateStore(store, conflicting, () => {
          throw new Error("conflict invoked mutation");
        });
        expect(result).toMatchObject({
          success: false,
          error: { name: "DurableOperationConflictError" },
        });
      }
      expect(await store.nodes.Item.getById(asNodeId("other"))).toBeUndefined();
    });

    it("refuses oversized UTF-8 caller keys before invoking mutations", async () => {
      const store = await context.createHistoryStore(graph);
      const target = await captureStoreOperationTarget(store);
      let called = false;
      for (const key of ["x".repeat(6000), "é".repeat(129)]) {
        const input = request(target, key);
        expect(await getStoreOperation(store, input)).toMatchObject({
          success: false,
          error: { name: "DurableOperationRequestError" },
        });
        expect(
          await getStoreOperation(store, { target, idempotencyKey: key }),
        ).toMatchObject({
          success: false,
          error: { name: "DurableOperationRequestError" },
        });
        const result = await operateStore(store, input, async (tx) => {
          called = true;
          return applyCreate(tx, input.mutation);
        });
        expect(result).toMatchObject({
          success: false,
          error: { name: "DurableOperationRequestError" },
        });
      }
      expect(called).toBe(false);
      expect(
        await store.nodes.Item.getById(asNodeId("created")),
      ).toBeUndefined();
    });

    it("checks payload binding when lookup receives a full request", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(
        await captureStoreOperationTarget(store),
        "é".repeat(128),
      );
      const applied = unwrap(await operateStore(store, input, applyCreate));
      expect(
        unwrap(
          await getStoreOperation(store, {
            target: input.target,
            idempotencyKey: input.idempotencyKey,
          }),
        ),
      ).toEqual(applied.evidence);
      const changed = await getStoreOperation(store, {
        ...input,
        mutation: { id: "created", name: "edited" },
      });
      expect(isErr(changed)).toBe(true);
      if (!isErr(changed)) throw new Error("Expected payload conflict.");
      expect(changed.error).toMatchObject({
        code: "GRAPH_MERGE_OPERATION_CONFLICT",
      });
      const partial = await getStoreOperation(store, {
        target: input.target,
        idempotencyKey: input.idempotencyKey,
        mutation: input.mutation,
      });
      expect(isErr(partial)).toBe(true);
    });

    it("refuses older evidence formats without applying their caller keys again", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      const applied = unwrap(await operateStore(store, input, applyCreate));
      const legacy = JSON.stringify({ ...applied.evidence, formatVersion: 1 });
      await requireDefined(context.getBackend().executeStatement)(
        asCompiledStatementSql(sql`
          UPDATE ${sql.identifier(storeOperationsTableName(store.revisionSchema))}
          SET evidence = ${legacy} WHERE graph_id = ${store.graphId}
        `),
      );
      let calls = 0;
      for (const result of [
        await getStoreOperation(store, input),
        await operateStore(store, input, () => {
          calls += 1;
          return Promise.resolve({});
        }),
      ]) {
        expect(result).toMatchObject({
          success: false,
          error: { name: "DurableOperationEvidenceError" },
        });
      }
      expect(calls).toBe(0);
      expect(await store.nodes.Item.count()).toBe(1);
    });

    it("shares the strict JSON payload refusal with durable branch operations", async () => {
      const store = await context.createHistoryStore(graph);
      class Metadata {
        readonly version = 1;
      }
      const input = {
        ...request(await captureStoreOperationTarget(store)),
        metadata: new Metadata(),
      } as unknown as StoreOperationRequest;
      const result = await operateStore(store, input, applyCreate);
      expect(result).toMatchObject({
        success: false,
        error: { name: "DurableOperationRequestError" },
      });
      expect(await store.nodes.Item.count()).toBe(0);
    });

    it("reports deterministic callback failures as rolled back and non-retryable", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      for (const cause of [
        new Error("deterministic failure"),
        new AggregateError(
          [new Error("nested failure")],
          "deterministic aggregate failure",
        ),
      ]) {
        const result = await operateStore(
          store,
          input,
          async (tx, mutation) => {
            await applyCreate(tx, mutation);
            throw cause;
          },
        );
        expect(isErr(result)).toBe(true);
        if (!isErr(result)) throw new Error("Expected callback failure.");
        expect(result.error).toMatchObject({
          name: "StoreOperationError",
          attemptOutcome: "not-committed",
          phase: "callback",
          retryable: false,
          cause,
        });
        expect(await store.nodes.Item.count()).toBe(0);
        expect(unwrap(await getStoreOperation(store, input))).toBeUndefined();
      }
    });

    it("serializes concurrent identical requests to one mutation", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      let calls = 0;
      const apply: StoreOperationApply<typeof graph> = async (tx, mutation) => {
        calls += 1;
        return applyCreate(tx, mutation);
      };
      const outcomes = await Promise.all([
        operateStore(store, input, apply),
        operateStore(store, input, apply),
      ]);
      expect(
        outcomes.map((result) => unwrap(result).outcome).toSorted(),
      ).toEqual(["applied", "replayed"]);
      expect(calls).toBe(1);
    });

    it.each([
      "SQLITE_BUSY",
      "55P03",
      "ECONNRESET",
      "08006",
      "CONNECTION_CLOSED",
    ])(
      "classifies transient %s as retryable without changing the caller key",
      async (code) => {
        const backend = context.getBackend();
        let busy = false;
        const [store] = await createStoreWithSchema(
          graph,
          deriveBackend(backend, {
            async transaction(callback, options) {
              if (busy)
                throw Object.assign(new Error("writer busy"), {
                  code,
                });
              return backend.transaction(callback, options);
            },
          }),
          { history: true },
        );
        const input = request(await captureStoreOperationTarget(store));
        busy = true;
        const refused = await operateStore(store, input, () => {
          throw new Error("busy attempt invoked callback");
        });
        expect(refused).toMatchObject({
          success: false,
          error: {
            name: "StoreOperationError",
            attemptOutcome: "not-committed",
            retryable: true,
          },
        });
        busy = false;
        expect(
          unwrap(await operateStore(store, input, applyCreate)).outcome,
        ).toBe("applied");
      },
    );

    it.each(["08P01", "57014"])(
      "permits same-request recovery for %s after a lost commit response",
      async (code) => {
        const backend = context.getBackend();
        let armed = false;
        const [store] = await createStoreWithSchema(
          graph,
          deriveBackend(backend, {
            async transaction(callback, options) {
              const result = await backend.transaction(callback, options);
              if (armed)
                throw Object.assign(new Error("permanent driver refusal"), {
                  code,
                });
              return result;
            },
          }),
          { history: true },
        );
        const input = request(await captureStoreOperationTarget(store));
        armed = true;
        expect(await operateStore(store, input, applyCreate)).toMatchObject({
          success: false,
          error: { attemptOutcome: "unknown", retryable: true },
        });
        armed = false;
        expect(unwrap(await getStoreOperation(store, input))).toBeDefined();
        expect(
          unwrap(
            await operateStore(store, input, () =>
              Promise.reject(
                new Error("recovery must replay without mutation"),
              ),
            ),
          ),
        ).toMatchObject({ outcome: "replayed" });
      },
    );

    it("recovers a committed operation after its response is lost", async () => {
      const backend = context.getBackend();
      let armed = false;
      let disconnected = false;
      const [store] = await createStoreWithSchema(
        graph,
        deriveBackend(backend, {
          async transaction(callback, options) {
            if (disconnected)
              throw Object.assign(new Error("connection reset"), {
                code: "ECONNRESET",
              });
            const result = await backend.transaction(callback, options);
            if (armed) {
              armed = false;
              throw new Error("lost commit response");
            }
            return result;
          },
        }),
        { history: true },
      );
      const input = request(await captureStoreOperationTarget(store));
      armed = true;
      const lost = await operateStore(store, input, applyCreate);
      expect(isErr(lost)).toBe(true);
      if (!isErr(lost)) throw new Error("Expected lost-response failure.");
      expect(lost.error).toMatchObject({
        name: "StoreOperationError",
        attemptOutcome: "unknown",
        phase: "commit",
        retryable: true,
      });
      disconnected = true;
      expect(await operateStore(store, input, applyCreate)).toMatchObject({
        success: false,
        error: { retryable: true, attemptOutcome: "not-committed" },
      });
      disconnected = false;
      armed = true;
      const lostReplay = await operateStore(store, input, () => {
        throw new Error("replay invoked callback");
      });
      expect(lostReplay).toMatchObject({
        success: false,
        error: {
          name: "StoreOperationError",
          attemptOutcome: "unknown",
          phase: "commit",
          retryable: true,
        },
      });
      const [reopened] = await createStoreWithSchema(
        graph,
        deriveBackend(backend, {}),
        { history: true },
      );
      const recovered = requireDefined(
        unwrap(await getStoreOperation(reopened, input)),
      );
      expect(recovered.result).toEqual({ id: "created" });
      const replayed = unwrap(
        await operateStore(reopened, input, () => {
          throw new Error("lost response caused duplicate apply");
        }),
      );
      expect(replayed.outcome).toBe("replayed");
      expect(replayed.evidence).toEqual(recovered);
      expect(await reopened.recordedNow()).toBe(recovered.receipt.recorded);
    });

    it("rolls back rows, uniqueness claims, and captured anchors when outcome persistence fails", async () => {
      const backend = context.getBackend();
      const [store] = await createStoreWithSchema(
        graph,
        deriveBackend(backend, {
          transaction(callback, options) {
            return backend.transaction(
              (tx) =>
                callback(
                  deriveBackend(tx, {
                    executeStatement(query) {
                      const text = requireDefined(tx.compileSql)(query).sql;
                      if (
                        text.includes("store_operations") &&
                        text.trimStart().startsWith("INSERT")
                      )
                        throw new Error("evidence write failed");
                      return requireDefined(tx.executeStatement)(query);
                    },
                  }),
                ),
              options,
            );
          },
        }),
        { history: true },
      );
      const input = request(await captureStoreOperationTarget(store));
      const before = await store.recordedNow();
      expect(isErr(await operateStore(store, input, applyCreate))).toBe(true);
      expect(
        await store.nodes.Item.getById(asNodeId("created")),
      ).toBeUndefined();
      expect(await store.recordedNow()).toBe(before);
      const ordinary = await context.createHistoryStore(graph);
      expect(unwrap(await getStoreOperation(ordinary, input))).toBeUndefined();
      const reusable = await ordinary.nodes.Item.create(
        { name: "created" },
        { id: "claims-probe" },
      );
      await ordinary.nodes.Item.delete(reusable.id);
      expect(
        unwrap(await operateStore(ordinary, input, applyCreate)).outcome,
      ).toBe("applied");
    });

    it("retires old requests and evidence at clear instead of replaying into a new origin", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      unwrap(await operateStore(store, input, applyCreate));
      await store.clear();
      for (const result of [
        await getStoreOperation(store, input),
        await operateStore(store, input, applyCreate),
      ]) {
        expect(result).toMatchObject({
          success: false,
          error: { code: "GRAPH_ALLOCATION_OWNER_MISMATCH" },
        });
      }
      const replacement = request(await captureStoreOperationTarget(store));
      expect(replacement.target.owner.origin).not.toBe(
        input.target.owner.origin,
      );
      expect(
        unwrap(await operateStore(store, replacement, applyCreate)).outcome,
      ).toBe("applied");
    });

    it("refuses undeclared support and invalid result serialization without partial mutation", async () => {
      const store = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(store));
      const backend = context.getBackend();
      const [unsupported] = await createStoreWithSchema(
        graph,
        deriveBackend(backend, {
          capabilities: {
            ...backend.capabilities,
            durableStoreOperations: false,
          },
        }),
        { history: true },
      );
      const refused = await operateStore(unsupported, input, () => {
        throw new Error("unsupported mutation ran");
      });
      expect(isErr(refused)).toBe(true);
      class Outcome {
        readonly value = 1;
      }
      for (const value of [new Date(), new Outcome()]) {
        const invalid = await operateStore(
          store,
          input,
          async (tx, mutation) => {
            await applyCreate(tx, mutation);
            return value as unknown as JsonValue;
          },
        );
        expect(isErr(invalid)).toBe(true);
      }
      expect(
        await store.nodes.Item.getById(asNodeId("created")),
      ).toBeUndefined();
      expect(unwrap(await getStoreOperation(store, input))).toBeUndefined();
    });

    it("refuses a transaction session without its own evidence writer before invoking the mutation", async () => {
      const backend = context.getBackend();
      const [store] = await createStoreWithSchema(
        graph,
        deriveBackend(backend, {
          transaction(callback, options) {
            return backend.transaction(
              (tx) => callback(projectBackendWithout(tx, ["executeStatement"])),
              options,
            );
          },
        }),
        { revisionTracking: true },
      );
      const input = request(await captureStoreOperationTarget(store));
      let invoked = false;
      const result = await operateStore(store, input, async (tx, mutation) => {
        invoked = true;
        return applyCreate(tx, mutation);
      });
      expect(result).toMatchObject({
        success: false,
        error: { name: "DurableOperationUnsupportedError" },
      });
      expect(invoked).toBe(false);
      expect(
        await store.nodes.Item.getById(asNodeId("created")),
      ).toBeUndefined();
      expect(unwrap(await getStoreOperation(store, input))).toBeUndefined();
    });

    it("records no-op and history-disabled outcomes without fabricating captured anchors", async () => {
      const history = await context.createHistoryStore(graph);
      const input = request(await captureStoreOperationTarget(history));
      const empty = unwrap(
        await operateStore(history, input, () =>
          Promise.resolve({ read: true }),
        ),
      );
      expect(empty.evidence.receipt.writes.total).toBe(0);
      expect(empty.evidence.receipt.recorded).toBeUndefined();
      expect(await history.recordedNow()).toBeUndefined();
      const live = await context.createStore(graph, { revisionTracking: true });
      const created = unwrap(
        await operateStore(
          live,
          request(await captureStoreOperationTarget(live), "live"),
          applyCreate,
        ),
      );
      expect(created.evidence.receipt.writes.nodes["Item"]).toBe(1);
      expect(created.evidence.receipt.recorded).toBeUndefined();
    });

    it("replays an approved merge before its now-stale revision fence", async () => {
      const store = await context.createHistoryStore(graph);
      const source = unwrap(
        await branch(store, () => context.createIsolatedBackend()),
      );
      try {
        await source.store.nodes.Item.create(
          { name: "created" },
          { id: "created" },
        );
        const plan = unwrap(await planMerge(store, [source]));
        const input: StoreOperationRequest = {
          target: await captureStoreOperationTarget(store),
          idempotencyKey: "merge",
          metadata: {},
          mutation: plan as unknown as JsonValue,
        };
        const applied = unwrap(
          await operateStore(store, input, async (tx) => {
            const report = await applyMergePlanInTransaction(store, tx, plan);
            return { merged: report.merged };
          }),
        );
        await store.nodes.Item.create({ name: "later" });
        const replayed = unwrap(
          await operateStore(store, input, () => {
            throw new Error("stale merge was reapplied");
          }),
        );
        expect(replayed.outcome).toBe("replayed");
        expect(replayed.evidence.receipt).toEqual(applied.evidence.receipt);
      } finally {
        await source.close();
      }
    });
  });
}
