import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineEdge, defineGraph, defineNode } from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { type AdapterBackend } from "../../../src/backend/types";
import { UnsupportedBackendCapabilityError } from "../../../src/errors";
import { defineGraphExtension } from "../../../src/graph-extension";
import { defineEdgeIndex, defineNodeIndex } from "../../../src/indexes";
import { type IndexDeclaration } from "../../../src/indexes/types";
import { getCommittedSchemaVersion } from "../../../src/schema";
import { createAdapterStoreWithSchema } from "../../../src/store/store";
import { type StoreRef } from "../../../src/store/types";
import { requireDefined } from "../../../src/utils/presence";
import { prefixedTableNames } from "../../helpers/traced-connection";
import { type IntegrationTestContext } from "./test-context";

/**
 * Cross-backend coverage for the `dateIndexExpressions` capability (#927).
 *
 * Every bundled backend builds a declared index whose key, covering column or
 * partial-index predicate reads a date-typed property. A custom backend may
 * still declare that its engine cannot, and `materializeIndexes()` then
 * refuses the declaration with a typed error before any DDL. What queries
 * return through such an index is covered by `date-index-queries.ts`.
 */

const Event = defineNode("Event", {
  schema: z.object({
    at: z.date(),
    optAt: z.date().optional(),
    label: z.string(),
    info: z.object({ at: z.date() }),
    dates: z.array(z.date()).optional(),
  }),
});

const Tag = defineNode("Tag", { schema: z.object({ name: z.string() }) });

const scheduled = defineEdge("scheduled", {
  schema: z.object({ at: z.date(), n: z.number() }),
});

let sequence = 0;

function uniqueSuffix(): string {
  sequence += 1;
  return `${Date.now().toString(36)}_${sequence}`;
}

type DateIndexCase = Readonly<{
  label: string;
  build: (name: string) => IndexDeclaration;
  entity: "node" | "edge";
  kind: string;
  field: string;
  position: "key" | "coveringField" | "where";
  positionLabel: string;
}>;

const AFTER_2024 = new Date("2024-01-01T00:00:00.000Z");

const DATE_INDEX_CASES: readonly DateIndexCase[] = [
  {
    label: "a node field",
    build: (name) => defineNodeIndex(Event, { name, fields: ["at"] }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "an optional node field",
    build: (name) => defineNodeIndex(Event, { name, fields: ["optAt"] }),
    entity: "node",
    kind: "Event",
    field: "/optAt",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "a composite node index",
    build: (name) => defineNodeIndex(Event, { name, fields: ["label", "at"] }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "a unique node index",
    build: (name) =>
      defineNodeIndex(Event, { name, fields: ["at"], unique: true }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "an ordered node key",
    build: (name) =>
      defineNodeIndex(Event, {
        name,
        keys: [{ field: "at", direction: "desc" }],
      }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "a covering field",
    build: (name) =>
      defineNodeIndex(Event, {
        name,
        fields: ["label"],
        coveringFields: ["at"],
      }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "coveringField",
    positionLabel: "covering column",
  },
  {
    label: "a nested node field",
    build: (name) =>
      defineNodeIndex(Event, { name, fields: [["info", "at"] as const] }),
    entity: "node",
    kind: "Event",
    field: "/info/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "a partial-index comparison",
    build: (name) =>
      defineNodeIndex(Event, {
        name,
        fields: ["label"],
        where: (where) => where.at.gt(AFTER_2024),
      }),
    entity: "node",
    kind: "Event",
    field: "/at",
    position: "where",
    positionLabel: "partial-index where clause",
  },
  {
    label: "a partial-index null check",
    build: (name) =>
      defineNodeIndex(Event, {
        name,
        fields: ["label"],
        where: (where) => where.optAt.isNull(),
      }),
    entity: "node",
    kind: "Event",
    field: "/optAt",
    position: "where",
    positionLabel: "partial-index where clause",
  },
  {
    label: "an edge field",
    build: (name) => defineEdgeIndex(scheduled, { name, fields: ["at"] }),
    entity: "edge",
    kind: "scheduled",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "a composite edge index",
    build: (name) => defineEdgeIndex(scheduled, { name, fields: ["n", "at"] }),
    entity: "edge",
    kind: "scheduled",
    field: "/at",
    position: "key",
    positionLabel: "key",
  },
  {
    label: "an edge partial-index comparison",
    build: (name) =>
      defineEdgeIndex(scheduled, {
        name,
        fields: ["n"],
        where: (where) => where.at.lt(AFTER_2024),
      }),
    entity: "edge",
    kind: "scheduled",
    field: "/at",
    position: "where",
    positionLabel: "partial-index where clause",
  },
];

function buildGraph(indexes: readonly IndexDeclaration[]) {
  return defineGraph({
    id: `date_index_${uniqueSuffix()}`,
    nodes: { Event: { type: Event }, Tag: { type: Tag } },
    edges: { scheduled: { type: scheduled, from: [Event], to: [Event] } },
    indexes,
  });
}

type MaterializeOutcome =
  | Readonly<{ results: readonly unknown[] }>
  | Readonly<{
      refused: Readonly<{
        type: string;
        message: string;
        details: unknown;
      }>;
    }>;

/**
 * Settles a `materializeIndexes()` call into one comparable value, so each
 * test asserts a single expectation.
 */
async function materializeOutcome(
  call: () => Promise<Readonly<{ results: readonly unknown[] }>>,
): Promise<MaterializeOutcome> {
  try {
    const { results } = await call();
    return { results };
  } catch (error) {
    if (!(error instanceof UnsupportedBackendCapabilityError)) throw error;
    return {
      refused: {
        type: error.name,
        message: error.message,
        details: error.details,
      },
    };
  }
}

function dateIndexRefusal(
  name: string,
  testCase: Pick<
    DateIndexCase,
    "entity" | "kind" | "field" | "position" | "positionLabel"
  >,
): MaterializeOutcome {
  return {
    refused: {
      type: "UnsupportedBackendCapabilityError",
      message: `store.materializeIndexes() requires backend capability 'dateIndexExpressions'. Index "${name}" on ${testCase.entity} kind "${testCase.kind}" reads date-typed field "${testCase.field}" in its ${testCase.positionLabel}; this backend declares that it cannot build an index over a date property.`,
      details: {
        operation: "store.materializeIndexes()",
        capability: "dateIndexExpressions",
        entity: testCase.entity,
        kind: testCase.kind,
        indexName: name,
        field: testCase.field,
        position: testCase.position,
      },
    },
  };
}

const AT_KEY = {
  entity: "node",
  kind: "Event",
  field: "/at",
  position: "key",
  positionLabel: "key",
} as const;

/** `backend` as a custom backend whose engine cannot index a date. */
function withoutDateIndexes(
  backend: AdapterBackend<unknown>,
): AdapterBackend<unknown> {
  return deriveBackend(backend, {
    capabilities: { ...backend.capabilities, dateIndexExpressions: false },
  });
}

export function registerDateIndexExpressionIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("date-typed index expressions (#927)", () => {
    it("every bundled backend declares that it builds them", () => {
      expect(context.getBackend().capabilities.dateIndexExpressions).toBe(true);
    });

    for (const testCase of DATE_INDEX_CASES) {
      it(`builds a date-typed index on ${testCase.label}`, async () => {
        const name = `idx_date_${uniqueSuffix()}`;
        const store = await context.createStore(
          buildGraph([testCase.build(name)]),
        );

        const { results } = await store.materializeIndexes();

        expect(results).toEqual([
          {
            indexName: name,
            entity: testCase.entity,
            kind: testCase.kind,
            status: "created",
          },
        ]);
      });

      it(`refuses ${testCase.label} on a backend that declares it cannot`, async () => {
        const name = `idx_date_${uniqueSuffix()}`;
        const [store] = await createAdapterStoreWithSchema(
          buildGraph([testCase.build(name)]),
          withoutDateIndexes(context.getBackend()),
        );

        expect(
          await materializeOutcome(() => store.materializeIndexes()),
        ).toEqual(dateIndexRefusal(name, testCase));
      });
    }

    it("refuses before building any sibling index of the same call", async () => {
      const dateIndexName = `idx_date_${uniqueSuffix()}`;
      const tagIndexName = `idx_tag_${uniqueSuffix()}`;
      const [store] = await createAdapterStoreWithSchema(
        buildGraph([
          defineNodeIndex(Tag, { name: tagIndexName, fields: ["name"] }),
          defineNodeIndex(Event, { name: dateIndexName, fields: ["at"] }),
        ]),
        withoutDateIndexes(context.getBackend()),
      );

      const outcome = await materializeOutcome(() =>
        store.materializeIndexes(),
      );
      // The refused call built nothing, so the sibling is still to be created.
      const tagOnly = await store.materializeIndexes({ kinds: ["Tag"] });

      expect(outcome).toEqual(dateIndexRefusal(dateIndexName, AT_KEY));
      expect(tagOnly.results).toEqual([
        {
          indexName: tagIndexName,
          entity: "node",
          kind: "Tag",
          status: "created",
        },
      ]);
    });

    it("a refused call issues no DDL and no status-table statement", async () => {
      const connection = await context.openTracedConnection([
        prefixedTableNames(`dix_${uniqueSuffix()}`),
      ]);
      try {
        const [store] = await createAdapterStoreWithSchema(
          buildGraph([
            defineNodeIndex(Tag, {
              name: `idx_tag_${uniqueSuffix()}`,
              fields: ["name"],
            }),
            defineNodeIndex(Event, {
              name: `idx_date_${uniqueSuffix()}`,
              fields: ["at"],
            }),
          ]),
          withoutDateIndexes(requireDefined(connection.backends[0])),
        );
        connection.reset();

        const outcome = await materializeOutcome(() =>
          store.materializeIndexes(),
        );
        const statements = connection.statements().map(({ text }) => text);

        expect({
          refused: "refused" in outcome,
          ddl: statements.some((text) => /\bcreate\b/i.test(text)),
          statusTable: statements.some((text) =>
            text.includes("index_materializations"),
          ),
        }).toEqual({ refused: true, ddl: false, statusTable: false });
      } finally {
        await connection.close();
      }
    });

    it("refuses an eager evolve before committing the new schema version", async () => {
      const name = `idx_date_${uniqueSuffix()}`;
      const graph = buildGraph([
        defineNodeIndex(Event, { name, fields: ["at"] }),
      ]);
      const backend = context.getBackend();
      const [store] = await createAdapterStoreWithSchema(
        graph,
        withoutDateIndexes(backend),
      );
      const before = await getCommittedSchemaVersion(backend, graph.id);

      const outcome = await materializeOutcome(async () => {
        const evolved = await store.evolve(
          defineGraphExtension({
            nodes: { Note: { properties: { body: { type: "string" } } } },
          }),
          { eager: {} },
        );
        return evolved.materializeIndexes();
      });
      const after = await getCommittedSchemaVersion(backend, graph.id);

      expect({ outcome, after }).toEqual({
        outcome: dateIndexRefusal(name, AT_KEY),
        after: before,
      });
    });

    it("an eager evolve materializes the schema it committed, not a later writer's", async () => {
      const graph = buildGraph([]);
      const laterWriter = await context.createStore(graph);
      const backend = context.getBackend();
      const before = (await getCommittedSchemaVersion(backend, graph.id)) ?? 0;
      let laterWriterCommitted = false;
      // After this store's schema commit returns, and before its eager
      // materialization starts, a second writer commits a date-typed index.
      const interleaved = deriveBackend(backend, {
        commitSchemaVersion: async (params) => {
          const row = await backend.commitSchemaVersion(params);
          if (!laterWriterCommitted) {
            laterWriterCommitted = true;
            await laterWriter.evolve(
              defineGraphExtension({
                indexes: [
                  {
                    entity: "node",
                    kind: "Event",
                    name: `idx_date_${uniqueSuffix()}`,
                    fields: ["at"],
                  },
                ],
              }),
            );
          }
          return row;
        },
      });
      const store = createStore(graph, interleaved);
      const ref: StoreRef<typeof store> = { current: store };

      const evolved = await store.evolve(
        defineGraphExtension({
          nodes: { Note: { properties: { body: { type: "string" } } } },
          indexes: [{ entity: "node", kind: "Note", fields: ["body"] }],
        }),
        { eager: {}, ref },
      );

      const noteIndex = await evolved.materializeIndexes({ kinds: ["Note"] });
      expect({
        laterWriterCommitted,
        refUpdated: ref.current === evolved,
        committed: await getCommittedSchemaVersion(backend, graph.id),
        evolvedVersion: evolved.introspect().schemaVersion,
        noteIndex: noteIndex.results.map((entry) => entry.status),
      }).toEqual({
        laterWriterCommitted: true,
        refUpdated: true,
        committed: before + 2,
        evolvedVersion: before + 1,
        noteIndex: ["alreadyMaterialized"],
      });
    });

    it("builds a GIN index over an array of dates wherever GIN exists", async () => {
      const name = `idx_dates_${uniqueSuffix()}`;
      const store = await context.createStore(
        buildGraph([
          defineNodeIndex(Event, { name, fields: ["dates"], method: "gin" }),
        ]),
      );
      const result = await store.materializeIndexes();
      expect(result.results).toHaveLength(1);
      expect(result.results[0]?.status).toBe(
        context.getBackend().dialect === "sqlite" ? "skipped" : "created",
      );
    });
  });
}
