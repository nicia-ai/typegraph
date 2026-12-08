import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import type * as KernelBindingModule from "../src/store/kernel-binding";
import type { Operation, OperationBackend } from "../src/store/operation-scope";
import {
  operationEffectMarks,
  operationSession,
  sessionBackendForNarrowing,
} from "../src/store/operation-scope";
import type * as RecordedCaptureGuardsModule from "../src/store/recorded-capture/guards";
import { createTestBackend } from "./test-utils";

const observed = vi.hoisted(() => ({
  openers: [] as Operation[],
  captureTargets: [] as Readonly<{
    target: OperationBackend;
    gateway: OperationBackend;
  }>[],
}));

vi.mock("../src/store/kernel-binding", async (importOriginal) => {
  const actual = await importOriginal<typeof KernelBindingModule>();
  return {
    ...actual,
    withDirectSession: <T>(
      transaction: Parameters<typeof actual.withDirectSession>[0],
      run: (operation: Operation) => Promise<T>,
    ) =>
      actual.withDirectSession(transaction, async (operation) => {
        observed.openers.push(operation);
        return run(operation);
      }),
  };
});

vi.mock("../src/store/recorded-capture/guards", async (importOriginal) => {
  const actual = await importOriginal<typeof RecordedCaptureGuardsModule>();
  return {
    ...actual,
    requireCaptureStatements: (target: OperationBackend) => {
      const opener = observed.openers.at(-1);
      if (opener !== undefined) {
        observed.captureTargets.push({
          target,
          gateway: sessionBackendForNarrowing(operationSession(opener)),
        });
      }
      actual.requireCaptureStatements(target);
    },
  };
});

describe("recorded transaction capture gateway", () => {
  it("routes later write and hard-delete capture hooks through the session gateway", async () => {
    const Person = defineNode("Person", {
      schema: z.object({ name: z.string() }),
    });
    const knows = defineEdge("knows", {
      schema: z.object({ since: z.string() }),
    });
    const graph = defineGraph({
      id: "capture_gateway",
      nodes: { Person: { type: Person, onDelete: "cascade" } },
      edges: { knows: { type: knows, from: [Person], to: [Person] } },
    });
    const [store] = await createStoreWithSchema(graph, createTestBackend(), {
      history: true,
    });
    const person = await store.nodes.Person.create(
      { name: "Person" },
      { id: "person" },
    );
    const peer = await store.nodes.Person.create(
      { name: "Peer" },
      { id: "peer" },
    );
    await store.edges.knows.create(person, peer, { since: "now" });
    observed.openers.length = 0;
    observed.captureTargets.length = 0;

    await store.transaction(async (tx) => {
      const opener = observed.openers.at(-1);
      if (opener === undefined) throw new Error("no direct-session opener");
      const before = operationEffectMarks(opener);
      await tx.nodes.Person.create({ name: "Later" }, { id: "later" });
      expect(operationEffectMarks(opener)).toBe(before);
      await tx.nodes.Person.hardDelete(asNodeId("person"));
      expect(operationEffectMarks(opener)).toBe(before);
    });

    expect(observed.captureTargets).toHaveLength(1);
    expect(observed.captureTargets[0]?.target).toBe(
      observed.captureTargets[0]?.gateway,
    );
  });
});
