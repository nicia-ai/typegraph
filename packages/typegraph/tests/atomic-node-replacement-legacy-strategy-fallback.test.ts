/**
 * `bulkReplaceById` of a kind with claims through an operation strategy that
 * has no `buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence`, end
 * to end through the Store, on each backend shape.
 *
 * Such a strategy's atomic replacement program declares no released claim
 * family (`atomic-node-replacement-keeping-release.test.ts`), so the Store's
 * eligibility owner sends the call down the portable replacement path. What
 * that path then does depends on the backend:
 *
 * - with interactive transactions it reads the preimage, plans the claims
 *   from it and writes, in one transaction: the replacement lands with its
 *   claims. The libsql shape also has an atomic executor, so it is the one
 *   that would have taken the atomic submission without the gate;
 * - with atomic batches and no interactive transactions (D1, Neon HTTP) the
 *   portable path needs a schema write fence held across its read and its
 *   write, which such a backend has no session to hold: every replacement of
 *   the kind, whether or not it changes a claimed key, is refused with
 *   `CONSTRAINT_WRITE_FENCE_UNSUPPORTED` before it writes anything, and the row
 *   and its claims stay as they were.
 *
 * A bundled factory builds its operation core with its own strategy (a
 * profile's `strategy` field does not reach it), so the module is mocked to
 * hand that core a strategy without the member. The changeset's upgrade note
 * states these outcomes; these cases are what it is checked against.
 *
 * REVERT CHECK: with `releasedClaimFamilies` declaring `claimSupport.families`
 * whatever the strategy (`operation-backend-core.ts`), the libsql case takes
 * the atomic submission and fails on the missing keeping release instead of
 * writing. The better-sqlite3 shape has no atomic executor and passes either
 * way; it pins the portable outcome.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createClient } from "@libsql/client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import type * as StrategyModule from "../src/backend/drizzle/operations/strategy";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import { type GraphBackend } from "../src/backend/types";
import { computeUniqueKey } from "../src/constraints";
import { createSqlSchema } from "../src/query/compiler/schema";
import { sql } from "../src/query/sql-fragment";
import { asCompiledRowsSql } from "../src/query/sql-intent";
import {
  createD1BatchEngineHarness,
  createNeonHttpBatchEngineHarness,
} from "./batch-engine-harness";
import { createTestBackend } from "./test-utils";

/** The strategy as one written before the keeping release existed. */
function legacy<S extends object>(strategy: S): S {
  const {
    buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence: _keeping,
    ...rest
  } = strategy as S & {
    buildAtomicNodeReplacementClaimReleaseKeepingWithSchemaFence?: unknown;
  };
  return rest as S;
}

vi.mock(
  "../src/backend/drizzle/operations/strategy",
  async (importOriginal) => {
    const actual = await importOriginal<typeof StrategyModule>();
    return {
      ...actual,
      createSqliteOperationStrategy: (
        ...args: Parameters<typeof actual.createSqliteOperationStrategy>
      ) => legacy(actual.createSqliteOperationStrategy(...args)),
      createPostgresOperationStrategy: (
        ...args: Parameters<typeof actual.createPostgresOperationStrategy>
      ) => legacy(actual.createPostgresOperationStrategy(...args)),
    };
  },
);

const Tag = defineNode("Tag", {
  schema: z.object({ name: z.string(), code: z.string() }),
});

const graph = defineGraph({
  id: "legacy_strategy_replacement",
  nodes: {
    Tag: {
      type: Tag,
      unique: [
        {
          name: "Tag_code",
          fields: ["code"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

function keyOf(code: string): string {
  return computeUniqueKey({ code }, ["code"], "binary");
}

async function liveClaims(backend: GraphBackend): Promise<readonly string[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<{ node_id: string; key: string }>(
    asCompiledRowsSql(sql`
      SELECT node_id, key FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graph.id} AND deleted_at IS NULL
      ORDER BY node_id, key
    `),
  );
  return rows.map((row) => `${row.node_id}:${row.key}`);
}

type Shape = Readonly<{
  name: string;
  open: () => Promise<
    Readonly<{
      backend: GraphBackend;
      provision: GraphBackend;
      close: () => Promise<void>;
    }>
  >;
}>;

const SHAPES: readonly Shape[] = [
  {
    name: "interactive transactions (SQLite)",
    open: () => {
      const backend = createTestBackend();
      return Promise.resolve({
        backend,
        provision: backend,
        close: () => Promise.resolve(),
      });
    },
  },
  {
    name: "interactive transactions and an atomic executor (libsql)",
    open: async () => {
      const directory = await mkdtemp(path.join(tmpdir(), "typegraph-legacy-"));
      const client = createClient({
        url: `file:${path.join(directory, "graph.db")}`,
      });
      const { backend } = await createLibsqlBackend(client);
      return {
        backend,
        provision: backend,
        close: async () => {
          await backend.close();
          client.close();
          await rm(directory, { recursive: true, force: true });
        },
      };
    },
  },
  {
    name: "atomic batches without interactive transactions (D1)",
    open: () => {
      const harness = createD1BatchEngineHarness();
      return Promise.resolve({
        backend: harness.backend,
        provision: harness.interactiveBackend,
        close: harness.close,
      });
    },
  },
  {
    name: "atomic batches without interactive transactions (Neon HTTP)",
    open: async () => {
      const harness = await createNeonHttpBatchEngineHarness();
      return {
        backend: harness.backend,
        provision: harness.interactiveBackend,
        close: harness.close,
      };
    },
  },
];

const EXPECTED: Readonly<
  Record<
    string,
    Readonly<{
      execution: Readonly<{ interactive: boolean; atomicBatch: string }>;
      keyChanging: string;
      keyKeeping: string;
      name: string;
      code: string;
      claims: readonly string[];
    }>
  >
> = {
  "interactive transactions (SQLite)": {
    execution: { interactive: true, atomicBatch: "none" },
    keyChanging: "written",
    keyKeeping: "written",
    name: "kept",
    code: "code-2",
    claims: [`tag:${keyOf("code-2")}`],
  },
  "interactive transactions and an atomic executor (libsql)": {
    execution: { interactive: true, atomicBatch: "root" },
    keyChanging: "written",
    keyKeeping: "written",
    name: "kept",
    code: "code-2",
    claims: [`tag:${keyOf("code-2")}`],
  },
  "atomic batches without interactive transactions (D1)": {
    execution: { interactive: false, atomicBatch: "root" },
    keyChanging: "ConfigurationError: CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
    keyKeeping: "ConfigurationError: CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
    name: "row",
    code: "code-1",
    claims: [`tag:${keyOf("code-1")}`],
  },
  "atomic batches without interactive transactions (Neon HTTP)": {
    execution: { interactive: false, atomicBatch: "root" },
    keyChanging: "ConfigurationError: CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
    keyKeeping: "ConfigurationError: CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
    name: "row",
    code: "code-1",
    claims: [`tag:${keyOf("code-1")}`],
  },
};

async function attempt(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    const code = (error as { details?: { code?: unknown } }).details?.code;
    if (!(error instanceof Error)) return String(error);
    return typeof code === "string" ? `${error.name}: ${code}` : error.name;
  }
}

describe("bulkReplaceById through an operation strategy without the keeping release", () => {
  for (const shape of SHAPES) {
    it(`on a backend with ${shape.name}`, async () => {
      const opened = await shape.open();
      try {
        await createStoreWithSchema(graph, opened.provision);
        const [store] = await createStoreWithSchema(graph, opened.backend);
        // `bulkCreate`: a batch engine holds no session for the single
        // `create()` of a claimed kind to fence.
        await store.nodes.Tag.bulkCreate([
          { id: "tag", props: { name: "row", code: "code-1" } },
        ]);

        const keyChanging = await attempt(() =>
          store.nodes.Tag.bulkReplaceById([
            { id: "tag", props: { name: "moved", code: "code-2" } },
          ]),
        );
        const afterKeyChanging = await store.nodes.Tag.getById("tag" as never);
        const keyKeeping = await attempt(() =>
          store.nodes.Tag.bulkReplaceById([
            {
              id: "tag",
              props: {
                name: "kept",
                code: afterKeyChanging?.code ?? "missing",
              },
            },
          ]),
        );
        const stored = await store.nodes.Tag.getById("tag" as never);

        expect({
          // The premise each shape is named for: the libsql case is the one
          // with both an atomic executor and interactive transactions.
          execution: {
            interactive:
              opened.backend.capabilities.execution.interactiveTransactions,
            atomicBatch: opened.backend.capabilities.execution.atomicBatch,
          },
          keyChanging,
          keyKeeping,
          name: stored?.name,
          code: stored?.code,
          claims: await liveClaims(opened.backend),
        }).toEqual(EXPECTED[shape.name]);
      } finally {
        await opened.close();
      }
    });
  }
});
