import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";
import { asRecordedInstant } from "../src/core/temporal";
import {
  createRecordedReadBinding,
  createSqlSchema,
} from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import { createRecordedReadService } from "../src/store/recorded-read-service";
import { createTestBackend } from "./test-utils";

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

describe("Store read entry brackets", () => {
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
