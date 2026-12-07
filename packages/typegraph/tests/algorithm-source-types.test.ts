import { readFileSync } from "node:fs";

import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import {
  type BackendFacts,
  dispatch,
  type KeyedSource,
} from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { defineEdge, defineGraph, defineNode } from "../src/core";
import { createSqlSchema } from "../src/query/compiler/schema";
import { getDialect } from "../src/query/dialect";
import { sql } from "../src/query/sql-fragment";
import { asCompiledSelectSql } from "../src/query/sql-intent";
import { buildKindRegistry } from "../src/registry";
import type { AlgorithmContext } from "../src/store/algorithms/context";
import type { IterativeGraphOperation } from "../src/store/algorithms/iterative-graph-operation";
import { withInlineIterativeGraphOperation } from "../src/store/algorithms/iterative-graph-operation";
import {
  recordedEdgeChunkSize,
  recordedIdentityAssertionChunkSize,
  recordedIdentityTransitionChunkSize,
  recordedNodeChunkSize,
} from "../src/store/recorded-capture/relations";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "algorithm_source_oracle",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

/** Never called: the algorithm's stored source can dispatch only its read key. */
function algorithmSourcePins(operation: IterativeGraphOperation): void {
  expectTypeOf<IterativeGraphOperation["backend"]>().toEqualTypeOf<
    KeyedSource<"execute">
  >();
  // @ts-expect-error getNode is outside the algorithm source's key set
  void dispatch(operation.backend, "getNode", "graph", "Kind", "id");
}

/** Never called: recorded chunking accepts the already-read capabilities. */
function recordedChunkFactsPins(
  facts: Pick<BackendFacts, "capabilities">,
): void {
  void recordedNodeChunkSize(facts);
  void recordedEdgeChunkSize(facts);
  void recordedIdentityAssertionChunkSize(facts);
  void recordedIdentityTransitionChunkSize(facts);
}

describe("iterative algorithm source", () => {
  it("keeps its statement key set narrow", () => {
    expectTypeOf(algorithmSourcePins).toBeFunction();
    expectTypeOf(recordedChunkFactsPins).toBeFunction();
  });

  it.each([
    ["degree.ts", "executeDegree"],
    ["directed-working-graph.ts", "loadDirectedWorkingGraph"],
    ["iterative-graph-operation.ts", "withInlineIterativeGraphOperation"],
  ])("brackets %s:%s with withBackendRead", (file, name) => {
    const source = readFileSync(
      new URL(`../src/store/algorithms/${file}`, import.meta.url),
      "utf8",
    );
    const start = source.indexOf(`export async function ${name}`);
    const end = source.indexOf("\n}", start);
    if (start === -1 || end === -1) throw new Error(`Missing ${name}`);
    expect(source.slice(start, end)).toContain("withBackendRead(");
  });

  it("stores the entered operation for iterative readers and the snapshot check", () => {
    const source = readFileSync(
      new URL(
        "../src/store/algorithms/iterative-graph-operation.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const start = source.indexOf("function createOperation(");
    const end = source.indexOf("\n}", start);
    if (start === -1 || end === -1) throw new Error("Missing createOperation");
    const body = source.slice(start, end);
    expect(body).toContain("const operation = entryOperation(backend);");
    expect(body).toContain("backend: operation,");
    expect(body).toContain("snapshotSource: operation,");
  });

  it("enters the root operation for the temporary-statement capability check", () => {
    const source = readFileSync(
      new URL(
        "../src/store/algorithms/iterative-graph-operation.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const start = source.indexOf("export function supportsTemporaryIteration(");
    const end = source.indexOf("\n}", start);
    if (start === -1 || end === -1)
      throw new Error("Missing supportsTemporaryIteration");
    expect(source.slice(start, end)).toContain(
      'hasStatement(entryOperation(ctx.backend), "executeTemporaryStatement")',
    );
  });

  it.each(["sqlite", "pglite"] as const)(
    "routes an iterative algorithm read through the %s transaction backend",
    async (dialect) => {
      const pglite =
        dialect === "pglite" ?
          await createLocalPgliteBackend({ vector: false })
        : undefined;
      const base: GraphBackend = pglite?.backend ?? createTestBackend();
      const calls: string[] = [];
      const backend = deriveBackend(base, {
        transaction: (fn, options) =>
          base.transaction(
            (transaction) =>
              fn(
                deriveBackend(transaction, {
                  execute: async <Row>(
                    query: Parameters<GraphBackend["execute"]>[0],
                  ) => {
                    calls.push("session execute");
                    return transaction.execute<Row>(query);
                  },
                }),
              ),
            options,
          ),
      });
      const ctx: AlgorithmContext = {
        graphId: graph.id,
        graph,
        registry: buildKindRegistry(graph),
        backend,
        dialect: getDialect(backend.dialect),
        schema: createSqlSchema(backend.tableNames),
        recordedReadBinding: undefined,
        defaultTemporalMode: "current",
      };
      try {
        await withInlineIterativeGraphOperation(
          ctx,
          { edges: ["knows"] },
          async (operation) => {
            const rows = await dispatch<Readonly<{ value: number }>>(
              operation.backend,
              "execute",
              asCompiledSelectSql(sql`SELECT 1 AS value`),
            );
            expect(rows[0]?.value).toBe(1);
          },
        );
        expect(calls).toEqual(["session execute"]);
      } finally {
        await pglite?.client.close();
        if (pglite === undefined) await base.close();
      }
    },
  );
});
