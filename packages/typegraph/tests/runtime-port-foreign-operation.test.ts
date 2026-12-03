/** A foreign operation is refused at the Store runtime port before a statement. */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { ConfigurationError } from "../src/errors";
import type * as OperationScopeModule from "../src/store/operation-scope";
import { enterTransactionOperation } from "../src/store/operation-scope";
import { storeRuntime } from "../src/store/runtime-port";
import { gatedBackend } from "./backends/integration/transaction-session-hazards";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "runtime_port_foreign_operation",
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

async function foreignOperationScope(): Promise<typeof OperationScopeModule> {
  vi.resetModules();
  return import("../src/store/operation-scope");
}

function same(firstId: string, secondId: string) {
  return {
    id: "foreign-operation-same",
    relation: "same" as const,
    a: { kind: "Person", id: firstId },
    b: { kind: "Person", id: secondId },
    validFrom: new Date().toISOString(),
  };
}

async function refusal(call: () => Promise<unknown>): Promise<unknown> {
  return call().then(
    () => "succeeded",
    (error: unknown) => error,
  );
}

describe("a port member handed another copy's operation", () => {
  it.each([false, true] as const)(
    "foreign operation refused (history: %s)",
    async (history) => {
      const foreign = await foreignOperationScope();
      expect(foreign.enterTransactionOperation).not.toBe(
        enterTransactionOperation,
      );
      const traced = gatedBackend(createTestBackend(), {});
      const [store] = await createStoreWithSchema(graph, traced.backend, {
        history,
      });
      const first = await store.nodes.Person.create(
        { name: "Ada" },
        { id: "a1" },
      );
      const second = await store.nodes.Person.create(
        { name: "Bea" },
        { id: "b1" },
      );
      const runtime = storeRuntime(store);
      const observed = await store.transaction(async (tx) => {
        const foreignEntry = foreign.enterTransactionOperation(tx);
        const beforeMerge = traced.trace.length;
        const mergeError = await refusal(() =>
          runtime.applyIdentityMergeAtTarget(
            foreignEntry,
            [],
            [same(first.id, second.id)],
          ),
        );
        const mergeCalls = traced.trace.slice(beforeMerge);
        const beforeRead = traced.trace.length;
        const readError = await refusal(() =>
          runtime.identityAssertionsAtTarget(foreignEntry),
        );
        const readCalls = traced.trace.slice(beforeRead);
        const beforeWitness = traced.trace.length;
        await tx.nodes.Person.getById(first.id);
        return {
          mergeError,
          mergeCalls,
          readError,
          readCalls,
          witness: traced.trace.slice(beforeWitness).map((call) => call.member),
        };
      });

      expect(observed.mergeError).toBeInstanceOf(ConfigurationError);
      expect(observed.mergeError).toMatchObject({
        details: { code: "OPERATION_FROM_ANOTHER_COPY" },
      });
      expect(observed.readError).toBeInstanceOf(ConfigurationError);
      expect(observed.readError).toMatchObject({
        details: { code: "OPERATION_FROM_ANOTHER_COPY" },
      });
      expect(observed.mergeCalls).toEqual([]);
      expect(observed.readCalls).toEqual([]);
      expect(observed.witness).toContain("getNode");
      expect(
        await store.identity.areSame(
          { kind: "Person", id: first.id },
          { kind: "Person", id: second.id },
        ),
      ).toBe(false);
    },
  );
});
