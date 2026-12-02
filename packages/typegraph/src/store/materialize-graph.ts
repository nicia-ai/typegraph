import { z } from "zod";

import { normalizeGraphCommandIsolation } from "../backend/command-contract";
import {
  sessionIsolationExpression,
  sessionReadsShareOneSnapshot,
} from "../backend/graph-storage";
import { serializedStreamRefusal } from "../backend/serialized-stream-refusal";
import { acquireSerializedStreamLease } from "../backend/transaction-resource";
import {
  type FindNodesByKindParams,
  readOptionsForTransactionOpen,
  type RowProps,
  rowPropsToObject,
} from "../backend/types";
import {
  type EdgeKinds,
  type GraphDef,
  type NodeKinds,
} from "../core/define-graph";
import {
  ConfigurationError,
  UnsupportedBackendCapabilityError,
} from "../errors";
import { sql } from "../query/sql-fragment";
import { asCompiledRowsSql } from "../query/sql-intent";
import { compareCodePoints } from "../utils/compare";
import { requireDefined } from "../utils/presence";
import { resolveTemporalReadParams } from "./collections/temporal-read-params";
import {
  enterOperation,
  openRootTransaction,
  operationEntryBackend,
  type StatementBackend,
} from "./operation-scope";
import { rowToEdge, rowToNode } from "./row-mappers";
import { storeBackend } from "./runtime-port";
import { type Store } from "./store";
import { decodeStoredProps, storedPropsReadPlan } from "./stored-date-revival";
import { type GraphEdgeForKinds, type GraphNodeForKinds } from "./types";

/** Scope and safety cap for a typed graph materialization. */
export type MaterializeGraphOptions<G extends GraphDef> = Readonly<{
  /** Node kinds to read. An omitted filter reads every node kind. */
  nodeKinds?: readonly NodeKinds<G>[];
  /** Edge kinds to read independently of the node filter. */
  edgeKinds?: readonly EdgeKinds<G>[];
  /** Maximum total nodes and edges to return. Exceeding it rejects the read. */
  maxRecords?: number;
}>;

/**
 * The materialized rows of a graph, in ascending ID code-point order within each kind.
 * An empty or filtered-out kind has an empty array.
 */
export type MaterializedGraph<G extends GraphDef> = Readonly<{
  nodes: {
    readonly [Kind in NodeKinds<G>]: readonly GraphNodeForKinds<G, Kind>[];
  };
  edges: {
    readonly [Kind in EdgeKinds<G>]: readonly GraphEdgeForKinds<G, Kind>[];
  };
}>;

const optionsSchema = z
  .strictObject({
    nodeKinds: z.array(z.string()).readonly().optional(),
    edgeKinds: z.array(z.string()).readonly().optional(),
    maxRecords: z.int().nonnegative().optional(),
  })
  .default({});

const PAGE_SIZE = 500;

function selectKinds(
  kinds: Readonly<Record<string, unknown>>,
  selected: readonly string[] | undefined,
  option: "nodeKinds" | "edgeKinds",
): ReadonlySet<string> | undefined {
  if (selected === undefined) return undefined;
  for (const kind of selected) {
    if (!Object.hasOwn(kinds, kind)) {
      throw new ConfigurationError(
        `materializeGraph() received an undeclared kind "${kind}" in ${option}.`,
        { code: "MATERIALIZE_GRAPH_UNKNOWN_KIND", option, kind },
      );
    }
  }
  return new Set(selected);
}

async function assertSnapshotIsolation(
  target: StatementBackend,
  graphId: string,
): Promise<void> {
  const execution = { mode: "interactive-transaction" } as const;
  const expression = sessionIsolationExpression(target, execution);
  const isolationRows =
    expression === undefined ?
      []
    : await target.execute<Readonly<{ transaction_isolation: unknown }>>(
        asCompiledRowsSql(sql`SELECT ${expression} AS "transaction_isolation"`),
      );
  const isolation = normalizeGraphCommandIsolation(
    isolationRows[0]?.transaction_isolation,
  );
  if (!sessionReadsShareOneSnapshot(target, execution, isolation)) {
    throw new UnsupportedBackendCapabilityError(
      "materializeGraph()",
      "repeatableReadSnapshot",
      { graphId, dialect: target.dialect, isolation },
      "Use a backend that provides a snapshot transaction, and on PostgreSQL exposes its effective isolation through fenceSql.",
    );
  }
}

type StoredRow = Readonly<{ id: string; props: RowProps }>;
type KindDefinition = Readonly<{ type: Readonly<{ schema: z.ZodType }> }>;
type PageParams = Required<Pick<FindNodesByKindParams, "kind" | "limit">> &
  Pick<FindNodesByKindParams, "after">;

async function materializeKinds<
  Row extends StoredRow,
  Value extends Readonly<{ id: string }>,
>(
  kinds: Readonly<Record<string, KindDefinition>>,
  selected: ReadonlySet<string> | undefined,
  readPage: (params: PageParams) => Promise<readonly Row[]>,
  mapRow: (row: Row, props: Record<string, unknown>) => Value,
  pageLimit: () => number,
  countRows: (length: number) => void,
): Promise<Record<string, readonly Value[]>> {
  const result: [string, Value[]][] = [];
  for (const [kind, definition] of Object.entries(kinds)) {
    const values: Value[] = [];
    result.push([kind, values]);
    if (selected !== undefined && !selected.has(kind)) continue;

    const plan = storedPropsReadPlan(definition.type.schema);
    let after: string | undefined;
    for (;;) {
      const limit = pageLimit();
      const rows = await readPage({
        kind,
        limit,
        ...(after === undefined ? {} : { after }),
      });
      countRows(rows.length);
      for (const row of rows) {
        values.push(
          mapRow(row, decodeStoredProps(plan, rowPropsToObject(row.props))),
        );
      }
      if (rows.length < limit) break;
      after = requireDefined(rows.at(-1)).id;
    }
    // The keyset follows the database's collation. Sort only after the last
    // page so every cursor still belongs to that collation.
    values.sort((left, right) => compareCodePoints(left.id, right.id));
  }
  return Object.fromEntries(result);
}

/**
 * Load a graph's typed node and edge arrays in one read-only snapshot.
 *
 * The graph's default temporal mode applies to the entire read at one instant.
 * Properties use the stored write output with date values revived from their
 * declared schema output types. Each kind is keyset-paged by ID and returned in
 * Unicode code-point order.
 *
 * @throws UnsupportedBackendCapabilityError if a stable transaction is unavailable
 * @throws ConfigurationError if an option is invalid or the record cap is exceeded
 */
export async function materializeGraph<G extends GraphDef>(
  store: Store<G>,
  options?: MaterializeGraphOptions<NoInfer<G>>,
): Promise<MaterializedGraph<G>> {
  const parsed = optionsSchema.safeParse(options);
  if (!parsed.success) {
    throw new ConfigurationError(
      "materializeGraph() received invalid options.",
      {
        code: "MATERIALIZE_GRAPH_INVALID_OPTIONS",
        issues: parsed.error.issues,
      },
      { cause: parsed.error },
    );
  }
  const { graph, graphId } = store;
  const nodeKinds = selectKinds(
    graph.nodes,
    parsed.data.nodeKinds,
    "nodeKinds",
  );
  const edgeKinds = selectKinds(
    graph.edges,
    parsed.data.edgeKinds,
    "edgeKinds",
  );
  const maxRecords = parsed.data.maxRecords;
  const backend = storeBackend(store);
  if (!backend.capabilities.execution.interactiveTransactions) {
    throw new UnsupportedBackendCapabilityError(
      "materializeGraph()",
      "execution.interactiveTransactions",
      { graphId, dialect: backend.dialect },
    );
  }

  const lease = acquireSerializedStreamLease(backend, "materialize-snapshot");
  if (!lease.acquired) {
    throw serializedStreamRefusal({
      graphId,
      requested: "materialize-snapshot",
      heldBy: lease.heldBy,
    });
  }
  try {
    return await openRootTransaction(
      backend,
      async (session) => {
        const target = operationEntryBackend(enterOperation(session));
        await assertSnapshotIsolation(target, graphId);
        const temporal = resolveTemporalReadParams(
          undefined,
          graph.defaults.temporalMode,
        );
        const readParams = { graphId, ...temporal, orderBy: "id" } as const;
        let recordCount = 0;
        // A single extra row proves overflow. At the exact cap, later pages
        // and kinds still get a one-row probe so the result is never truncated.
        const pageLimit = (): number =>
          maxRecords === undefined ? PAGE_SIZE : (
            Math.min(PAGE_SIZE, maxRecords - recordCount + 1)
          );
        const countRows = (length: number): void => {
          recordCount += length;
          if (maxRecords === undefined || recordCount <= maxRecords) return;
          throw new ConfigurationError(
            `materializeGraph() exceeded maxRecords (${maxRecords}).`,
            { code: "MATERIALIZE_GRAPH_LIMIT_EXCEEDED", graphId, maxRecords },
            { suggestion: "Select fewer kinds or raise maxRecords." },
          );
        };

        const nodes = await materializeKinds(
          graph.nodes,
          nodeKinds,
          (params) => target.findNodesByKind({ ...readParams, ...params }),
          rowToNode,
          pageLimit,
          countRows,
        );
        const edges = await materializeKinds(
          graph.edges,
          edgeKinds,
          (params) => target.findEdgesByKind({ ...readParams, ...params }),
          rowToEdge,
          pageLimit,
          countRows,
        );

        // Each map key is a declared kind and every row was read by that kind.
        return { nodes, edges } as MaterializedGraph<G>;
      },
      readOptionsForTransactionOpen(backend, {
        isolationLevel: "repeatable_read",
        accessMode: "read_only",
      })?.transaction,
    );
  } finally {
    lease.release();
  }
}
