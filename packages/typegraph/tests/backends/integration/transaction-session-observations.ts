import { describe, expect, it } from "vitest";

import { asNodeId, createStoreWithSchema } from "../../../src";
import { graph, seed } from "../../formal/session-scenarios";
import type { IntegrationTestContext } from "./test-context";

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
  });
}
