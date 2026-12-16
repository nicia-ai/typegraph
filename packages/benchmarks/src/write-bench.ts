/**
 * Write-throughput bench: the cost of getting data INTO TypeGraph.
 *
 * Measures the write shapes the read-oriented perf suite never touches —
 * per-op creates and updates with history off/on, transaction-amortized
 * creates, multi-row bulkCreate, search-indexed (fulltext + vector) creates,
 * and interchange import — on the same lane matrix as the main suite
 * (sqlite memory/file, postgres).
 *
 * Run:
 *   pnpm --filter @nicia-ai/typegraph-benchmarks bench:write
 *   pnpm --filter @nicia-ai/typegraph-benchmarks bench:write:file
 *   POSTGRES_URL=... pnpm --filter @nicia-ai/typegraph-benchmarks bench:write:postgres
 *
 * Results append to reports/history.jsonl as `write:*` labels, normalized
 * to milliseconds per operation so lanes and dataset sizes stay comparable.
 * Report-only: no guardrails yet — write latency is dominated by fsync
 * behavior on the file lane and needs per-machine calibration first.
 */
import {
  FORMAT_VERSION,
  type GraphData,
  importGraph,
  type ImportOptions,
} from "@nicia-ai/typegraph/interchange";
import { createStore } from "@nicia-ai/typegraph";

import { createBackendResources } from "./backend";
import { parseCliOptions } from "./cli";
import { EMBEDDING_DIMENSIONS, perfGraph, type PerfStore } from "./graph";
import { writeHistoryEntry } from "./history";
import { type LatencyRecord } from "./measurements";
import { formatMs, median, nowMs, percentile } from "./utils";

const WARMUP_ITERATIONS = 1;
const SAMPLE_ITERATIONS = 7;

const SINGLE_CREATE_OPS = 200;
const SINGLE_UPDATE_OPS = 200;
const TXN_CREATE_OPS = 200;
const BULK_CREATE_ROWS = 1000;
const DOC_CREATE_OPS = 100;
const IMPORT_NODE_COUNT = 500;
const IMPORT_EDGE_COUNT = 500;

const USER_BIO_BYTES = 1024;
const DOC_BODY_BYTES = 4096;

const USER_BIO = "x".repeat(USER_BIO_BYTES);
const DOC_BODY = "search corpus text ".repeat(
  Math.ceil(DOC_BODY_BYTES / "search corpus text ".length),
);

/** Deterministic RNG (xorshift32) so embeddings are stable across runs. */
function createRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0xff_ff_ff_ff;
  };
}

const embeddingRng = createRng(42);

function buildEmbedding(): number[] {
  return Array.from({ length: EMBEDDING_DIMENSIONS }, () => embeddingRng());
}

/** Monotonic id source so every warmup/sample writes fresh rows. */
let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

const IMPORT_OPTIONS: ImportOptions = {
  onConflict: "error",
  onUnknownProperty: "error",
  validateReferences: true,
  batchSize: 250,
  // The default post-import ANALYZE is skipped here: its cost grows with
  // total database size, which would drift across samples and swamp the
  // per-row import signal this bench isolates.
  refreshStatistics: false,
};

function buildImportPayload(): GraphData {
  const userIds = Array.from({ length: IMPORT_NODE_COUNT }, () =>
    nextId("import-user"),
  );
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    source: { type: "external", description: "write-bench synthetic" },
    nodes: userIds.map((id, index) => ({
      kind: "User",
      id,
      properties: {
        name: `import-${id}`,
        city: index % 3 === 0 ? "San Francisco" : "New York",
        bio: USER_BIO,
      },
    })),
    edges: Array.from({ length: IMPORT_EDGE_COUNT }, (_, index) => ({
      kind: "follows",
      id: nextId("import-follow"),
      from: { kind: "User", id: userIds[index % userIds.length]! },
      to: { kind: "User", id: userIds[(index + 1) % userIds.length]! },
      properties: {},
    })),
  };
}

type WriteShape = Readonly<{
  label: string;
  ops: number;
  history?: true;
  /** Prepares inputs OUTSIDE the timed region; returns the timed run. */
  prepare: (
    store: PerfStore,
  ) => Promise<() => Promise<void>> | (() => Promise<void>);
}>;

function prepareSingleCreate(store: PerfStore): () => Promise<void> {
  const inputs = Array.from({ length: SINGLE_CREATE_OPS }, () => ({
    name: nextId("single"),
    city: "New York",
    bio: USER_BIO,
  }));
  return async () => {
    for (const input of inputs) {
      await store.nodes.User.create(input);
    }
  };
}

async function prepareSingleUpdate(
  store: PerfStore,
): Promise<() => Promise<void>> {
  const inputs = Array.from({ length: SINGLE_UPDATE_OPS }, () => ({
    props: {
      name: nextId("update"),
      city: "New York",
      bio: USER_BIO,
    },
  }));
  const nodes = await store.nodes.User.bulkCreate(inputs);
  return async () => {
    for (const node of nodes) {
      await store.nodes.User.update(node.id, { city: "San Francisco" });
    }
  };
}

/** Verify both recorded versions of a real update before measuring. */
async function assertHistoryCapture(store: PerfStore): Promise<void> {
  const node = await store.nodes.User.create({
    name: nextId("history-check"),
    city: "New York",
    bio: USER_BIO,
  });
  const beforeUpdate = await store.recordedNow();
  await store.nodes.User.update(node.id, { city: "San Francisco" });
  const afterUpdate = await store.recordedNow();
  if (
    beforeUpdate === undefined ||
    afterUpdate === undefined ||
    beforeUpdate === afterUpdate
  ) {
    throw new Error(
      "Write benchmark history check failed: update did not advance recorded time.",
    );
  }
  const before = await store
    .asOfRecorded(beforeUpdate)
    .nodes.User.getById(node.id);
  const after = await store
    .asOfRecorded(afterUpdate)
    .nodes.User.getById(node.id);
  if (before?.city !== "New York" || after?.city !== "San Francisco") {
    throw new Error(
      "Write benchmark history check failed: updated node versions were not recorded.",
    );
  }
}

const EXISTING_SHAPES: readonly WriteShape[] = [
  {
    label: "write:single-create",
    ops: SINGLE_CREATE_OPS,
    prepare: (store) => prepareSingleCreate(store),
  },
  {
    label: "write:txn-create",
    ops: TXN_CREATE_OPS,
    prepare: (store) => {
      const inputs = Array.from({ length: TXN_CREATE_OPS }, () => ({
        name: nextId("txn"),
        city: "New York",
        bio: USER_BIO,
      }));
      return async () => {
        await store.transaction(async (tx) => {
          for (const input of inputs) {
            await tx.nodes.User.create(input);
          }
        });
      };
    },
  },
  {
    label: "write:bulk-create",
    ops: BULK_CREATE_ROWS,
    prepare: (store) => {
      const inputs = Array.from({ length: BULK_CREATE_ROWS }, () => ({
        props: {
          name: nextId("bulk"),
          city: "San Francisco",
          bio: USER_BIO,
        },
      }));
      return async () => {
        await store.nodes.User.bulkCreate(inputs);
      };
    },
  },
  {
    label: "write:doc-create",
    ops: DOC_CREATE_OPS,
    prepare: (store) => {
      const inputs = Array.from({ length: DOC_CREATE_OPS }, () => ({
        title: nextId("doc"),
        body: DOC_BODY,
        category: "bench",
        embedding: buildEmbedding(),
      }));
      return async () => {
        for (const input of inputs) {
          await store.nodes.Doc.create(input);
        }
      };
    },
  },
  {
    // Same rows as write:doc-create but through bulkCreate — the shape
    // that exercises batched sidecar sync (fulltext + embeddings).
    label: "write:bulk-doc-create",
    ops: DOC_CREATE_OPS,
    prepare: (store) => {
      const inputs = Array.from({ length: DOC_CREATE_OPS }, () => ({
        props: {
          title: nextId("bulkdoc"),
          body: DOC_BODY,
          category: "bench",
          embedding: buildEmbedding(),
        },
      }));
      return async () => {
        await store.nodes.Doc.bulkCreate(inputs);
      };
    },
  },
  {
    label: "write:import",
    ops: IMPORT_NODE_COUNT + IMPORT_EDGE_COUNT,
    prepare: (store) => {
      const payload = buildImportPayload();
      return async () => {
        const result = await importGraph(store, payload, IMPORT_OPTIONS);
        if (!result.success) {
          throw new Error(
            `write:import failed: ${JSON.stringify(result.errors[0])}`,
          );
        }
      };
    },
  },
];

// Adjacent off/on rows compare at similar table sizes; updates seed targets alike.
const HISTORY_SHAPES: readonly WriteShape[] = [
  {
    label: "write:create",
    ops: SINGLE_CREATE_OPS,
    prepare: (store) => prepareSingleCreate(store),
  },
  {
    label: "write:create-history",
    ops: SINGLE_CREATE_OPS,
    history: true,
    prepare: (store) => prepareSingleCreate(store),
  },
  {
    label: "write:update",
    ops: SINGLE_UPDATE_OPS,
    prepare: (store) => prepareSingleUpdate(store),
  },
  {
    label: "write:update-history",
    ops: SINGLE_UPDATE_OPS,
    history: true,
    prepare: (store) => prepareSingleUpdate(store),
  },
];

async function measureShape(
  store: PerfStore,
  shape: WriteShape,
): Promise<
  Readonly<{
    perOpMedian: number;
    perOpP95: number;
    samples: readonly number[];
  }>
> {
  for (let index = 0; index < WARMUP_ITERATIONS; index++) {
    const run = await shape.prepare(store);
    await run();
  }
  const samples: number[] = [];
  for (let index = 0; index < SAMPLE_ITERATIONS; index++) {
    const run = await shape.prepare(store);
    const start = nowMs();
    await run();
    samples.push((nowMs() - start) / shape.ops);
  }
  return {
    perOpMedian: median(samples),
    perOpP95: percentile(samples, 0.95),
    samples,
  };
}

async function recordShape(
  store: PerfStore,
  shape: WriteShape,
  latencies: LatencyRecord,
): Promise<void> {
  const { perOpMedian, perOpP95, samples } = await measureShape(store, shape);
  latencies.set(shape.label, {
    median: perOpMedian,
    p95: perOpP95,
    samples,
  });
  const opsPerSecond = perOpMedian > 0 ? Math.round(1000 / perOpMedian) : 0;
  console.log(
    `${shape.label.padEnd(22)} ${formatMs(perOpMedian).padStart(8)}/op  p95 ${formatMs(perOpP95).padStart(8)}/op  (~${opsPerSecond} ops/s, ${shape.ops} ops/sample)`,
  );
}

async function main(argv: readonly string[]): Promise<void> {
  const options = parseCliOptions(argv);
  const storageSuffix =
    options.backend === "sqlite" ? `, storage=${options.sqliteStorage}` : "";
  const driverSuffix =
    options.backend === "postgres" ? `, driver=${options.postgresDriver}` : "";
  console.log(
    `TypeGraph write bench (backend=${options.backend}${driverSuffix}${storageSuffix}, warmup=${WARMUP_ITERATIONS}, samples=${SAMPLE_ITERATIONS})`,
  );
  if (options.runChecks) {
    console.log(
      "(--check has no write guardrails yet — running in report mode)",
    );
  }

  const resources = await createBackendResources(
    options.backend,
    options.postgresDriver,
    options.sqliteStorage,
  );
  if (!resources.hasVectorPredicate) {
    console.log(
      "(no vector strategy on this backend — write:doc-create measures fulltext sync only)",
    );
  }

  try {
    const latencies: LatencyRecord = new Map();
    for (const shape of EXISTING_SHAPES) {
      await recordShape(resources.store, shape, latencies);
    }

    const historyStore = createStore(perfGraph, resources.backend, {
      history: true,
      queryDefaults: { traversalExpansion: "none" },
    });
    await assertHistoryCapture(historyStore);
    for (const shape of HISTORY_SHAPES) {
      await recordShape(
        shape.history === true ? historyStore : resources.store,
        shape,
        latencies,
      );
    }

    const historyPath = writeHistoryEntry({
      backend: options.backend,
      ...(options.backend === "postgres" ?
        { postgresDriver: options.postgresDriver }
      : { sqliteStorage: options.sqliteStorage }),
      scale: options.scale,
      userCount: 0,
      latencies,
    });
    console.log(`\nappended run to ${historyPath}`);
  } finally {
    await resources.close();
  }
}

await main(process.argv.slice(2));
