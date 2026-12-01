import { describe, expectTypeOf, it } from "vitest";
import { z } from "zod";

import {
  asEdgeId,
  defineEdge,
  defineGraph,
  defineNode,
  type Edge,
  type EdgeId,
  type Store,
  type TransactionContext,
} from "../src";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string() }),
});
const worksAt = defineEdge("worksAt", {
  schema: z.object({ role: z.string() }),
});
const knows = defineEdge("knows", {
  schema: z.object({}),
});

const graph = defineGraph({
  id: "edge_bulk_upsert_id_types",
  nodes: {
    Person: { type: Person },
    Company: { type: Company },
  },
  edges: {
    worksAt: { type: worksAt, from: [Person], to: [Company] },
    knows: { type: knows, from: [Person], to: [Person] },
  },
});

declare const store: Store<typeof graph>;
declare const tx: TransactionContext<typeof graph>;
declare const plainId: string;

const worksAtId = asEdgeId<typeof worksAt>("edge-1");
const knowsId = asEdgeId<typeof knows>("edge-2");
const personRef = { kind: "Person", id: "p-1" } as const;
const companyRef = { kind: "Company", id: "c-1" } as const;

function assertEdgeBulkUpsertAndBrandedReads(): void {
  const fromStore = store.edges.worksAt.bulkUpsertById([
    {
      id: plainId,
      from: personRef,
      to: companyRef,
      props: { role: "Engineer" },
    },
    {
      id: worksAtId,
      from: personRef,
      to: companyRef,
      props: { role: "Staff" },
    },
  ]);
  expectTypeOf(fromStore).toEqualTypeOf<
    Promise<Edge<typeof worksAt, typeof Person, typeof Company>[]>
  >();

  const fromTx = tx.edges.worksAt.bulkUpsertById([
    {
      id: plainId,
      from: personRef,
      to: companyRef,
      props: { role: "Engineer" },
    },
    {
      id: worksAtId,
      from: personRef,
      to: companyRef,
      props: { role: "Staff" },
    },
  ]);
  expectTypeOf(fromTx).toEqualTypeOf<
    Promise<Edge<typeof worksAt, typeof Person, typeof Company>[]>
  >();

  // Returned edges preserve the branded EdgeId<typeof worksAt>.
  type ReturnedEdge = Awaited<typeof fromStore>[number];
  expectTypeOf<ReturnedEdge["id"]>().toEqualTypeOf<EdgeId<typeof worksAt>>();

  // ID-referencing operations keep branded EdgeId<E> on both Store and TransactionContext.
  // @ts-expect-error getById rejects unbranded string
  void store.edges.worksAt.getById(plainId);
  // @ts-expect-error getByIds rejects unbranded string
  void store.edges.worksAt.getByIds([plainId]);
  // @ts-expect-error update rejects unbranded string
  void store.edges.worksAt.update(plainId, { role: "Principal" });
  // @ts-expect-error delete rejects unbranded string
  void store.edges.worksAt.delete(plainId);
  // @ts-expect-error hardDelete rejects unbranded string
  void store.edges.worksAt.hardDelete(plainId);
  // @ts-expect-error bulkDelete rejects unbranded string
  void store.edges.worksAt.bulkDelete([plainId]);
  // @ts-expect-error bulkHardDelete rejects unbranded string
  void store.edges.worksAt.bulkHardDelete([plainId]);

  // @ts-expect-error tx getById rejects unbranded string
  void tx.edges.worksAt.getById(plainId);
  // @ts-expect-error tx update rejects unbranded string
  void tx.edges.worksAt.update(plainId, { role: "Principal" });
  // @ts-expect-error tx delete rejects unbranded string
  void tx.edges.worksAt.delete(plainId);

  // Wrong-kind branded IDs are still rejected on ID-referencing operations.
  // @ts-expect-error getById rejects EdgeId of another edge kind
  void store.edges.worksAt.getById(knowsId);
  // @ts-expect-error update rejects EdgeId of another edge kind
  void store.edges.worksAt.update(knowsId, { role: "Principal" });
  // @ts-expect-error delete rejects EdgeId of another edge kind
  void store.edges.worksAt.delete(knowsId);
}

describe("edges.*.bulkUpsertById ID types", () => {
  it("accepts plain string and branded IDs while keeping ID-referencing operations branded", () => {
    expectTypeOf(graph).toHaveProperty("id");
    expectTypeOf(assertEdgeBulkUpsertAndBrandedReads).toBeFunction();
  });
});
