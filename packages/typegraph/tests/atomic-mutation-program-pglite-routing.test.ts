import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  hasAtomicMutationProgramRegistration,
  isBundledAtomicMutationPrograms,
  reachableAtomicMutationProgramVariants,
  registerAtomicMutationPrograms,
  replaceRegisteredAtomicMutationPrograms,
  resolveAtomicMutationPrograms,
  withAtomicMutationProgramDispatchObserver,
} from "../src/backend/capabilities/atomic-mutation-program";
import {
  isBundledAtomicSqlProgram,
  replaceRegisteredAtomicSqlProgram,
  resolveRegisteredAtomicSqlBatchExecutor,
} from "../src/backend/capabilities/atomic-sql-program";
import { deriveBackend } from "../src/backend/derive-backend";
import {
  type AnyPgDatabase,
  getPinnedPostgresTransactionClient,
} from "../src/backend/drizzle/execution/postgres-execution";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { resolveBoundTransactionHandle } from "../src/backend/native-transaction-handle";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { admitDispatch } from "../src/backend/transaction-gate";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import { EndpointNotFoundError, TransactionDoomedError } from "../src/errors";
import { createStoreWithSchema, createVerifiedStore } from "../src/store";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  exitCall,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), score: z.number() }),
});
const relates = defineEdge("relates", {
  schema: z.object({ label: z.string() }),
});
const durableRelates = defineEdge("durableRelates", {
  schema: z.object({ label: z.string() }),
});
const graph = defineGraph({
  id: "atomic-mutation-program-pglite-routing",
  nodes: { Person: { type: Person, onDelete: "restrict" } },
  edges: {
    relates: { type: relates, from: [Person], to: [Person] },
    durableRelates: {
      type: durableRelates,
      from: [Person],
      to: [Person],
      matchIdentity: { name: "label", fields: ["label"] },
    },
  },
});

describe("interactive PostgreSQL atomic mutation routing", () => {
  it("retains an unowned rejection recorded while a real PGlite atomic program runs", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    let enterProgram: (() => void) | undefined;
    let resumeProgram: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      enterProgram = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      resumeProgram = resolve;
    });
    let intercepted = 0;
    const backend = createPostgresBackend(local.db, { vector: false });
    const failure = Object.assign(new Error("unowned program rejection"), {
      code: "23505",
    });
    try {
      const result = await backend
        .transaction(async (raw) => {
          const handle = resolveBoundTransactionHandle(raw) as AnyPgDatabase;
          const client = getPinnedPostgresTransactionClient(handle) as
            typeof local.client | undefined;
          expect(client).toBeDefined();
          if (client === undefined)
            throw new Error("Missing pinned PGlite client");
          const query = client.query.bind(client);
          client.query = ((
            sqlText: string,
            params?: unknown[],
            options?: never,
          ) => {
            if (sqlText === "SELECT 42") {
              intercepted += 1;
              enterProgram?.();
              return resume.then(() => query(sqlText, params, options));
            }
            return query(sqlText, params, options);
          }) as typeof client.query;
          const batch = requireDefined(
            resolveRegisteredAtomicSqlBatchExecutor(raw),
          );
          const program = batch([{ sql: "SELECT 42", params: [] }]);
          await entered;
          admitDispatch(
            resolveNativeTransactionState(raw),
            "read",
            false,
            undefined,
            undefined,
            {
              status: "rejected",
              error: failure,
            },
          );
          resumeProgram?.();
          await program;
        })
        .then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      expect(intercepted).toBe(1);
      expect(result).toBeInstanceOf(TransactionDoomedError);
      expect((result as TransactionDoomedError).cause).toBe(failure);
    } finally {
      resumeProgram?.();
      await local.backend.close();
    }
  });
  it("reserves each owner immediately and snapshots its limits before deferred resolution", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    try {
      await backend.transaction((raw) => {
        const original = requireDefined(resolveAtomicMutationPrograms(raw));
        const mutate = requireDefined(original.mutateNodes);
        const limit = mutate.maxEntries;
        const session = openTransactionSession(raw);
        const definitions = vi.spyOn(Object, "defineProperty");
        const groups = vi.spyOn(Object, "defineProperties");
        const copies = () =>
          definitions.mock.calls.filter(([, key]) => key === "maxEntries")
            .length +
          groups.mock.calls.filter(([, descriptors]) =>
            Object.hasOwn(descriptors, "maxEntries"),
          ).length;
        const first = enterCall(enterOperation(session));
        try {
          expect(hasAtomicMutationProgramRegistration(first.backend)).toBe(
            true,
          );
          expect(isBundledAtomicMutationPrograms(first.backend)).toBe(true);
          expect(() =>
            registerAtomicMutationPrograms(first.backend, original),
          ).toThrow(/already registered/u);
          expect(
            resolveAtomicMutationPrograms(deriveBackend(first.backend, {})),
          ).toBeUndefined();
          expect(copies()).toBe(0);
          // A write to the raw executor must not change a previously bound
          // view. A later binding must validate the value it sees now.
          expect(Reflect.set(mutate, "maxEntries", -1)).toBe(true);
          expect(() => enterCall(enterOperation(session))).toThrow(
            /maxEntries/u,
          );
          const profile = requireDefined(
            resolveAtomicMutationPrograms(first.backend),
          );
          expect(profile.mutateNodes?.maxEntries).toBe(limit);
          expect(Object.isFrozen(profile)).toBe(true);
          const after = copies();
          expect(after).toBeGreaterThan(0);
          expect(resolveAtomicMutationPrograms(first.backend)).toBe(profile);
          expect(copies()).toBe(after);
          Reflect.set(mutate, "maxEntries", limit + 1);
          const second = enterCall(enterOperation(session));
          try {
            const other = requireDefined(
              resolveAtomicMutationPrograms(second.backend),
            );
            expect(other.mutateNodes?.maxEntries).toBe(limit + 1);
            expect(other.mutateNodes).not.toBe(profile.mutateNodes);
            expect(profile.mutateNodes?.maxEntries).toBe(limit);
          } finally {
            exitCall(second);
          }
        } finally {
          groups.mockRestore();
          definitions.mockRestore();
          Reflect.set(mutate, "maxEntries", limit);
          exitCall(first);
        }
        return Promise.resolve();
      });
    } finally {
      await local.backend.close();
    }
  });

  it("reuses program metadata layout while preserving each session's values", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    const rawFunctions = new Set<unknown>();
    const descriptors = vi.spyOn(Object, "getOwnPropertyDescriptors");
    const entries = vi.spyOn(Object, "entries");
    const readsByTransaction: number[] = [];
    const entriesByTransaction: number[] = [];
    try {
      for (const transactionIndex of [0, 1]) {
        await backend.transaction((raw) => {
          const rawProfile = requireDefined(resolveAtomicMutationPrograms(raw));
          for (const fn of Object.values(rawProfile)) rawFunctions.add(fn);
          const gated = enterOperation(openTransactionSession(raw)).backend;
          const gatedProfile = requireDefined(
            resolveAtomicMutationPrograms(gated),
          );
          expect(gatedProfile).not.toBe(rawProfile);
          expect(gatedProfile.replaceNodes?.maxEntries).toBe(
            rawProfile.replaceNodes?.maxEntries,
          );
          expect(gatedProfile.mutateNodes?.maxEntries).toBe(
            rawProfile.mutateNodes?.maxEntries,
          );
          expect(gatedProfile.mutateEdges?.maxEntries).toBe(
            rawProfile.mutateEdges?.maxEntries,
          );
          entriesByTransaction[transactionIndex] = entries.mock.calls.filter(
            ([value]) => value === rawProfile,
          ).length;
          return Promise.resolve();
        });
        const reads = descriptors.mock.calls.filter(([value]) =>
          rawFunctions.has(value),
        );
        readsByTransaction[transactionIndex] = reads.length;
      }
      expect(readsByTransaction[0]).toBeGreaterThan(0);
      expect(readsByTransaction[1]).toBe(readsByTransaction[0]);
      expect(entriesByTransaction[0]).toBeGreaterThan(0);
      expect(entriesByTransaction[1]).toBe(0);
    } finally {
      entries.mockRestore();
      descriptors.mockRestore();
      await local.backend.close();
    }
  });

  it("checks each session's bundled registrations after the shape is cached", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    try {
      await backend.transaction((raw) => {
        enterOperation(openTransactionSession(raw));
        return Promise.resolve();
      });
      for (const unbundled of ["mutation", "sql"] as const) {
        await backend.transaction((raw) => {
          if (unbundled === "mutation") {
            replaceRegisteredAtomicMutationPrograms(
              raw,
              requireDefined(resolveAtomicMutationPrograms(raw)),
              false,
            );
          } else {
            replaceRegisteredAtomicSqlProgram(
              raw,
              requireDefined(resolveRegisteredAtomicSqlBatchExecutor(raw)),
              false,
            );
          }
          const gated = enterOperation(openTransactionSession(raw)).backend;
          expect(isBundledAtomicMutationPrograms(gated)).toBe(
            unbundled !== "mutation",
          );
          expect(isBundledAtomicSqlProgram(gated)).toBe(unbundled !== "sql");
          return Promise.resolve();
        });
      }
    } finally {
      await local.backend.close();
    }
  });

  it("dispatches every reachable family variant on a real engine", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const profile = requireDefined(resolveAtomicMutationPrograms(backend));
      expect(
        reachableAtomicMutationProgramVariants(
          profile,
          backend.capabilities.execution,
        ),
      ).toEqual([
        "createNodes",
        "replaceNodes",
        "createEdges",
        "deleteNodes",
        "deleteEdges",
        "updateNodes",
        "updateEdges",
        "mutateEdges.durableConvergence",
      ]);

      const seeded = await store.nodes.Person.bulkCreate([
        { id: "from", props: { name: "From", score: 1 } },
        { id: "to", props: { name: "To", score: 2 } },
        { id: "update-node", props: { name: "Update", score: 3 } },
        { id: "mutate-node", props: { name: "Mutate", score: 4 } },
        { id: "delete-node", props: { name: "Delete", score: 5 } },
      ]);
      const from = requireDefined(seeded[0]);
      const to = requireDefined(seeded[1]);
      await store.edges.relates.bulkCreate([
        {
          id: "update-edge",
          from,
          to,
          props: { label: "Update" },
        },
        {
          id: "mutate-edge",
          from,
          to,
          props: { label: "Mutate" },
        },
        {
          id: "delete-edge",
          from,
          to,
          props: { label: "Delete" },
        },
      ]);

      const dispatched: string[] = [];
      await withAtomicMutationProgramDispatchObserver(
        backend,
        (variant) => {
          dispatched.push(variant);
        },
        async () => {
          await store.nodes.Person.bulkCreate([
            { id: "created-node-a", props: { name: "A", score: 10 } },
            { id: "created-node-b", props: { name: "B", score: 11 } },
          ]);
          await store.nodes.Person.bulkReplaceById([
            {
              id: "created-node-a",
              props: { name: "Replaced A", score: 12 },
            },
          ]);
          await store.edges.relates.bulkCreate([
            {
              id: "created-edge-a",
              from,
              to,
              props: { label: "A" },
            },
            {
              id: "created-edge-b",
              from: to,
              to: from,
              props: { label: "B" },
            },
          ]);
          await store.nodes.Person.update("update-node" as never, {
            name: "Updated",
            score: 20,
          });
          await store.edges.relates.update("update-edge" as never, {
            label: "Updated",
          });
          await store.edges.durableRelates.bulkGetOrCreateByEndpoints([
            { from, to, props: { label: "Durable" } },
          ]);
          await store.edges.relates.bulkDelete(["delete-edge" as never]);
          await store.nodes.Person.bulkDelete(["delete-node" as never]);
        },
      );

      expect(dispatched).toEqual([
        "createNodes",
        "replaceNodes",
        "createEdges",
        "updateNodes",
        "updateEdges",
        "mutateEdges.durableConvergence",
        "deleteEdges",
        "deleteNodes",
      ]);
      await expect(
        store.nodes.Person.getById("update-node" as never),
      ).resolves.toMatchObject({ name: "Updated", score: 20 });
      await expect(
        store.edges.relates.getById("update-edge" as never),
      ).resolves.toMatchObject({ label: "Updated" });
      await expect(
        store.nodes.Person.getById("delete-node" as never),
      ).resolves.toBeUndefined();
    } finally {
      await local.backend.close();
    }
  });

  it("rebinds mixed resolved sets to their exact collection transaction", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    try {
      const [seedStore] = await createStoreWithSchema(graph, backend);
      const [from, to, existingNode] = await seedStore.nodes.Person.bulkCreate([
        { id: "session-from", props: { name: "From", score: 1 } },
        { id: "session-to", props: { name: "To", score: 2 } },
        { id: "session-node", props: { name: "Existing", score: 3 } },
      ]);
      const existingEdge = await seedStore.edges.relates.create(
        requireDefined(from),
        requireDefined(to),
        { label: "Existing" },
        { id: "session-edge" },
      );

      const dispatched: string[] = [];
      const observedBackend = deriveBackend(backend, {
        transaction: (fn, options) =>
          backend.transaction(async (transactionBackend) => {
            expect(transactionBackend.capabilities.execution.atomicBatch).toBe(
              "session",
            );
            expect("executeRaw" in transactionBackend).toBe(false);
            expect(Object.hasOwn(transactionBackend, "executeRaw")).toBe(false);
            const sessionProfile = requireDefined(
              resolveAtomicMutationPrograms(transactionBackend),
            );
            expect(Object.keys(sessionProfile)).toEqual([
              "replaceNodes",
              "mutateNodes",
              "mutateEdges",
            ]);
            expect(
              sessionProfile.mutateEdges?.maxEntries.durableConvergence,
            ).toBe(0);
            expect(
              reachableAtomicMutationProgramVariants(
                sessionProfile,
                transactionBackend.capabilities.execution,
              ),
            ).toEqual([
              "replaceNodes",
              "mutateNodes",
              "mutateEdges.resolvedSet",
            ]);
            const ordinaryWrapper = deriveBackend(transactionBackend, {});
            expect(ordinaryWrapper.capabilities.execution.atomicBatch).toBe(
              "none",
            );
            expect(
              resolveAtomicMutationPrograms(ordinaryWrapper),
            ).toBeUndefined();
            return withAtomicMutationProgramDispatchObserver(
              transactionBackend,
              (variant) => {
                dispatched.push(variant);
              },
              () => fn(transactionBackend),
            );
          }, options),
      });
      const [store] = await createVerifiedStore(graph, observedBackend);

      await store.nodes.Person.bulkUpsertById([
        { id: "session-new-node", props: { name: "New", score: 4 } },
        {
          id: requireDefined(existingNode).id,
          props: { name: "Updated", score: 5 },
        },
      ]);
      await store.edges.relates.bulkUpsertById([
        {
          id: existingEdge.id,
          from: requireDefined(from),
          to: requireDefined(to),
          props: { label: "Updated" },
        },
        {
          id: "session-new-edge",
          from: requireDefined(to),
          to: requireDefined(from),
          props: { label: "New" },
        },
      ]);
      expect(dispatched).toEqual(["mutateNodes", "mutateEdges.resolvedSet"]);

      dispatched.length = 0;
      await store.transaction(async (tx) => {
        await tx.nodes.Person.bulkUpsertById([
          {
            id: "caller-session-new",
            props: { name: "Caller new", score: 6 },
          },
          {
            id: requireDefined(existingNode).id,
            props: { name: "Caller updated", score: 7 },
          },
        ]);
        await tx.nodes.Person.bulkReplaceById([
          {
            id: "caller-session-replace",
            props: { name: "Caller replaced", score: 8 },
          },
        ]);
      });
      expect(dispatched).toEqual(["mutateNodes", "replaceNodes"]);

      dispatched.length = 0;
      const repeated = await store.nodes.Person.bulkUpsertById([
        { id: "session-repeated", props: { name: "First", score: 8 } },
        { id: "session-repeated", props: { name: "Second", score: 9 } },
      ]);
      expect(dispatched).toEqual([]);
      expect(dispatched).not.toContain("mutateNodes");
      expect(repeated.map((node) => [node.name, node.score])).toEqual([
        ["First", 8],
        ["Second", 9],
      ]);
    } finally {
      await local.backend.close();
    }
  });

  it("restores the session after a program refusal so diagnosis stays typed", async () => {
    const local = await createLocalPgliteBackend({ vector: false });
    const backend = createPostgresBackend(local.db, { vector: false });
    try {
      const [store] = await createStoreWithSchema(graph, backend);
      const [from, to] = await store.nodes.Person.bulkCreate([
        { id: "refusal-from", props: { name: "From", score: 1 } },
        { id: "refusal-to", props: { name: "To", score: 2 } },
      ]);
      const existing = await store.edges.relates.create(
        requireDefined(from),
        requireDefined(to),
        { label: "Before" },
        { id: "refusal-existing" },
      );

      await expect(
        store.edges.relates.bulkUpsertById([
          {
            id: existing.id,
            from: requireDefined(from),
            to: requireDefined(to),
            props: { label: "Must roll back" },
          },
          {
            id: "refusal-new",
            from: requireDefined(from),
            to: { kind: Person.kind, id: "missing-endpoint" },
            props: { label: "Invalid" },
          },
        ]),
      ).rejects.toBeInstanceOf(EndpointNotFoundError);

      await expect(
        store.edges.relates.getById(existing.id),
      ).resolves.toMatchObject({ label: "Before" });
      await expect(
        store.edges.relates.getById("refusal-new" as never),
      ).resolves.toBeUndefined();
    } finally {
      await local.backend.close();
    }
  });
});
