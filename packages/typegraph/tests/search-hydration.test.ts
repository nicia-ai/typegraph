/**
 * Search hydration has one owner of the batch-or-point-read policy
 * (`getNodeRowsByIds`) and keeps one decision of its own: a hit whose point
 * read comes back soft-deleted is dropped.
 *
 * The store is built over a derived backend whose `getNode` / `getNodes`
 * record their calls and can report a row as deleted, so the test observes
 * the read policy directly instead of inferring it from results.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { createPostgresBackend } from "../src/backend/drizzle/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import type { GraphBackend, NodeRow } from "../src/backend/types";
import { searchable } from "../src/core/searchable";
import { createStoreWithSchema } from "../src/store";
import { requireDefined } from "../src/utils/presence";

const DELETED_AT = "2020-01-01T00:00:00.000Z";
const SEARCH_TERM = "hydration";

const Document = defineNode("Document", {
  schema: z.object({ title: searchable({ language: "english" }) }),
});

const graph = defineGraph({
  id: "search-hydration",
  nodes: { Document: { type: Document } },
  edges: {},
});

interface ReadLog {
  getNodesCalls: number;
  getNodeCalls: number;
  readonly reportDeleted: Set<string>;
}

function reportedRow(row: NodeRow, log: ReadLog): NodeRow {
  return log.reportDeleted.has(row.id) ?
      { ...row, deleted_at: DELETED_AT }
    : row;
}

/** Records every hydration read and can report chosen ids as deleted. */
function recordingBackend(base: GraphBackend, log: ReadLog): GraphBackend {
  const getNodes = base.getNodes;
  return deriveBackend(base, {
    capabilities: base.capabilities,
    getNode: async (graphId, kind, id) => {
      log.getNodeCalls += 1;
      const row = await base.getNode(graphId, kind, id);
      return row === undefined ? undefined : reportedRow(row, log);
    },
    ...(getNodes === undefined ?
      {}
    : {
        getNodes: async (graphId, kind, ids) => {
          log.getNodesCalls += 1;
          const rows = await getNodes(graphId, kind, ids);
          return rows.map((row) => reportedRow(row, log));
        },
      }),
  });
}

type EngineHandle = Readonly<{
  backend: GraphBackend;
  close: () => Promise<void>;
}>;

const ENGINES: readonly Readonly<{
  name: string;
  open: () => Promise<EngineHandle>;
}>[] = [
  {
    name: "SQLite",
    open: () => {
      const { backend } = createLocalSqliteBackend();
      return Promise.resolve({ backend, close: () => backend.close() });
    },
  },
  {
    name: "PGlite",
    open: async () => {
      const local = await createLocalPgliteBackend({ vector: false });
      const backend = createPostgresBackend(local.db, { vector: false });
      return { backend, close: () => local.backend.close() };
    },
  },
];

type Scenario = Readonly<{
  label: string;
  withoutBatchRead: boolean;
  expectedReads: Readonly<{ getNodesCalls: number; getNodeCalls: number }>;
}>;

const SCENARIOS: readonly Scenario[] = [
  {
    label: "with the batch point read",
    withoutBatchRead: false,
    expectedReads: { getNodesCalls: 1, getNodeCalls: 0 },
  },
  {
    label: "without the batch point read",
    withoutBatchRead: true,
    expectedReads: { getNodesCalls: 0, getNodeCalls: 2 },
  },
];

async function searchTitles(
  engine: EngineHandle,
  scenario: Scenario,
  reportDeletedTitle: string | undefined,
): Promise<Readonly<{ titles: readonly string[]; log: ReadLog }>> {
  const log: ReadLog = {
    getNodesCalls: 0,
    getNodeCalls: 0,
    reportDeleted: new Set(),
  };
  const recording = recordingBackend(engine.backend, log);
  const storeBackend =
    scenario.withoutBatchRead ?
      projectBackendWithout(recording, ["getNodes"])
    : recording;
  const [store] = await createStoreWithSchema(graph, storeBackend);
  const first = await store.nodes.Document.create({
    title: `${SEARCH_TERM} alpha`,
  });
  const second = await store.nodes.Document.create({
    title: `${SEARCH_TERM} beta`,
  });
  const byId = new Map([
    [first.title, first.id],
    [second.title, second.id],
  ]);
  if (reportDeletedTitle !== undefined)
    log.reportDeleted.add(requireDefined(byId.get(reportDeletedTitle)));
  log.getNodesCalls = 0;
  log.getNodeCalls = 0;

  const hits = await store.search.fulltext("Document", {
    query: SEARCH_TERM,
    limit: 10,
  });
  return {
    titles: hits.map((hit) => hit.node.title).toSorted(),
    log,
  };
}

describe.each(ENGINES)("search hydration on $name", ({ open }) => {
  describe.each(SCENARIOS)("$label", (scenario) => {
    it("hydrates every hit through the one read policy", async () => {
      const engine = await open();
      try {
        const { titles, log } = await searchTitles(engine, scenario, undefined);
        expect(titles).toEqual([`${SEARCH_TERM} alpha`, `${SEARCH_TERM} beta`]);
        expect({
          getNodesCalls: log.getNodesCalls,
          getNodeCalls: log.getNodeCalls,
        }).toEqual(scenario.expectedReads);
      } finally {
        await engine.close();
      }
    });

    it("drops a hit whose point read reports it deleted", async () => {
      const engine = await open();
      try {
        const { titles } = await searchTitles(
          engine,
          scenario,
          `${SEARCH_TERM} alpha`,
        );
        expect(titles).toEqual([`${SEARCH_TERM} beta`]);
      } finally {
        await engine.close();
      }
    });
  });
});
