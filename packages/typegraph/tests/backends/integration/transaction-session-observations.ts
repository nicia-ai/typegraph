import { inspect } from "node:util";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  searchable,
} from "../../../src";
import { registerSavepointlessSession } from "../../../src/backend/session-savepoint";
import { graph, seed } from "../../formal/session-scenarios";
import type { IntegrationTestContext } from "./test-context";

function withTransactionFault(
  backend: GraphBackend,
  memberName: string,
  fault: (arguments_: readonly unknown[]) => void,
  timing: "before" | "after" = "after",
  savepointless = false,
): GraphBackend {
  const transaction: GraphBackend["transaction"] = (callback, options) =>
    backend.transaction((raw) => {
      const decorated = new Proxy(raw, {
        get(target, property, receiver) {
          const member: unknown = Reflect.get(target, property, receiver);
          if (property !== memberName || typeof member !== "function")
            return member;
          return async (...arguments_: readonly unknown[]) => {
            if (timing === "before") fault(arguments_);
            const result: unknown = await Reflect.apply(
              member,
              target,
              arguments_,
            );
            if (timing === "after") fault(arguments_);
            return result;
          };
        },
      });
      if (savepointless) registerSavepointlessSession(decorated);
      return callback(decorated);
    }, options);
  return new Proxy(backend, {
    get(target, property, receiver) {
      if (property === "transaction") return transaction;
      return Reflect.get(target, property, receiver) as unknown;
    },
  });
}

export function registerTransactionSessionObservationTests(
  context: IntegrationTestContext,
): void {
  describe("transaction session observations", () => {
    it("a caught uniqueness refusal leaves the transaction usable", async () => {
      const [store] = await createStoreWithSchema(graph, context.getBackend());
      await seed(store);
      await store.transaction(async (tx) => {
        await expect(
          tx.nodes.Person.create({ email: "p1@x" }, { id: "duplicate" }),
        ).rejects.toMatchObject({ code: "UNIQUENESS_VIOLATION" });
        await tx.nodes.Person.create({ email: "after@x" }, { id: "after" });
      });
      expect(await store.nodes.Person.getById(asNodeId("after"))).toBeDefined();
    });

    it("a caught disjointness refusal leaves the transaction usable", async () => {
      const [store] = await createStoreWithSchema(graph, context.getBackend());
      await seed(store);
      await store.transaction(async (tx) => {
        await tx.nodes.Company.create({ name: "restored" }, { id: "gone" });
        await expect(
          tx.nodes.Person.upsertById("gone", { email: "restored@x" }),
        ).rejects.toMatchObject({ code: "DISJOINT_ERROR" });
        await tx.nodes.Person.create({ email: "after@x" }, { id: "after" });
      });
      expect(await store.nodes.Person.getById(asNodeId("after"))).toBeDefined();
    });

    it("a caught duplicate edge batch leaves no edge behind", async () => {
      const [store] = await createStoreWithSchema(graph, context.getBackend());
      await seed(store);
      await store.transaction(async (tx) => {
        await expect(
          tx.edges.worksAt.bulkCreate([
            {
              id: "duplicate",
              from: { kind: "Person", id: "p1" },
              to: { kind: "Company", id: "k1" },
              props: {},
            },
            {
              id: "duplicate",
              from: { kind: "Person", id: "p2" },
              to: { kind: "Company", id: "k1" },
              props: {},
            },
          ]),
        ).rejects.toBeDefined();
        await tx.nodes.Person.create({ email: "after@x" }, { id: "after" });
      });
      expect(await store.edges.worksAt.count()).toBe(0);
      expect(await store.nodes.Person.getById(asNodeId("after"))).toBeDefined();
    });

    it("a caught node delete reply failure restores the node", async () => {
      const failure = new Error("injected delete reply failure");
      let armed = false;
      let faults = 0;
      const backend = withTransactionFault(
        context.getBackend(),
        "deleteNode",
        () => {
          if (!armed) return;
          faults++;
          throw failure;
        },
      );
      const [store] = await createStoreWithSchema(graph, backend);
      await seed(store);
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.nodes.Person.delete(asNodeId("p1")).catch(
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.Person.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(faults).toBe(1);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(await store.nodes.Person.getById(asNodeId("p1"))).toMatchObject({
        email: "p1@x",
      });
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it("a caught claim release failure restores the node", async () => {
      const failure = new Error("injected claim release failure");
      let armed = false;
      let faults = 0;
      const backend = withTransactionFault(
        context.getBackend(),
        "releaseUniquesByOwner",
        () => {
          if (!armed) return;
          faults++;
          throw failure;
        },
        "before",
      );
      const [store] = await createStoreWithSchema(graph, backend);
      await seed(store);
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.nodes.Person.delete(asNodeId("p1")).catch(
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.Person.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(faults).toBe(1);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(await store.nodes.Person.getById(asNodeId("p1"))).toMatchObject({
        email: "p1@x",
      });
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it.each([false, true] as const)(
      "a caught reopen reply failure %s savepointless",
      async (savepointless) => {
        const failure = new Error("injected reopen reply failure");
        let armed = false;
        let faults = 0;
        const backend = withTransactionFault(
          context.getBackend(),
          "updateNode",
          () => {
            if (!armed) return;
            faults++;
            throw failure;
          },
          "after",
          savepointless,
        );
        const [store] = await createStoreWithSchema(graph, backend);
        await seed(store);
        let caught: unknown;
        let subsequent: unknown;
        let later: unknown;
        const outcome = await store
          .transaction(async (tx) => {
            armed = true;
            try {
              caught = await tx.nodes.Person.upsertById("gone", {
                email: "back@x",
              }).catch((error: unknown) => error);
            } finally {
              armed = false;
            }
            subsequent = await tx.nodes.Person.count().catch(
              (error: unknown) => error,
            );
            later = await tx.nodes.Person.create(
              { email: "after-reopen@x" },
              { id: "after-reopen" },
            ).catch((error: unknown) => error);
          })
          .catch((error: unknown) => error);
        expect(faults).toBe(1);
        expect(caught).toBe(failure);
        const doomed: unknown = expect.objectContaining({
          code: "TRANSACTION_DOOMED",
        });
        const reopened: unknown = expect.objectContaining({
          email: "after-reopen@x",
        });
        expect(subsequent).toEqual(savepointless ? doomed : 2);
        expect(later).toMatchObject(
          savepointless ?
            { code: "TRANSACTION_DOOMED" }
          : { email: "after-reopen@x" },
        );
        expect(
          await store.nodes.Person.getById(asNodeId("gone")),
        ).toBeUndefined();
        expect(outcome).toEqual(savepointless ? doomed : undefined);
        expect(
          await store.nodes.Person.getById(asNodeId("after-reopen")),
        ).toEqual(savepointless ? undefined : reopened);
        await store.nodes.Person.upsertById("gone", { email: "back@x" });
        expect(
          await store.nodes.Person.getById(asNodeId("gone")),
        ).toMatchObject({
          email: "back@x",
        });
      },
    );

    it("a caught fulltext write failure restores the searchable node", async () => {
      const Article = defineNode("Article", {
        schema: z.object({ title: searchable({ language: "english" }) }),
      });
      const searchableGraph = defineGraph({
        id: "public_fulltext_reply_recovery",
        nodes: { Article: { type: Article } },
        edges: {},
      });
      const failure = new Error("injected fulltext reply failure");
      let armed = false;
      let faults = 0;
      const backend = withTransactionFault(
        context.getBackend(),
        "deleteFulltext",
        () => {
          if (!armed) return;
          faults++;
          throw failure;
        },
      );
      const [store] = await createStoreWithSchema(searchableGraph, backend);
      const article = await store.nodes.Article.create({
        title: "Climate report",
      });
      async function matches() {
        return store
          .query()
          .from("Article", "article")
          .whereNode("article", (node) => node.$fulltext.matches("climate", 10))
          .select((row) => row.article)
          .execute();
      }
      expect(await matches()).toHaveLength(1);
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.nodes.Article.delete(article.id).catch(
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.Article.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(faults).toBe(1);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(await store.nodes.Article.getById(article.id)).toMatchObject({
        title: "Climate report",
      });
      expect(await matches()).toHaveLength(1);
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it("a caught identity detach failure restores the assertion and node", async () => {
      const Note = defineNode("Note", {
        schema: z.object({ body: z.string() }),
      });
      const identityGraph = defineGraph({
        id: "public_identity_detach_recovery",
        nodes: { Note: { type: Note } },
        edges: {},
        identity: { sameIdAcrossKinds: "ignore" },
      });
      const failure = new Error("injected identity detach reply failure");
      let armed = false;
      let faults = 0;
      const backend = withTransactionFault(
        context.getBackend(),
        "executeStatement",
        (arguments_) => {
          const statement = inspect(arguments_, {
            depth: 8,
            maxStringLength: Infinity,
          });
          if (
            !armed ||
            !statement.includes("ended_by_kind") ||
            !statement.includes("UPDATE")
          )
            return;
          faults++;
          throw failure;
        },
      );
      const [store] = await createStoreWithSchema(identityGraph, backend);
      const first = await store.nodes.Note.create({ body: "first" });
      const second = await store.nodes.Note.create({ body: "second" });
      const left = { kind: "Note", id: first.id } as const;
      await store.identity.assertSame(left, { kind: "Note", id: second.id });
      const originalAssertions = await store.identity.assertionsOf(left);
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.nodes.Note.delete(first.id).catch(
              (error: unknown) => error,
            );
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.Note.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(faults).toBe(1);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(await store.nodes.Note.getById(first.id)).toMatchObject({
        body: "first",
      });
      expect(await store.identity.assertionsOf(left)).toEqual(
        originalAssertions,
      );
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it("a caught constrained edge cleanup failure restores the edge", async () => {
      const Person = defineNode("Person", {
        schema: z.object({ name: z.string() }),
      });
      const Company = defineNode("Company", {
        schema: z.object({ name: z.string() }),
      });
      const worksAt = defineEdge("worksAt", { schema: z.object({}) });
      const edgeGraph = defineGraph({
        id: "public_edge_cleanup_recovery",
        nodes: { Person: { type: Person }, Company: { type: Company } },
        edges: {
          worksAt: {
            type: worksAt,
            from: [Person],
            to: [Company],
            cardinality: "one",
          },
        },
      });
      const failure = new Error("injected edge cleanup reply failure");
      let armed = false;
      let faults = 0;
      const backend = withTransactionFault(
        context.getBackend(),
        "purgeEdgeClaims",
        () => {
          if (!armed) return;
          faults++;
          throw failure;
        },
      );
      const [store] = await createStoreWithSchema(edgeGraph, backend);
      const person = await store.nodes.Person.create({ name: "person" });
      const company = await store.nodes.Company.create({ name: "company" });
      const edge = await store.edges.worksAt.create(person, company, {});
      let caught: unknown;
      let subsequent: unknown;
      const outcome = await store
        .transaction(async (tx) => {
          armed = true;
          try {
            caught = await tx.edges.worksAt
              .hardDelete(edge.id)
              .catch((error: unknown) => error);
          } finally {
            armed = false;
          }
          subsequent = await tx.nodes.Person.count().catch(
            (error: unknown) => error,
          );
        })
        .catch((error: unknown) => error);
      expect(faults).toBe(1);
      expect(caught).toBe(failure);
      expect(subsequent).toMatchObject({ code: "TRANSACTION_DOOMED" });
      expect(await store.edges.worksAt.getById(edge.id)).toMatchObject({
        id: edge.id,
      });
      expect(outcome).toMatchObject({ code: "TRANSACTION_DOOMED" });
    });

    it("a validation refusal leaves sibling writes available", async () => {
      const [store] = await createStoreWithSchema(graph, context.getBackend());
      const outcome = await store.transaction(async (tx) => {
        const refusal = tx.nodes.Person.create({ email: 0 as never }).catch(
          (error: unknown) => error,
        );
        await Promise.all([
          tx.nodes.Company.create({ name: "first" }, { id: "first" }),
          tx.nodes.Company.create({ name: "second" }, { id: "second" }),
        ]);
        return refusal;
      });
      expect(outcome).toMatchObject({ name: "ValidationError" });
      expect(
        await store.nodes.Company.getById(asNodeId("first")),
      ).toBeDefined();
      expect(
        await store.nodes.Company.getById(asNodeId("second")),
      ).toBeDefined();
    });

    it("a transactionless constrained delete refuses before writing", async () => {
      const root = context.getBackend();
      const [seedStore] = await createStoreWithSchema(graph, root);
      await seed(seedStore);
      const writes: string[] = [];
      const backend = new Proxy(root, {
        get(target, property, receiver) {
          if (property === "capabilities")
            return {
              ...target.capabilities,
              execution: {
                ...target.capabilities.execution,
                interactiveTransactions: false,
              },
            };
          if (property === "deleteNode")
            return async (
              params: Parameters<GraphBackend["deleteNode"]>[0],
            ) => {
              writes.push(params.id);
              return target.deleteNode(params);
            };
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
      const store = createStore(graph, backend);
      await expect(
        store.nodes.Person.delete(asNodeId("p1")),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_BACKEND_CAPABILITY",
      });
      expect(writes).toEqual([]);
      expect(
        await seedStore.nodes.Person.getById(asNodeId("p1")),
      ).toBeDefined();
    });

    it.each(["root", "transaction"] as const)(
      "a batch delete refuses before dispatch when the %s lacks statement execution",
      async (scope) => {
        const root = context.getBackend();
        const [seedStore] = await createStoreWithSchema(graph, root);
        await seed(seedStore);
        const writes: string[] = [];
        const backend = new Proxy(root, {
          get(target, property, receiver) {
            if (property === "executeStatement" && scope === "root") return;
            if (property === "transaction") {
              const transaction: GraphBackend["transaction"] = (
                callback,
                options,
              ) =>
                target.transaction(
                  (raw) =>
                    callback(
                      new Proxy(raw, {
                        get(
                          transactionTarget,
                          transactionProperty,
                          transactionReceiver,
                        ) {
                          if (transactionProperty === "executeStatement")
                            return;
                          if (
                            transactionProperty === "hardDeleteNode" ||
                            transactionProperty === "hardDeleteNodesBatch"
                          )
                            return (...arguments_: readonly unknown[]) => {
                              writes.push(transactionProperty);
                              const member: unknown = Reflect.get(
                                transactionTarget,
                                transactionProperty,
                                transactionReceiver,
                              );
                              return Reflect.apply(
                                member as (...args: unknown[]) => unknown,
                                transactionTarget,
                                arguments_,
                              );
                            };
                          return Reflect.get(
                            transactionTarget,
                            transactionProperty,
                            transactionReceiver,
                          ) as unknown;
                        },
                      }),
                    ),
                  options,
                );
              return transaction;
            }
            return Reflect.get(target, property, receiver) as unknown;
          },
        });
        const store = createStore(graph, backend);
        const refusal = await store.transaction((tx) =>
          tx.nodes.Person.bulkHardDelete([
            asNodeId("p1"),
            asNodeId("p2"),
          ]).catch((error: unknown) => error),
        );
        const expectedCode =
          scope === "root" ?
            "UNSUPPORTED_BACKEND_CAPABILITY"
          : "CONFIGURATION_ERROR";
        expect(refusal).toMatchObject({ code: expectedCode });
        expect(writes).toEqual([]);
        expect(
          await seedStore.nodes.Person.getById(asNodeId("p1")),
        ).toBeDefined();
        expect(
          await seedStore.nodes.Person.getById(asNodeId("p2")),
        ).toBeDefined();
      },
    );

    it("a transactionless batch delete refuses before writing", async () => {
      const root = context.getBackend();
      const [seedStore] = await createStoreWithSchema(graph, root);
      await seed(seedStore);
      const writes: string[] = [];
      const backend = new Proxy(root, {
        get(target, property, receiver) {
          if (property === "capabilities")
            return {
              ...target.capabilities,
              execution: {
                ...target.capabilities.execution,
                interactiveTransactions: false,
              },
            };
          if (
            property === "hardDeleteNode" ||
            property === "hardDeleteNodesBatch"
          ) {
            const member: unknown = Reflect.get(target, property, receiver);
            return (...arguments_: readonly unknown[]) => {
              writes.push(property);
              return Reflect.apply(
                member as (...args: unknown[]) => unknown,
                target,
                arguments_,
              );
            };
          }
          return Reflect.get(target, property, receiver) as unknown;
        },
      });
      const store = createStore(graph, backend);
      await expect(
        store.nodes.Person.bulkHardDelete([asNodeId("p1"), asNodeId("p2")]),
      ).rejects.toMatchObject({ code: "UNSUPPORTED_BACKEND_CAPABILITY" });
      expect(writes).toEqual([]);
      expect(
        await seedStore.nodes.Person.getById(asNodeId("p1")),
      ).toBeDefined();
      expect(
        await seedStore.nodes.Person.getById(asNodeId("p2")),
      ).toBeDefined();
    });
  });
}
