/**
 * Sibling root calls of one Store transaction share the transaction's keyed
 * graph write lock, on a backend whose transactions carry no native record:
 * the lock's evidence then names the backend it was taken through, and each
 * root call dispatches through its own write-gateway call layer
 * (`src/backend/transaction-gateway.ts`). The lock a first root call took
 * must serve its sibling, since both are calls of the one session.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { resolveWriteFencePlan } from "../src/backend/capabilities/write-fence";
import { resolveNativeTransactionHandle } from "../src/backend/native-transaction-handle";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";

const SiblingItem = defineNode("SiblingItem", {
  schema: z.object({ label: z.string() }),
});

const dependsOn = defineEdge("dependsOn", { schema: z.object({}) });

// An acyclic edge's create decides under the graph write lock: a root call
// after the first finds the lock held and re-checks the evidence it carries.
const graph = defineGraph({
  id: "gateway_sibling_root_lock",
  nodes: { SiblingItem: { type: SiblingItem } },
  edges: {
    dependsOn: {
      type: dependsOn,
      from: [SiblingItem],
      to: [SiblingItem],
      acyclic: true,
    },
  },
});

type TransactionMember = (
  callback: (transaction: object) => unknown,
  options?: unknown,
) => unknown;

/**
 * `backend` with a hand-written `transaction` member: each transaction it
 * opens reaches the callback as a new object over the bundled one, which no
 * derivation records, so it carries no native record of its own.
 */
function withUnrecordedTransactions(backend: GraphBackend): GraphBackend {
  // Backend members are receiver-free by contract.
  const open = backend.transaction as unknown as TransactionMember;
  return Object.create(backend, {
    transaction: {
      enumerable: true,
      value: (
        callback: (transaction: object) => unknown,
        options?: unknown,
      ): unknown =>
        open(
          (opened: object) => callback(Object.create(opened) as object),
          options,
        ),
    },
  }) as GraphBackend;
}

describe("sibling root calls of one transaction on an unrecorded keyed-fence backend", () => {
  let local: LocalPgliteBackendResult;

  beforeAll(async () => {
    local = await createLocalPgliteBackend({ vector: false });
  });

  afterAll(async () => {
    await local.backend.close();
  });

  it("share the graph write lock the first root call took", async () => {
    const backend = withUnrecordedTransactions(local.backend);
    const plan = resolveWriteFencePlan(local.backend);
    console.log("write fence plan:", plan.kind);
    expect(plan.kind).toBe("lock");
    const unrecorded = await backend.transaction((transaction) =>
      Promise.resolve(resolveNativeTransactionHandle(transaction)),
    );
    expect(unrecorded).toBeUndefined();
    const [store] = await createStoreWithSchema(graph, backend, {
      history: true,
    });

    const written = await store.transaction(async (tx) => {
      const first = await tx.nodes.SiblingItem.create({ label: "first" });
      const second = await tx.nodes.SiblingItem.create({ label: "second" });
      const third = await tx.nodes.SiblingItem.create({ label: "third" });
      await tx.edges.dependsOn.create(first, second, {});
      await tx.edges.dependsOn.create(second, third, {});
      return [first.label, second.label, third.label];
    });

    console.log("labels written by the sibling root calls:", written);
    expect(written).toEqual(["first", "second", "third"]);
    expect(await store.edges.dependsOn.count()).toBe(2);
  });
});
