import { sql } from "drizzle-orm";
import { conform, type Observation } from "everystate";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { bundledAdoptionKind } from "../../../src/backend/bundled-member-trust";
import { resolveAtomicMutationPrograms } from "../../../src/backend/capabilities/atomic-mutation-program";
import { executeAuthoritativeGraphCommand } from "../../../src/backend/command-contract";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { createPostgresTransactionBackend } from "../../../src/backend/postgres";
import { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import { unwrapTransactionGate } from "../../../src/backend/transaction-gate";
import type { NodeCreateCommand } from "../../../src/backend/types";
import {
  TransactionClosedError,
  TransactionDoomedError,
} from "../../../src/errors";
import {
  enterCall,
  enterTransactionOperation,
  exitCall,
} from "../../../src/store/operation-scope";
import { requireDefined } from "../../../src/utils/presence";
import { adoptionLifetimeModel } from "../../formal/adoption-lifetime-model";
import {
  recordPgliteDriver,
  type WriteShapeEvent,
} from "../../helpers/write-shape-recorder";

const Item = defineNode("Item", { schema: z.object({ value: z.number() }) });
const graph = defineGraph({
  id: "pglite_private_adoption",
  nodes: { Item: { type: Item } },
  edges: {},
});

const createCommand: NodeCreateCommand = {
  kind: "node.create",
  plan: {
    entity: "node",
    params: {
      graphId: graph.id,
      kind: "Item",
      id: "command",
      props: { value: 1 },
    },
    idGenerated: false,
    mode: { kind: "ordinary" },
    claims: [],
    projections: [],
  },
};

it("attaches the Store gate in place only for the original root adopter", async () => {
  const { backend, client, db } = await createLocalPgliteBackend({
    vector: false,
  });
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    const decorateAdoption = vi.fn(backend.adoptTransaction);
    const decoratedStore = createAdapterStore(
      graph,
      deriveBackend(backend, { adoptTransaction: decorateAdoption }),
    );

    const events: WriteShapeEvent[] = [];
    recordPgliteDriver(
      client,
      (event) => events.push(event),
      (): undefined => {
        // Record sends without injecting failures.
      },
    );
    const adoptSchema = requireDefined(backend.adoptSchemaWriteTransaction);
    const endedNative = await db.transaction(async (native) => {
      const tx = store.withTransaction(native);
      const entry = enterTransactionOperation(tx);
      expect(bundledAdoptionKind(entry.backend)).toBe("in-place");

      // This command declines before sending SQL. Its own hold must still
      // refuse schema-write adoption on the same handle until it settles.
      const before = events.length;
      const declined = executeAuthoritativeGraphCommand(
        entry.backend.commands,
        {
          ...createCommand,
          plan: {
            ...createCommand.plan,
            mode: {
              kind: "schema-fenced",
              schemaFence: { graphId: graph.id, expectedVersion: 1 },
            },
            claims: [
              {
                axis: "value",
                constraintName: "value",
                key: "1",
                placement: "pre-insert",
                verdict: {
                  kind: "uniqueness",
                  probeAxes: [],
                  fields: ["value"],
                },
              },
            ],
          },
        },
      );
      await Promise.all([
        expect(declined).resolves.toMatchObject({ outcome: "unsupported" }),
        expect(
          adoptSchema(native, graph.id, { waitBudgetMs: 1000 }),
        ).rejects.toMatchObject({
          code: "TRANSACTION_CALL_REFUSED",
          details: { reason: "siblings-in-flight" },
        }),
      ]);
      expect(events.slice(before)).toEqual([]);

      enterCall(entry);
      try {
        expect(entry.backend.capabilities.execution.atomicBatch).toBe(
          "session",
        );
        const profile = requireDefined(
          resolveAtomicMutationPrograms(entry.backend),
        );
        expect(profile.mutateEdges).toBeTypeOf("function");
        expect(profile.mutateNodes).toBeTypeOf("function");
        expect(profile.replaceNodes).toBeTypeOf("function");
        await expect(
          executeAuthoritativeGraphCommand(
            entry.backend.commands,
            createCommand,
          ),
        ).resolves.toMatchObject({ outcome: "created" });
      } finally {
        exitCall(entry);
      }

      await tx.nodes.Item.create({ value: 2 }, { id: "collection" });
      const direct = backend.adoptTransaction(native);
      expect(bundledAdoptionKind(direct)).toBe("derived");
      await expect(
        direct.getNode(graph.id, "Item", "collection"),
      ).resolves.toMatchObject({ props: { value: 2 } });

      const decorated = enterTransactionOperation(
        decoratedStore.withTransaction(native),
      ).backend;
      expect(decorateAdoption).toHaveBeenCalledExactlyOnceWith(native);
      expect(bundledAdoptionKind(unwrapTransactionGate(decorated))).toBe(
        "derived",
      );
      await expect(
        decorated.getNode(graph.id, "Item", "command"),
      ).resolves.toMatchObject({ props: { value: 1 } });

      const scopedStore = createAdapterStore(
        graph,
        createPostgresTransactionBackend(native, { vector: false }),
      );
      const scoped = enterTransactionOperation(
        scopedStore.withTransaction(native),
      ).backend;
      expect(bundledAdoptionKind(unwrapTransactionGate(scoped))).toBe(
        "derived",
      );
      const { result: lateRead } = await store.withRecordedTransaction(
        native,
        (recorded) => Promise.resolve(recorded.backend.getNode),
      );
      const beforeLateRead = events.length;
      await expect(
        lateRead(graph.id, "Item", "command"),
      ).rejects.toBeInstanceOf(TransactionClosedError);
      expect(events.slice(beforeLateRead)).toEqual([]);
      return native;
    });

    await db.transaction(() => {
      const before = events.length;
      expect(() => store.withTransaction(endedNative)).toThrow(
        TransactionClosedError,
      );
      expect(events.slice(before)).toEqual([]);
      return Promise.resolve();
    });

    await expect(
      backend.getNode(graph.id, "Item", "command"),
    ).resolves.toMatchObject({ props: { value: 1 } });
    await expect(
      backend.getNode(graph.id, "Item", "collection"),
    ).resolves.toMatchObject({ props: { value: 2 } });
  } finally {
    await backend.close();
  }
});

it.each(["commit", "rollback"])(
  "refuses retained PGlite bindings before dispatch after %s",
  async (outcome) => {
    const { backend, client, db } = await createLocalPgliteBackend({
      vector: false,
    });
    try {
      const [store] = await createAdapterStoreWithSchema(graph, backend);
      const events: WriteShapeEvent[] = [];
      recordPgliteDriver(
        client,
        (event) => events.push(event),
        (): undefined => {
          // Observe the pinned transaction client's query boundary.
        },
      );
      const rollback = new Error("roll back the caller's transaction");
      const frameTrace: Observation[] = [];
      const reads: (() => Promise<unknown>)[] = [];
      const frame = db.transaction(async (native) => {
        frameTrace.push({ action: "Begin" });
        const tx = store.withTransaction(native);
        const direct = backend.adoptTransaction(native);
        const detached = tx.backend.getNode;
        const scoped = createPostgresTransactionBackend(native, {
          vector: false,
        });
        reads.push(
          () => detached(graph.id, "Item", "absent"),
          () => direct.getNode(graph.id, "Item", "absent"),
          () => scoped.getNode(graph.id, "Item", "absent"),
          () => tx.nodes.Item.find(),
        );
        for (const read of reads) await read();
        if (outcome === "rollback") throw rollback;
      });
      const settled = await frame.catch((error: unknown) => error);
      expect(settled).toBe(outcome === "rollback" ? rollback : undefined);
      frameTrace.push({ action: "End" });
      expect(events.length).toBeGreaterThanOrEqual(reads.length);
      await db.transaction(async () => {
        frameTrace.push({ action: "Replace" });
        for (const read of reads) {
          const before = events.length;
          const error = await Promise.resolve()
            .then(read)
            .catch((error_: unknown) => error_);
          const trace: Observation[] = [...frameTrace];
          if (events.length > before) trace.push({ action: "Use" });
          trace.push({ action: "Report", params: [!(error instanceof Error)] });
          expect(conform({ ...adoptionLifetimeModel, trace })).toMatchObject({
            status: "conforms",
            matched: trace.length,
          });
          expect(error).toBeInstanceOf(TransactionClosedError);
        }
      });
    } finally {
      await backend.close();
    }
  },
);

it("preserves a known PGlite abort without sending SQL after rollback", async () => {
  const { backend, client, db } = await createLocalPgliteBackend({
    vector: false,
  });
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend);
    const events: WriteShapeEvent[] = [];
    recordPgliteDriver(
      client,
      (event) => events.push(event),
      (): undefined => {
        // Observe every attempt on the pinned client.
      },
    );
    const rollback = new Error("rollback after abort");
    const reads: (() => Promise<unknown>)[] = [];
    let failure: unknown;
    const frame = db.transaction(async (native) => {
      const tx = store.withTransaction(native);
      const detached = tx.backend.getNode;
      reads.push(
        () => detached(graph.id, "Item", "absent"),
        () => tx.nodes.Item.find(),
      );
      // The caller aborts the engine. The Store first observes the abort
      // through its own read and must preserve that failure for later calls.
      await expect(native.execute(sql`SELECT 1 / 0`)).rejects.toMatchObject({
        cause: { code: "22012" },
      });
      failure = await detached(graph.id, "Item", "absent").catch(
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ cause: { code: "25P02" } });
      throw rollback;
    });
    await expect(frame).rejects.toBe(rollback);
    expect(events.length).toBeGreaterThanOrEqual(2);
    const before = events.length;
    for (const read of reads) {
      const error = await Promise.resolve()
        .then(read)
        .catch((error_: unknown) => error_);
      expect(error).toBeInstanceOf(TransactionDoomedError);
      expect(error).toHaveProperty("cause", failure);
    }
    expect(events.slice(before)).toEqual([]);
  } finally {
    await backend.close();
  }
});
