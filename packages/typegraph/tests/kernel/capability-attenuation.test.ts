/**
 * Pins THE capability-attenuation decision (`capabilitiesUnderOverrides`,
 * `src/backend/capability-attenuation.ts`) as both of its callers apply it:
 * an operation's override table (`withOverrides`, read back through
 * `operationFacts`) and a `deriveBackend` overlay. Over a backend declaring
 * `nodeUpdatePrecondition: "held-read"`: replacing `lockNodes` lowers it to
 * `"version-and-props"`, replacing `updateNode` withdraws it, and a
 * restating table keeps it.
 *
 * REVERT CHECKS: with `operationFacts` reading the facts of the operation's
 * unoverlaid backend (the kernel-equivalent of returning
 * `scope.backend.capabilities`), both attenuating transaction cases fail;
 * with `withOverrides` treating every table as restating, all four
 * attenuating cases fail.
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, type GraphBackend } from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
import type { OverrideTable } from "../../src/backend/kernel/api";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import {
  type Operation,
  operationFacts,
  withOverrides,
} from "../../src/backend/statements";
import {
  enterOperation,
  openTransactionSession,
} from "../../src/store/operation-scope";
import { withRootRead } from "../../src/store/statements";
import { createInitializedStore } from "../test-utils";

const Tag = defineNode("Tag", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "kernel_capability_attenuation",
  nodes: { Tag: { type: Tag } },
  edges: {},
});

const HELD_READ = "held-read";
const VERSION_AND_PROPS = "version-and-props";

const LOCK_NODES_TABLE: OverrideTable = {
  lockNodes: (next, ...args) => next(...args),
};
const UPDATE_NODE_TABLE: OverrideTable = {
  updateNode: (next, ...args) => next(...args),
};

type AttenuationCase = Readonly<{
  name: string;
  table: OverrideTable;
  attestation: "attenuate" | "restate";
  expected: string | undefined;
}>;

const CASES: readonly AttenuationCase[] = [
  {
    name: "an attenuating lockNodes table lowers held-read",
    table: LOCK_NODES_TABLE,
    attestation: "attenuate",
    expected: VERSION_AND_PROPS,
  },
  {
    name: "an attenuating updateNode table withdraws the declaration",
    table: UPDATE_NODE_TABLE,
    attestation: "attenuate",
    expected: undefined,
  },
  {
    name: "a restating lockNodes table keeps held-read",
    table: LOCK_NODES_TABLE,
    attestation: "restate",
    expected: HELD_READ,
  },
];

const backends: GraphBackend[] = [];
afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

function heldReadBackend(): GraphBackend {
  const { backend } = createLocalSqliteBackend();
  backends.push(backend);
  expect(backend.capabilities.nodeUpdatePrecondition).toBe(HELD_READ);
  return backend;
}

function precondition(operation: Operation): string | undefined {
  return operationFacts(operation).capabilities.nodeUpdatePrecondition;
}

describe("capability attenuation through withOverrides", () => {
  for (const attenuation of CASES) {
    it(`${attenuation.name}: a root operation`, async () => {
      const store = await createInitializedStore(graph, heldReadBackend());
      const observed = await withRootRead(store, (operation) =>
        Promise.resolve({
          before: precondition(operation),
          after: precondition(
            withOverrides(
              operation,
              attenuation.table,
              attenuation.attestation,
            ),
          ),
        }),
      );
      expect(observed).toEqual({
        before: HELD_READ,
        after: attenuation.expected,
      });
    });

    it(`${attenuation.name}: a transaction operation`, async () => {
      const backend = heldReadBackend();
      const observed = await backend.transaction((transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        return Promise.resolve({
          before: precondition(operation),
          after: precondition(
            withOverrides(
              operation,
              attenuation.table,
              attenuation.attestation,
            ),
          ),
        });
      });
      expect(observed).toEqual({
        before: HELD_READ,
        after: attenuation.expected,
      });
    });
  }
});

describe("capability attenuation through deriveBackend", () => {
  it("a lockNodes overlay without capabilities lowers held-read", () => {
    const backend = heldReadBackend();
    const derived = deriveBackend(backend, {
      lockNodes: (...args: Parameters<GraphBackend["lockNodes"]>) =>
        backend.lockNodes(...args),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBe(VERSION_AND_PROPS);
  });

  it("an updateNode overlay without capabilities withdraws the declaration", () => {
    const backend = heldReadBackend();
    const derived = deriveBackend(backend, {
      updateNode: (...args: Parameters<GraphBackend["updateNode"]>) =>
        backend.updateNode(...args),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBeUndefined();
  });

  it("a lockNodes overlay that restates capabilities keeps held-read", () => {
    const backend = heldReadBackend();
    const derived = deriveBackend(backend, {
      capabilities: backend.capabilities,
      lockNodes: (...args: Parameters<GraphBackend["lockNodes"]>) =>
        backend.lockNodes(...args),
    });
    expect(derived.capabilities.nodeUpdatePrecondition).toBe(HELD_READ);
  });
});
