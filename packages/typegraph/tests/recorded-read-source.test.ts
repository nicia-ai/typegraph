import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { Operation } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { asRecordedInstant } from "../src/core/temporal";
import {
  createRecordedReadBinding,
  createSqlSchema,
} from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import { createRecordedReadService } from "../src/store/recorded-read-service";
import type * as StoreStatements from "../src/store/statements";
import { createTestBackend } from "./test-utils";

const readBrackets = vi.hoisted(() => ({ count: 0 }));
vi.mock("../src/store/statements", async (importOriginal) => {
  const actual: typeof StoreStatements = await importOriginal();
  return {
    ...actual,
    withBackendRead: <T>(
      backend: GraphBackend,
      fn: (operation: Operation) => Promise<T>,
    ): Promise<T> => {
      readBrackets.count += 1;
      return actual.withBackendRead(backend, fn);
    },
  };
});

const ROOT_READS = [
  ["neighbors.ts", "createNeighborRead", "withBackendRead("],
  ["neighbors.ts", "createNeighborCountRead", "withBackendRead("],
  ["subgraph.ts", "executeSubgraph", "withBackendRead("],
  ["subgraph.ts", "createSubgraphRead", "withBackendRead("],
  ["recorded-anchor-log.ts", "lookupRecordedAnchor", "withBackendRead("],
  ["recorded-anchor-log.ts", "pruneRecordedAnchors", "withBackendWrite("],
  ["recorded-read-service.ts", "recordedGetByIds", "withBackendRead("],
  ["recorded-read-service.ts", "recordedScan", "withBackendRead("],
] as const;

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const knows = defineEdge("knows", { schema: z.object({}) });
const graph = defineGraph({
  id: "read_source_bracket_oracle",
  nodes: { Person: { type: Person } },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});

describe("Store read entry brackets", () => {
  it.each([
    ["neighbors.ts", "createNeighborRead"],
    ["neighbors.ts", "createNeighborCountRead"],
    ["subgraph.ts", "executeSubgraph"],
    ["subgraph.ts", "createSubgraphRead"],
  ])("brackets only the root arm in %s:%s", (file, name) => {
    const source = readFileSync(
      new URL(`../src/store/${file}`, import.meta.url),
      "utf8",
    );
    const start = source.indexOf(`function ${name}`);
    const end = source.indexOf("\n}", start);
    if (start === -1 || end === -1) throw new Error(`Missing ${name}`);
    const body = source.slice(start, end);
    const context = file === "neighbors.ts" ? "ctx" : "params";
    expect(body).toContain(
      `if (queryOperationSourceOf(${context}) !== undefined)\n`,
    );
    expect(body).toContain(
      `return runQueryExecution({ ...${context}, backend: undefined }, run);`,
    );
    expect(body.indexOf("queryOperationSourceOf(")).toBeLessThan(
      body.indexOf("withBackendRead("),
    );
  });

  it.each(["sqlite", "pglite"] as const)(
    "keeps root and transaction neighbor and subgraph reads on their %s backend",
    async (dialect) => {
      const pglite =
        dialect === "pglite" ?
          await createLocalPgliteBackend({ vector: false })
        : undefined;
      const base: GraphBackend = pglite?.backend ?? createTestBackend();
      const calls: string[] = [];
      const backend = deriveBackend(base, {
        execute: async <Row>(query: Parameters<GraphBackend["execute"]>[0]) => {
          calls.push("root");
          return base.execute<Row>(query);
        },
        transaction: (fn, options) =>
          base.transaction(
            (transaction) =>
              fn(
                deriveBackend(transaction, {
                  execute: async <Row>(
                    query: Parameters<GraphBackend["execute"]>[0],
                  ) => {
                    calls.push("session");
                    return transaction.execute<Row>(query);
                  },
                }),
              ),
            options,
          ),
      });
      try {
        const [store] = await createStoreWithSchema(graph, backend);
        const alice = await store.nodes.Person.create({ name: "Alice" });
        const bob = await store.nodes.Person.create({ name: "Bob" });
        await store.edges.knows.create(alice, bob);
        calls.length = 0;
        readBrackets.count = 0;
        expect(await store.neighbors(alice, { edges: ["knows"] })).toHaveLength(
          1,
        );
        expect(readBrackets.count).toBe(1);
        expect(await store.countNeighbors(alice, { edges: ["knows"] })).toBe(1);
        expect(readBrackets.count).toBe(2);
        const rootSubgraph = await store.subgraph(alice, {
          edges: ["knows"],
          maxDepth: 1,
        });
        expect(rootSubgraph.nodes).toHaveLength(2);
        expect(readBrackets.count).toBe(3);
        expect(calls).toContain("root");
        calls.length = 0;
        readBrackets.count = 0;
        await store.transaction(async (transaction) => {
          expect(
            await transaction.neighbors(alice, { edges: ["knows"] }),
          ).toHaveLength(1);
          expect(
            await transaction.countNeighbors(alice, { edges: ["knows"] }),
          ).toBe(1);
          const transactionSubgraph = await transaction.subgraph(alice, {
            edges: ["knows"],
            maxDepth: 1,
          });
          expect(transactionSubgraph.nodes).toHaveLength(2);
        });
        expect(readBrackets.count).toBe(0);
        expect(calls).toContain("session");
        expect(calls).not.toContain("root");
      } finally {
        await pglite?.client.close();
        if (pglite === undefined) await base.close();
      }
    },
  );

  it.each(ROOT_READS)("brackets %s:%s", (file, name, bracket) => {
    const source = readFileSync(
      new URL(`../src/store/${file}`, import.meta.url),
      "utf8",
    );
    const start = source.indexOf(
      file === "recorded-read-service.ts" ?
        `function ${name}<`
      : `function ${name}`,
    );
    const end = source.indexOf(
      file === "recorded-read-service.ts" ? "\n  }" : "\n}",
      start,
    );
    if (start === -1 || end === -1) throw new Error(`Missing ${name}`);
    expect(source.slice(start, end)).toContain(bracket);
  });

  it("brackets recorded adjacency with withBackendRead", () => {
    const source = readFileSync(
      new URL("../src/store/recorded-read-service.ts", import.meta.url),
      "utf8",
    );
    const start = source.indexOf("adjacency: (root, coordinate");
    const end = source.indexOf("backendForCoordinate(", start);
    if (start === -1 || end === -1)
      throw new Error("Missing recorded adjacency entry");
    expect(source.slice(start, end)).toContain("withBackendRead(");
  });

  it.each(["sqlite", "pglite"] as const)(
    "routes a recorded transaction read through the %s session backend",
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
      try {
        const service = createRecordedReadService({
          graphId: "recorded_source_oracle",
          backend,
          recordedReadBinding: createRecordedReadBinding(createSqlSchema()),
          revisionOriginSession: () =>
            Promise.resolve({
              owner: { origin: "oracle", namespace: "0".repeat(32) },
              sharesSnapshot: false,
            }),
          mapRecordedNodeRow: () => {
            throw new Error("unexpected node row");
          },
          mapRecordedEdgeRow: () => {
            throw new Error("unexpected edge row");
          },
        });
        const recorded = service.backendForCoordinate(
          {
            valid: { mode: "current" },
            recorded: {
              asOf: asRecordedInstant(
                "r2:oracle:00000000000000000000000000000000:0000000000000001:2026-01-01T00:00:00.000Z",
              ),
            },
          },
          "recorded-source-oracle",
        );
        await recorded.transaction(async (transaction) => {
          const rows = await transaction.execute<Readonly<{ value: number }>>(
            asCompiledRowsSql(sql`SELECT 1 AS value`),
          );
          expect(rows[0]?.value).toBe(1);
        });
        expect(calls).toEqual(["session execute"]);
      } finally {
        await pglite?.client.close();
        if (pglite === undefined) await base.close();
      }
    },
  );
});
