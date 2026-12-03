import { describe, expect, it } from "vitest";

import { recordedInstantRevision } from "../../../src/core";
import { RECORDED_MAX_REVISION } from "../../../src/core/temporal";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { createRecordedBackend } from "../../../src/store/recorded-capture";
import { requireDefined } from "../../../src/utils/presence";
import { recordedRevisionFromDriver } from "../../test-utils";
import { integrationTestGraph } from "./fixtures";
import type { IntegrationTestContext } from "./test-context";

type RecordedWindow = Readonly<{
  id: string;
  recorded_from: unknown;
}>;

export function registerRecordedSessionCaptureIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("recorded session capture", () => {
    it("store.transaction captures two separate child writes", async () => {
      const store = await context.createHistoryStore(integrationTestGraph);
      await store.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "a" }, { id: "session-a" });
        await tx.nodes.Person.create({ name: "b" }, { id: "session-b" });
      });

      const schema = createSqlSchema(store.backend.tableNames);
      const rows = await store.backend.execute<RecordedWindow>(
        asCompiledRowsSql(sql`
          SELECT id, recorded_from
          FROM ${schema.recordedNodesTable}
          WHERE graph_id = ${integrationTestGraph.id}
            AND kind = ${"Person"}
            AND id IN (${"session-a"}, ${"session-b"})
            AND recorded_to = ${RECORDED_MAX_REVISION}
          ORDER BY id
        `),
      );
      expect(rows.map((row) => row.id)).toEqual(["session-a", "session-b"]);
      const revisions = rows.map((row) =>
        recordedRevisionFromDriver(row.recorded_from),
      );
      expect(new Set(revisions).size).toBe(1);
      expect(revisions[0]).toBe(
        recordedInstantRevision(requireDefined(await store.recordedNow())),
      );
    });

    it("the recorded opener captures two separate member calls", async () => {
      const store = await context.createHistoryStore(integrationTestGraph);
      const schema = createSqlSchema(store.backend.tableNames);
      const recorded = createRecordedBackend(
        context.getBackend(),
        schema,
        integrationTestGraph.id,
      );
      await recorded.transaction(async (tx) => {
        await tx.insertNode({
          graphId: integrationTestGraph.id,
          kind: "Person",
          id: "opener-a",
          props: { name: "a" },
        });
        await tx.insertNode({
          graphId: integrationTestGraph.id,
          kind: "Person",
          id: "opener-b",
          props: { name: "b" },
        });
      });
      const rows = await store.backend.execute<RecordedWindow>(
        asCompiledRowsSql(sql`
          SELECT id, recorded_from
          FROM ${schema.recordedNodesTable}
          WHERE graph_id = ${integrationTestGraph.id}
            AND kind = ${"Person"}
            AND id IN (${"opener-a"}, ${"opener-b"})
            AND recorded_to = ${RECORDED_MAX_REVISION}
          ORDER BY id
        `),
      );
      expect(rows.map((row) => row.id)).toEqual(["opener-a", "opener-b"]);
      const revisions = rows.map((row) =>
        recordedRevisionFromDriver(row.recorded_from),
      );
      expect(new Set(revisions).size).toBe(1);
      expect(revisions[0]).toBe(
        recordedInstantRevision(requireDefined(await store.recordedNow())),
      );
    });
  });
}
