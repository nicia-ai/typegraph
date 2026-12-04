/**
 * KT-6 R1/R2 against today's PGlite adapters. Named mutations:
 * R1: bypass runExclusive in runVectorSearchGucGroup.
 * R2: bypass runExclusive in executeAtomicBatch.
 * A gate withholds the settled result of group statement k. A sibling is
 * issued before the gate opens, so the next statement tests contiguity.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, embedding } from "../../src";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import { createStoreWithSchema } from "../../src/store";
import {
  setupSharedPgliteEngine,
  type SharedPgliteEngine,
} from "../backends/postgres/pglite-correctness-harness";
import { pgliteTap } from "../formal/session-taps";
import coverage from "./late-resumption-coverage.json";

const Document = defineNode("Doc", {
  schema: z.object({ title: z.string(), embedding: embedding(4) }),
});
const documentGraph = defineGraph({
  id: "kt_r1",
  nodes: { Doc: { type: Document } },
  edges: {},
});
const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const itemGraph = defineGraph({
  id: "kt_r2",
  nodes: { Item: { type: Item } },
  edges: {},
});
const R1_GROUP = /WITH prior AS MATERIALIZED|tg_vec_|^\s*SELECT set_config\(/u;
const R2_START = /SAVEPOINT "?typegraph_atomic_program/u;
const R2_END = /RELEASE SAVEPOINT "?typegraph_atomic_program/u;
const R2_SIBLING = /^\s*SELECT \* FROM "typegraph_nodes"/u;
const TEST_ABORT = new Error("KT-6 test-owned rollback");

type WireEntry = Readonly<{
  text: string;
  kind: "group" | "sibling" | "other";
}>;
type CaseResult = Readonly<{
  wire: readonly WireEntry[];
  groupCount: number;
  siblingIndex: number | undefined;
  beforeHash: string | undefined;
  afterHash: string | undefined;
}>;

let engine: SharedPgliteEngine;
let serial = 0;

beforeAll(async () => {
  engine = await setupSharedPgliteEngine();
});
afterAll(async () => {
  await engine.dispose();
});
beforeEach(async () => {
  await engine.resetData();
  await engine.dropVectorTables();
});

function expectContiguous(result: CaseResult): void {
  expect(result.groupCount).toBe(4);
  const groupIndices = result.wire.flatMap((entry, index) =>
    entry.kind === "group" ? [index] : [],
  );
  expect(groupIndices).toHaveLength(4);
  const first = groupIndices.at(0) ?? -1;
  const last = groupIndices.at(3) ?? -1;
  expect(first).toBeGreaterThanOrEqual(0);
  expect(groupIndices).toEqual([first, first + 1, first + 2, first + 3]);
  expect(last).toBe(first + 3);
  expect(result.siblingIndex).toBeGreaterThan(last);
  expect(result.afterHash).toBe(result.beforeHash);
}

async function runR1(holdAfter: number | undefined): Promise<CaseResult> {
  const backend = engine.makeBackend();
  await createStoreWithSchema(documentGraph, backend);
  const tap = pgliteTap(engine.client);
  const beforeHash = await tap.hash();
  const wire: WireEntry[] = [];
  let inSearch = false;
  let groupCount = 0;
  let releaseGate: (() => void) | undefined;
  let gateReached: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    gateReached = resolve;
  });
  const detach = tap.attach(async (text, execute) => {
    const kind =
      inSearch && R1_GROUP.test(text) ? "group"
      : inSearch && text.includes("typegraph_nodes") ? "sibling"
      : "other";
    if (kind === "group") groupCount += 1;
    wire.push({ text, kind });
    const result = await execute();
    if (kind === "group" && holdAfter === groupCount) {
      gateReached?.();
      await gate;
    }
    return result;
  });
  try {
    await expect(
      backend.transactionWithNative(async (_target, native) => {
        const [store] = await createStoreWithSchema(
          documentGraph,
          createPostgresBackend(native),
        );
        const alpha = await store.nodes.Doc.create({
          title: "alpha",
          embedding: [1, 0, 0, 0],
        });
        await store.nodes.Doc.create({
          title: "beta",
          embedding: [0, 1, 0, 0],
        });
        const before = await native.execute(
          sql`SELECT current_setting('hnsw.ef_search', true) AS ef`,
        );
        inSearch = true;
        const search = store.search.vector("Doc", {
          fieldPath: "embedding",
          queryEmbedding: [1, 0, 0, 0],
          limit: 1,
          efSearch: 256,
        });
        let sibling: Promise<unknown> | undefined;
        if (holdAfter !== undefined) {
          await reached;
          sibling = store.nodes.Doc.getById(alpha.id);
          await new Promise((resolve) => setImmediate(resolve));
          releaseGate?.();
        }
        const hits = await search;
        inSearch = false;
        if (sibling !== undefined) await sibling;
        expect(hits[0]?.node.title).toBe("alpha");
        const after = await native.execute(
          sql`SELECT current_setting('hnsw.ef_search', true) AS ef`,
        );
        expect(after).toEqual(before);
        throw TEST_ABORT;
      }),
    ).rejects.toBe(TEST_ABORT);
  } finally {
    detach();
  }
  const afterHash = await tap.hash();
  return {
    wire,
    groupCount,
    siblingIndex: wire.findIndex((entry) => entry.kind === "sibling"),
    beforeHash,
    afterHash,
  };
}

async function runR2(holdAfter: number | undefined): Promise<CaseResult> {
  const backend = engine.makeBackend();
  const [store] = await createStoreWithSchema(itemGraph, backend);
  const tag = String(serial++);
  const live = await store.nodes.Item.create({ name: `live-${tag}` });
  const other = await store.nodes.Item.create({ name: `other-${tag}` });
  const tap = pgliteTap(engine.client);
  const beforeHash = await tap.hash();
  const wire: WireEntry[] = [];
  let inGroup = false;
  let groupCount = 0;
  let releaseGate: (() => void) | undefined;
  let gateReached: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    gateReached = resolve;
  });
  const detach = tap.attach(async (text, execute) => {
    if (R2_START.test(text) && !R2_END.test(text)) inGroup = true;
    const kind =
      R2_SIBLING.test(text) ? "sibling"
      : inGroup ? "group"
      : "other";
    if (kind === "group") groupCount += 1;
    wire.push({ text, kind });
    if (R2_END.test(text)) inGroup = false;
    const result = await execute();
    if (kind === "group" && holdAfter === groupCount) {
      gateReached?.();
      await gate;
    }
    return result;
  });
  try {
    await expect(
      store.transaction(async (tx) => {
        const path = tx.nodes.Item.bulkReplaceById([
          { id: live.id, props: { name: "replaced" } },
          { id: `absent-${tag}`, props: { name: "new" } },
        ]);
        let sibling: Promise<unknown> | undefined;
        if (holdAfter !== undefined) {
          await reached;
          sibling = tx.nodes.Item.getById(other.id);
          await new Promise((resolve) => setImmediate(resolve));
          releaseGate?.();
        }
        await path;
        if (sibling !== undefined) await sibling;
        throw TEST_ABORT;
      }),
    ).rejects.toBe(TEST_ABORT);
  } finally {
    detach();
  }
  const afterHash = await tap.hash();
  return {
    wire,
    groupCount,
    siblingIndex: wire.findIndex((entry) => entry.kind === "sibling"),
    beforeHash,
    afterHash,
  };
}

describe("KT-6 real adapter groups", () => {
  it("R1 records four exclusive search statements", async () => {
    const result = await runR1(undefined);
    expect(result.groupCount).toBe(4);
  }, 30_000);
  for (const index of coverage.R1.gates) {
    it(`R1 keeps the PG search group contiguous after ${index}`, async () => {
      expectContiguous(await runR1(index));
    }, 30_000);
  }
  it("R2 records four atomic program statements", async () => {
    const result = await runR2(undefined);
    expect(result.groupCount).toBe(4);
  }, 30_000);
  for (const index of coverage.R2.gates) {
    it(`R2 keeps the atomic program contiguous after ${index}`, async () => {
      expectContiguous(await runR2(index));
    }, 30_000);
  }
});
