import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  claimsMembers,
  observeClaimsMemberResolution,
} from "../src/backend/capabilities/bind";
import { claimsVerdict } from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { withOverrides } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import {
  enterOperation,
  narrowSessionSurface,
  observeOperationEffectMarks,
  openTransactionSession,
  operationEffectMarks,
  type OperationEntry,
  sessionSurface,
} from "../src/store/operation-scope";
import { createInitializedStore } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const owns = defineEdge("owns", { schema: z.object({}) });
const graph = defineGraph({
  id: "bind_resolution_cache",
  nodes: { Person: { type: Person } },
  edges: {
    owns: {
      type: owns,
      from: [Person],
      to: [Person],
      cardinality: "one",
    },
  },
});

const backends: GraphBackend[] = [];

function sqliteBackend(): Promise<GraphBackend> {
  return Promise.resolve(createLocalSqliteBackend().backend);
}

async function pgliteBackend(): Promise<GraphBackend> {
  const result = await createLocalPgliteBackend({ vector: false });
  return result.backend;
}

function observedResolutionCount(run: () => Promise<unknown>): Promise<number> {
  let count = 0;
  const restore = observeClaimsMemberResolution(() => {
    count += 1;
  });
  return run()
    .finally(() => {
      restore();
    })
    .then(() => count);
}

async function observedWriteRoot(
  run: () => Promise<unknown>,
): Promise<OperationEntry> {
  const roots = new Set<OperationEntry>();
  const restore = observeOperationEffectMarks((root) => {
    roots.add(root);
  });
  try {
    await run();
  } finally {
    restore();
  }
  expect(roots.size).toBe(1);
  const root = [...roots][0];
  if (root === undefined) throw new Error("The write must charge a root");
  return root;
}

afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

describe.each([
  ["SQLite", sqliteBackend],
  ["PGlite", pgliteBackend],
])("claims resolution cache on %s", (_name, makeBackend) => {
  it("B1a-O-charge: charges consecutive claims writes to their own roots", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    await createInitializedStore(graph, backend);
    const verdict = claimsVerdict(backend);
    if (!verdict.supported) throw new Error("Claims must be supported");

    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(transaction);
      const first = enterOperation(session);
      const second = enterOperation(session);
      const firstBinding = claimsMembers(first, verdict);
      const firstRoot = await observedWriteRoot(() =>
        firstBinding.purgeEdgeClaims({
          graphId: graph.id,
          edgeIds: ["missing-1"],
        }),
      );
      expect(firstRoot).toBe(first);
      const firstMarks = operationEffectMarks(firstRoot);
      expect(firstMarks).toBeGreaterThan(0);
      const secondBinding = claimsMembers(second, verdict);
      const secondRoot = await observedWriteRoot(() =>
        secondBinding.purgeEdgeClaims({
          graphId: graph.id,
          edgeIds: ["missing-2"],
        }),
      );
      expect(secondRoot).toBe(second);
      expect(operationEffectMarks(firstRoot)).toBe(firstMarks);
      expect(operationEffectMarks(secondRoot)).toBeGreaterThan(0);
    });
  });

  it("B1a-O-hit: resolves once per received source across two binds of each claims write", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    await createInitializedStore(graph, backend);
    const verdict = claimsVerdict(backend);
    if (!verdict.supported) throw new Error("Claims must be supported");
    const writes = 3;
    const count = await observedResolutionCount(() =>
      backend.transaction(async (transaction) => {
        const session = openTransactionSession(transaction);
        for (let index = 0; index < writes; index += 1) {
          const source = enterOperation(session);
          const first = claimsMembers(source, verdict);
          const second = claimsMembers(source, verdict);
          expect(second).not.toBe(first);
          expect(second.claimEdgeCardinality).toBe(first.claimEdgeCardinality);
          await second.purgeEdgeClaims({
            graphId: graph.id,
            edgeIds: [`missing-${index}`],
          });
        }
      }),
    );
    expect(count).toBe(writes);
  });

  it("B1a-O-overlay: resolves an overriding claims member on its own source", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const verdict = claimsVerdict(backend);
    if (!verdict.supported) throw new Error("Claims must be supported");

    await backend.transaction(async (transaction) => {
      const source = enterOperation(openTransactionSession(transaction));
      claimsMembers(source, verdict);
      let calls = 0;
      const override = (): Promise<{ status: "claimed" }> => {
        calls += 1;
        return Promise.resolve({ status: "claimed" });
      };
      const overlaid = withOverrides(
        source,
        { claimEdgeCardinality: override },
        "restate",
      );
      const binding = claimsMembers(overlaid, verdict);
      const outcome = await binding.claimEdgeCardinality({
        direction: "source",
        cardinality: "one",
        graphId: "test",
        edgeKind: "owns",
        edgeId: "edge",
        fromKind: "Person",
        fromId: "source",
        toKind: "Person",
        toId: "target",
      });
      expect(outcome).toEqual({ status: "claimed" });
      expect(calls).toBe(1);
    });
  });

  it("B1a-O-retarget: re-resolves when one source changes statement target", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const verdict = claimsVerdict(backend);
    if (!verdict.supported) throw new Error("Claims must be supported");

    await backend.transaction(async (transaction) => {
      const session = openTransactionSession(transaction);
      const source = enterOperation(session);
      const first = claimsMembers(source, verdict);
      const narrowed = deriveBackend(sessionSurface(session), {
        claimEdgeCardinality: (): Promise<{ status: "claimed" }> =>
          Promise.resolve({ status: "claimed" }),
      });
      narrowSessionSurface(session, narrowed);
      const replacement = enterOperation(session);
      Object.defineProperty(source, "backend", {
        configurable: true,
        get: () => replacement.backend,
      });
      const count = await observedResolutionCount(() => {
        const next = claimsMembers(source, verdict);
        expect(next.claimEdgeCardinality).toBe(
          replacement.backend.claimEdgeCardinality,
        );
        expect(next.claimEdgeCardinality).not.toBe(first.claimEdgeCardinality);
        return Promise.resolve();
      });
      expect(count).toBe(1);
    });
  });

  it("B1a-O-verdict: re-resolves the same source for a new verdict object", async () => {
    const backend = await makeBackend();
    backends.push(backend);
    const verdict = claimsVerdict(backend);
    if (!verdict.supported) throw new Error("Claims must be supported");

    await backend.transaction(async (transaction) => {
      const source = enterOperation(openTransactionSession(transaction));
      const count = await observedResolutionCount(() => {
        claimsMembers(source, verdict);
        claimsMembers(source, { ...verdict });
        return Promise.resolve();
      });
      expect(count).toBe(2);
    });
  });
});
