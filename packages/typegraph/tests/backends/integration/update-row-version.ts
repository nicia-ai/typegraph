/**
 * A node update's row write is bound to the row version it was planned from.
 *
 * Every update entry point reads the row, merges or replaces its props and
 * plans its uniqueness claim transition from what it read, then writes. Under
 * PostgreSQL READ COMMITTED another session can commit a write to the same row
 * in between. An UPDATE predicated on identity alone then writes the props it
 * computed from the superseded row back over the newer one, with claims
 * planned for neither: the row holds one unique value while its claim names
 * another, and a create of the stored value is admitted as if it were free.
 *
 * Each entry point here is run across such a write, and the case asserts what
 * survived: the stored row, the live claim rows (read straight from the claim
 * relation), that a create of the stored value is refused and that the value
 * the row no longer holds is free. The rule each entry point follows when the
 * version moved is stated by its case:
 *
 * - a patch (`update`, `upsertById`, `bulkUpsertById`) re-reads the row and
 *   re-applies the fields it names to it, so the concurrent write survives
 *   wherever the patch did not name a field;
 * - a whole-row replace (`bulkReplaceById`) states every field, so it re-reads
 *   only to plan its claims from the row it replaces and stores its own row;
 * - an `importGraph` overwrite (`onConflict: "update"`) refuses the row with
 *   its per-row `INTERCHANGE_NODE_UPDATE_TARGET_CHANGED` error and leaves the
 *   concurrent write in place: its window verdict was judged against the row
 *   it read, and import reports a row that moved rather than re-judging it.
 *
 * Two constructions of the concurrent write:
 *
 * - INJECTED, on every lane: the first read of the row after arming returns
 *   and then the same session commits a move of the row's unique value (with
 *   the version increment every store write makes) before the entry point's
 *   own write — the schedule READ COMMITTED allows.
 * - TWO CONNECTIONS, on the server PostgreSQL lanes: one connection moves the
 *   value inside a transaction it holds open; the entry point runs on another
 *   connection, reads the committed row and parks on the row lock; the holder
 *   commits only once that wait is observed.
 *
 * REVERT CHECK (SQLite and PGlite lanes, injected form): on main, every
 * `update`, `upsertById` and per-row `bulkUpsertById` case fails (the row
 * keeps the superseded value, its claim names the other one, and a duplicate
 * of the stored value is admitted), the import cases fail with the row
 * overwritten instead of refused, the provenance reopen revives the superseded
 * props, and the ignoring backend is not refused. With only the predicate
 * removed from `buildUpdateNode` the same cases fail except the
 * ignoring-backend ones, which strip the predicate themselves and guard the
 * returned-version check (moving that check back inside the gated write fails
 * the caught-refusal case). The resolved-batch `bulkUpsertById` and injected
 * `bulkReplaceById` cases pass on main: that statement already gates on the
 * version, and they guard it; the two-connection `bulkReplaceById` cases
 * failed on both server drivers until the atomic replacement released a
 * second time after its row statements. The create-on-tombstone and the
 * resurrecting-upsert cases pass on main (no version fence to miss) and fail
 * when the retry gives up or stops resurrecting; they guard the convergence,
 * as the reopen case does. The lost-race cases ("leaves the winner's claim
 * live") fail when compensation gives back every claimed key.
 *
 * A third construction, the SAME-MILLISECOND RECREATE: the row is hard deleted
 * and created again under its id, holding the moved value, with the
 * application clock pinned, so the new row equals the one read on id,
 * version, created_at, updated_at and valid_from. On the PR head before the
 * props predicate, every recreate case fails except `bulkReplaceById` and the
 * same-props one; with only the props conjunct removed from
 * `expectedNodeRowPredicate` the single-row cases fail, and with only the two
 * batch statements' conjuncts removed the resolved `bulkUpsertById` cases
 * fail.
 *
 * CONTROLS, labelled `control` in their names, pass on main and guard that
 * they keep passing: the injected `bulkReplaceById` cases (it re-plans its
 * claims from the row it replaces), the injected resolved `bulkUpsertById`
 * move (its statement already gated on the version) and the same-props
 * recreate. The SQLite two-connection cases in
 * `tests/backends/sqlite/update-row-version-two-connections.test.ts` are
 * controls too: SQLite's one writer refuses the other session busy.
 *
 * The undeclared-backend cases fail on the PR head before the declared
 * capability (the refusal came after the write, and a caught one committed
 * the stale row with its claim transition planned from the superseded row);
 * the import-cache case aborts the import with a `UniquenessError` without
 * `reconcileRefusedNodeUpdate`.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  type CheckUniqueBatchParams,
  type NodeRow,
  rowPropsToJsonText,
  rowPropsToObject,
  type TransactionBackend,
  type UpdateNodeParams,
} from "../../../src/backend/types";
import { computeUniqueKey } from "../../../src/constraints";
import { FORMAT_VERSION, importGraph } from "../../../src/interchange";
import { createRetractionCapability } from "../../../src/provenance";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledStatementSql,
} from "../../../src/query/sql-intent";
import { requireDefined } from "../../../src/utils/presence";
import { createGate } from "../../concurrency-utils";
import { type IntegrationTestContext } from "./test-context";

const RvEvent = defineNode("RvEvent", {
  schema: z.object({ name: z.string(), at: z.date() }),
});

/** A date reached through a pipe: its input is text, its output a `Date`. */
const RvPipedEvent = defineNode("RvPipedEvent", {
  schema: z.object({ name: z.string(), at: z.string().pipe(z.coerce.date()) }),
});

const RvTag = defineNode("RvTag", {
  schema: z.object({ name: z.string(), code: z.string() }),
});

const RvSource = defineNode("RvSource", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});

const RvJustification = defineNode("RvJustification", {
  schema: z.object({ label: z.string() }),
});

const rvPremiseOf = defineEdge("rvPremiseOf");
const rvDerives = defineEdge("rvDerives");

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      RvEvent: {
        type: RvEvent,
        unique: [
          {
            name: "RvEvent_at",
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      RvPipedEvent: {
        type: RvPipedEvent,
        unique: [
          {
            name: "RvPipedEvent_at",
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      RvTag: {
        type: RvTag,
        unique: [
          {
            name: "RvTag_code",
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      RvSource: { type: RvSource },
      RvJustification: { type: RvJustification },
    },
    edges: {
      rvPremiseOf: {
        type: rvPremiseOf,
        from: [RvSource],
        to: [RvJustification],
      },
      rvDerives: { type: rvDerives, from: [RvJustification], to: [RvTag] },
    },
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `update_row_version_${graphIdCounter}`;
}

type RvGraph = ReturnType<typeof buildGraph>;
type RvStore = Awaited<ReturnType<typeof createStoreWithSchema<RvGraph>>>[0];
type RvKind = "RvEvent" | "RvPipedEvent" | "RvTag";

/**
 * One unique field and the two values a case moves it between: `before` is
 * what the row is created with, `after` what the concurrent write moves it to.
 */
type UniqueShape = Readonly<{
  name: string;
  kind: RvKind;
  constraintName: string;
  field: "at" | "code";
  before: unknown;
  after: unknown;
  /** The value as an interchange document or a stored row spells it. */
  asJson: (value: unknown) => string;
  /** The value the kind's schema produces from `value`, which claims are keyed from. */
  validated: (value: unknown) => unknown;
  /**
   * Whether an interchange document can state the value. A `z.date()` field
   * cannot: the document carries text, which the schema refuses before the
   * import reads the row.
   */
  importable: boolean;
}>;

const SHAPES: readonly UniqueShape[] = [
  {
    name: "a unique z.date() field",
    kind: "RvEvent",
    constraintName: "RvEvent_at",
    field: "at",
    before: new Date("2024-01-01T00:00:00.000Z"),
    after: new Date("2024-01-02T00:00:00.000Z"),
    asJson: (value) => new Date(String(value)).toISOString(),
    validated: (value) => value,
    importable: false,
  },
  {
    name: "a unique text-to-date piped field",
    kind: "RvPipedEvent",
    constraintName: "RvPipedEvent_at",
    field: "at",
    before: "2024-01-01T00:00:00.000Z",
    after: "2024-01-02T00:00:00.000Z",
    asJson: (value) => new Date(String(value)).toISOString(),
    validated: (value) => new Date(String(value)),
    importable: true,
  },
  {
    name: "a unique z.string() field",
    kind: "RvTag",
    constraintName: "RvTag_code",
    field: "code",
    before: "code-1",
    after: "code-2",
    asJson: String,
    validated: (value) => value,
    importable: true,
  },
];

const ROW_ID = "row";

/** The collection surface every case drives; both kinds share it. */
type RvCollection = Readonly<{
  create: (props: never, options?: { id?: string }) => Promise<unknown>;
  getById: (id: never) => Promise<Record<string, unknown> | undefined>;
  update: (id: never, props: never) => Promise<unknown>;
  upsertById: (id: string, props: never) => Promise<unknown>;
  bulkUpsertById: (
    items: readonly Readonly<{ id: string; props: never; validTo?: string }>[],
  ) => Promise<unknown>;
  bulkReplaceById: (
    items: readonly Readonly<{ id: string; props: never }>[],
  ) => Promise<unknown>;
}>;

function collection(store: RvStore, kind: RvKind): RvCollection {
  return store.nodes[kind];
}

function rowProps(
  shape: UniqueShape,
  name: string,
  value: unknown,
): Record<string, unknown> {
  return { name, [shape.field]: value };
}

/**
 * What an entry point is expected to leave: whose value of the unique field
 * the row stores, the name it stores, and what the call itself returned.
 */
type EntryExpectation = Readonly<{
  value: "before" | "after";
  name: string;
  outcome: string;
}>;

type EntryPoint = Readonly<{
  name: string;
  /** The rule this entry point follows when the version moved. */
  rule: string;
  appliesTo: (shape: UniqueShape) => boolean;
  /**
   * How many of the entry point's in-transaction reads of the row precede the
   * one its write is planned from.
   */
  plannedFromRead: number;
  /**
   * The injected schedules this entry point already survives on main: a case
   * of one is a CONTROL, labelled so, which passes without the row-version
   * change and guards that it keeps passing. The resolved `bulkUpsertById`
   * statement already gated on the version; `bulkReplaceById` re-plans its
   * claims from the row it replaces.
   */
  controls?: Readonly<{ move?: true; recreate?: true }>;
  run: (store: RvStore, shape: UniqueShape) => Promise<string>;
  expected: EntryExpectation;
}>;

/** Whether a write was refused, by error name, or completed. */
async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

const RENAMED = "renamed";

/** A patch of the unrelated field, as `update` issues it. */
function entryOutcome(store: RvStore, shape: UniqueShape): Promise<string> {
  return outcome(() =>
    collection(store, shape.kind).update(
      ROW_ID as never,
      { name: RENAMED } as never,
    ),
  );
}

const ENTRY_POINTS: readonly EntryPoint[] = [
  {
    name: "update",
    rule: "re-applies its patch to the current row",
    appliesTo: () => true,
    plannedFromRead: 0,
    run: (store, shape) =>
      outcome(() =>
        collection(store, shape.kind).update(
          ROW_ID as never,
          { name: RENAMED } as never,
        ),
      ),
    expected: { value: "after", name: RENAMED, outcome: "written" },
  },
  {
    name: "upsertById",
    rule: "re-applies its patch to the current row",
    appliesTo: () => true,
    plannedFromRead: 0,
    run: (store, shape) =>
      outcome(() =>
        collection(store, shape.kind).upsertById(ROW_ID, {
          name: RENAMED,
        } as never),
      ),
    expected: { value: "after", name: RENAMED, outcome: "written" },
  },
  {
    name: "bulkUpsertById",
    rule: "re-applies its patch to the current row",
    appliesTo: () => true,
    plannedFromRead: 1,
    controls: { move: true },
    run: (store, shape) =>
      outcome(() =>
        collection(store, shape.kind).bulkUpsertById([
          { id: ROW_ID, props: { name: RENAMED } as never },
        ]),
      ),
    expected: { value: "after", name: RENAMED, outcome: "written" },
  },
  {
    // A stated window end takes the batch off its version-gated resolved
    // statement and onto one row write per entry.
    name: "bulkUpsertById with a stated validTo",
    rule: "re-applies its patch to the current row",
    appliesTo: () => true,
    plannedFromRead: 1,
    run: (store, shape) =>
      outcome(() =>
        collection(store, shape.kind).bulkUpsertById([
          {
            id: ROW_ID,
            props: { name: RENAMED } as never,
            validTo: "2999-01-01T00:00:00.000Z",
          },
        ]),
      ),
    expected: { value: "after", name: RENAMED, outcome: "written" },
  },
  {
    name: "bulkReplaceById",
    rule: "stores its whole row, with claims planned from the current row",
    appliesTo: () => true,
    plannedFromRead: 1,
    controls: { move: true, recreate: true },
    run: (store, shape) =>
      outcome(() =>
        collection(store, shape.kind).bulkReplaceById([
          {
            id: ROW_ID,
            props: rowProps(shape, RENAMED, shape.before) as never,
          },
        ]),
      ),
    expected: { value: "before", name: RENAMED, outcome: "written" },
  },
  {
    name: "importGraph onConflict update",
    rule: "refuses the row and leaves the concurrent write in place",
    appliesTo: (shape) => shape.importable,
    plannedFromRead: 0,
    run: async (store, shape) => {
      const result = await importGraph(
        store,
        {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "update row version" },
          nodes: [
            {
              kind: shape.kind,
              id: ROW_ID,
              properties: {
                name: RENAMED,
                [shape.field]: shape.asJson(shape.before),
              },
            },
          ],
          edges: [],
        },
        { onConflict: "update", onUnknownProperty: "error" },
      );
      return result.errors.length === 0 ?
          "written"
        : result.errors
            .map((entry) => entry.error.split(":")[0] ?? entry.error)
            .join(", ");
    },
    expected: {
      value: "after",
      name: "row",
      outcome: "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED",
    },
  },
];

type LiveClaim = Readonly<{
  constraint_name: string;
  key: string;
  node_id: string;
}>;

function keyOf(shape: UniqueShape, value: unknown): string {
  return computeUniqueKey(
    { [shape.field]: shape.validated(value) },
    [shape.field],
    "binary",
  );
}

function claimOf(shape: UniqueShape, value: unknown): LiveClaim {
  return {
    constraint_name: shape.constraintName,
    key: keyOf(shape, value),
    node_id: ROW_ID,
  };
}

/** Every live claim of one constraint, read straight from the claim relation. */
async function liveClaims(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  constraintName: string,
): Promise<readonly LiveClaim[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<LiveClaim>(
    asCompiledRowsSql(sql`
      SELECT constraint_name, key, node_id
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${constraintName}
        AND deleted_at IS NULL
      ORDER BY node_id
    `),
  );
  return rows.map((row) => ({
    constraint_name: row.constraint_name,
    key: row.key,
    node_id: row.node_id,
  }));
}

/**
 * What survived a case: the stored row, the live claims, and whether a create
 * of the stored value is refused while a create of the value the row does not
 * hold is admitted.
 */
async function survivingState(
  store: RvStore,
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  shape: UniqueShape,
) {
  const nodes = collection(store, shape.kind);
  const stored = requireDefined(await nodes.getById(ROW_ID as never));
  const storedValue = shape.asJson(stored[shape.field]);
  const holdsBefore = storedValue === shape.asJson(shape.before);
  const heldValue = holdsBefore ? shape.before : shape.after;
  const otherValue = holdsBefore ? shape.after : shape.before;
  return {
    name: stored["name"],
    value: storedValue,
    claims: await liveClaims(backend, store.graphId, shape.constraintName),
    duplicate: await outcome(() =>
      nodes.create(rowProps(shape, "duplicate", heldValue) as never),
    ),
    vacated: await outcome(() =>
      nodes.create(rowProps(shape, "vacated", otherValue) as never),
    ),
  };
}

function expectedState(shape: UniqueShape, expected: EntryExpectation) {
  const value = expected.value === "before" ? shape.before : shape.after;
  return {
    name: expected.name,
    value: shape.asJson(value),
    claims: [claimOf(shape, value)],
    duplicate: "UniquenessError",
    vacated: "written",
  };
}

/**
 * A backend whose next read of the row inside a write transaction, once armed,
 * returns and then commits a move of the row's unique value on the same target
 * — a store update's row write and claim transition, version increment
 * included — before the reader acts on what it read. Only a read through a
 * transaction counts: an entry point's autocommit probe before its write
 * transaction (`upsertById`'s) is not the read its write is planned from.
 */
function createReadInterleaver(
  backend: GraphBackend,
  intervene: (target: GraphBackend | TransactionBackend) => Promise<void>,
) {
  const state = { armed: false, skip: 0 };
  async function afterRead(
    target: GraphBackend | TransactionBackend,
    ids: readonly string[],
  ): Promise<void> {
    if (!state.armed || !ids.includes(ROW_ID)) return;
    if (state.skip > 0) {
      state.skip -= 1;
      return;
    }
    state.armed = false;
    await intervene(target);
  }
  function interleaved<B extends GraphBackend | TransactionBackend>(target: B) {
    const getNodes = target.getNodes;
    return deriveBackend(target, {
      getNode: async (graphId: string, kind: string, id: string) => {
        const row = await target.getNode(graphId, kind, id);
        await afterRead(target, [id]);
        return row;
      },
      ...(getNodes === undefined ?
        {}
      : {
          getNodes: async (graphId: string, kind: string, ids: string[]) => {
            const rows = await getNodes(graphId, kind, ids);
            await afterRead(target, ids);
            return rows;
          },
        }),
    } as never);
  }
  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(interleaved(tx)), options),
    }),
    /** Interleaves after the read that follows `skip` earlier reads of the row. */
    arm: (skip: number) => {
      state.armed = true;
      state.skip = skip;
    },
    fired: () => !state.armed,
  };
}

/**
 * A backend whose next in-transaction uniqueness probe of `key`, once armed,
 * returns and then runs `intervene` on the same target: a peer that commits
 * the same key move for the same node between a writer's probe and its claim.
 * The probe saw the key free; the claim then finds it held by this very node.
 */
function createProbeInterleaver(
  backend: GraphBackend,
  key: string,
  intervene: (target: GraphBackend | TransactionBackend) => Promise<void>,
) {
  const state = { armed: false };
  async function afterProbe(
    target: GraphBackend | TransactionBackend,
    keys: readonly string[],
  ): Promise<void> {
    if (!state.armed || !keys.includes(key)) return;
    state.armed = false;
    await intervene(target);
  }
  function interleaved<B extends GraphBackend | TransactionBackend>(target: B) {
    const checkUniqueBatch = target.checkUniqueBatch;
    return deriveBackend(target, {
      checkUnique: async (
        params: Parameters<GraphBackend["checkUnique"]>[0],
      ) => {
        const row = await target.checkUnique(params);
        await afterProbe(target, [params.key]);
        return row;
      },
      ...(checkUniqueBatch === undefined ?
        {}
      : {
          checkUniqueBatch: async (params: CheckUniqueBatchParams) => {
            const rows = await checkUniqueBatch(params);
            await afterProbe(target, params.keys);
            return rows;
          },
        }),
    } as never);
  }
  return {
    backend: deriveBackend(backend, {
      transaction: (fn, options) =>
        backend.transaction((tx) => fn(interleaved(tx)), options),
    }),
    arm: () => {
      state.armed = true;
    },
    fired: () => !state.armed,
  };
}

/**
 * Rewrites the row's stored props while it stays deleted, with the version
 * increment every write makes: what a revive, an update and a delete by
 * another session leave behind. A tombstone holds no live claim, so there is
 * no claim to move.
 */
function tombstoneRewrite(graphId: string, props: Record<string, unknown>) {
  return async (target: GraphBackend | TransactionBackend): Promise<void> => {
    const nodes = createSqlSchema(target.tableNames).nodesTable;
    await requireDefined(target.executeStatement)(
      asCompiledStatementSql(sql`
        UPDATE ${nodes}
        SET props = ${JSON.stringify(props)}, version = version + 1
        WHERE graph_id = ${graphId} AND kind = 'RvTag' AND id = ${ROW_ID}
      `),
    );
  };
}

/**
 * Hard-deletes the row and creates it again under the same id holding the
 * moved value, with its claim: what a `hardDelete` and a `create` by another
 * session leave behind. The new row starts again at version 1.
 */
function recreateIntervention(graphId: string, shape: UniqueShape) {
  return async (target: GraphBackend | TransactionBackend): Promise<void> => {
    await target.hardDeleteNode({ graphId, kind: shape.kind, id: ROW_ID });
    await target.insertNode({
      graphId,
      kind: shape.kind,
      id: ROW_ID,
      props: { name: "row", [shape.field]: shape.asJson(shape.after) },
    });
    await target.insertUnique({
      graphId,
      nodeKind: shape.kind,
      constraintName: shape.constraintName,
      key: keyOf(shape, shape.after),
      concreteKind: shape.kind,
      nodeId: ROW_ID,
    });
  };
}

function moveIntervention(graphId: string, shape: UniqueShape) {
  const claimRow = (value: unknown) => ({
    graphId,
    nodeKind: shape.kind,
    constraintName: shape.constraintName,
    key: keyOf(shape, value),
    concreteKind: shape.kind,
    nodeId: ROW_ID,
  });
  return async (target: GraphBackend | TransactionBackend): Promise<void> => {
    await target.updateNode({
      graphId,
      kind: shape.kind,
      id: ROW_ID,
      props: { name: "row", [shape.field]: shape.asJson(shape.after) },
      incrementVersion: true,
    });
    await target.insertUnique(claimRow(shape.after));
    await target.deleteUnique(claimRow(shape.before));
  };
}

type CountRow = Readonly<{ count: string | number }>;

/**
 * Runs `operation` on one connection while another holds, uncommitted, a move
 * of the row's unique value to `after`, and lets that writer commit only once
 * the operation is observed waiting on a lock. The operation therefore read
 * the row as it was before the move, and its write lands after the move.
 */
async function raceAgainstHeldMove(
  context: IntegrationTestContext,
  store: RvStore,
  shape: UniqueShape,
  operation: () => Promise<string>,
): Promise<Readonly<{ holder: string; contender: string }>> {
  const reached = createGate();
  const release = createGate();
  const holding = outcome(() =>
    store.transaction(async (tx) => {
      const nodes = tx.nodes[shape.kind] as unknown as RvCollection;
      await nodes.update(
        ROW_ID as never,
        { [shape.field]: shape.after } as never,
      );
      reached.open();
      await release.opened;
    }),
  );
  await reached.opened;
  const operating = operation();
  try {
    await vi.waitFor(
      async () => {
        const rows = await context.getBackend().execute<CountRow>(
          asCompiledRowsSql(sql`
            SELECT count(*) AS count FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock'
          `),
        );
        expect(Number(requireDefined(rows[0]).count)).toBe(1);
      },
      { timeout: 5000 },
    );
  } finally {
    release.open();
  }
  return { holder: await holding, contender: await operating };
}

/** The columns, other than its props, that could tell two incarnations of a row apart. */
type IncarnationFields = Readonly<{
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  valid_from: string | undefined;
}>;

function incarnationFields(
  row: Awaited<ReturnType<GraphBackend["getNode"]>>,
): IncarnationFields {
  const present = requireDefined(row);
  return {
    id: present.id,
    version: present.version,
    created_at: present.created_at,
    updated_at: present.updated_at,
    valid_from: present.valid_from,
  };
}

/** Runs `run` with the application clock held at one instant. */
async function withPinnedClock<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-03-04T05:06:07.089Z"));
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * A port whose `updateNode` drops the read-row predicate before the statement:
 * a custom backend written before the predicate existed. `declares` is whether
 * its overlay restates `capabilities` (and so the base's
 * `nodeUpdatePrecondition`): restated, it is a backend that declares the
 * capability and does not honor it; not restated, the derivation withdraws the
 * declaration, as it does for any overlay that replaces `updateNode`.
 */
function ignoringExpectedVersion(
  backend: GraphBackend,
  declares: boolean,
): GraphBackend {
  function stripped<B extends GraphBackend | TransactionBackend>(target: B) {
    return deriveBackend(target, {
      ...(declares ? { capabilities: target.capabilities } : {}),
      updateNode: (params: UpdateNodeParams) => {
        const {
          expectedVersion: _ignoredVersion,
          expectedProps: _ignoredProps,
          ...unfenced
        } = params;
        return target.updateNode(unfenced);
      },
    } as never);
  }
  return deriveBackend(stripped(backend), {
    transaction: (fn, options) =>
      backend.transaction((tx) => fn(stripped(tx)), options),
  });
}

/** An error's name and its `details.code`, or `"written"`. */
async function refusal(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    if (!(error instanceof Error)) return String(error);
    const code = (error as { details?: { code?: unknown } }).details?.code;
    return typeof code === "string" ? `${error.name}: ${code}` : error.name;
  }
}

/** A row created holding `code-1`, and that row as the backend reads it. */
async function seeded(
  context: IntegrationTestContext,
): Promise<
  Readonly<{ graphId: string; backend: GraphBackend; read: NodeRow }>
> {
  const graphId = nextGraphId();
  const [store] = await createStoreWithSchema(
    buildGraph(graphId),
    context.getBackend(),
  );
  await store.nodes.RvTag.create(
    { name: "row", code: "code-1" },
    { id: ROW_ID },
  );
  const backend = context.getBackend();
  return {
    graphId,
    backend,
    read: requireDefined(await backend.getNode(graphId, "RvTag", ROW_ID)),
  };
}

async function replaceInPlace(
  backend: GraphBackend,
  graphId: string,
): Promise<void> {
  const nodes = createSqlSchema(backend.tableNames).nodesTable;
  await requireDefined(backend.executeStatement)(
    asCompiledStatementSql(sql`
      UPDATE ${nodes}
      SET props = ${JSON.stringify({ name: "row", code: "code-2" })}
      WHERE graph_id = ${graphId} AND kind = 'RvTag' AND id = ${ROW_ID}
    `),
  );
}

export function registerUpdateRowVersionIntegrationTests(
  context: IntegrationTestContext,
): void {
  // The declaration is data; what it promises is the statement. Each bundled
  // backend and driver declares it, root and transaction alike, and its
  // conditional writes are run here against rows that match, that moved
  // (another version) and that were replaced in place (same version, other
  // props — what a same-millisecond hard delete and recreate leaves).
  describe("a bundled backend applies the node update precondition it declares", () => {
    it("declares it on the root backend and on a transaction backend", async () => {
      const backend = context.getBackend();
      const inTransaction = await backend.transaction((tx) =>
        Promise.resolve(tx.capabilities.nodeUpdatePrecondition),
      );
      expect({
        root: backend.capabilities.nodeUpdatePrecondition,
        transaction: inTransaction,
      }).toEqual({
        root: "version-and-props",
        transaction: "version-and-props",
      });
    });

    for (const target of [
      { name: "the row it read", moves: "none" },
      { name: "a row that moved to another version", moves: "version" },
      // Same props, next version: guards the version conjunct on its own.
      {
        name: "a row rewritten with the same props at the next version",
        moves: "version-only",
      },
      {
        name: "a row replaced in place at the same version",
        moves: "props",
      },
    ] as const) {
      it(`updateNode stated against ${target.name} ${target.moves === "none" ? "writes it" : "matches nothing"}`, async () => {
        const { graphId, backend, read } = await seeded(context);
        if (target.moves === "version") {
          await backend.updateNode({
            graphId,
            kind: "RvTag",
            id: ROW_ID,
            props: { name: "row", code: "code-2" },
            incrementVersion: true,
          });
        }
        if (target.moves === "props") await replaceInPlace(backend, graphId);
        if (target.moves === "version-only") {
          await backend.updateNode({
            graphId,
            kind: "RvTag",
            id: ROW_ID,
            props: rowPropsToObject(read.props),
            incrementVersion: true,
          });
        }

        const written = await refusal(() =>
          backend.updateNode({
            graphId,
            kind: "RvTag",
            id: ROW_ID,
            props: { name: RENAMED, code: "code-1" },
            expectedVersion: read.version,
            expectedProps: rowPropsToJsonText(read.props),
            incrementVersion: true,
          }),
        );
        const stored = requireDefined(
          await backend.getNode(graphId, "RvTag", ROW_ID),
        );
        expect({
          written,
          name: rowPropsToObject(stored.props)["name"],
        }).toEqual(
          target.moves === "none" ?
            { written: "written", name: RENAMED }
          : { written: "DatabaseOperationError", name: "row" },
        );
      });

      it(`updateResolvedNodesBatch stated against ${target.name} ${target.moves === "none" ? "writes it" : "writes nothing"}`, async () => {
        const { graphId, backend, read } = await seeded(context);
        if (target.moves === "version") {
          await backend.updateNode({
            graphId,
            kind: "RvTag",
            id: ROW_ID,
            props: { name: "row", code: "code-2" },
            incrementVersion: true,
          });
        }
        if (target.moves === "props") await replaceInPlace(backend, graphId);
        if (target.moves === "version-only") {
          await backend.updateNode({
            graphId,
            kind: "RvTag",
            id: ROW_ID,
            props: rowPropsToObject(read.props),
            incrementVersion: true,
          });
        }

        const rows = await backend.transaction((tx) =>
          requireDefined(tx.updateResolvedNodesBatch)({
            entries: [
              {
                graphId,
                kind: "RvTag",
                id: ROW_ID,
                props: { name: RENAMED, code: "code-1" },
                expectedVersion: read.version,
                expectedProps: rowPropsToJsonText(read.props),
              },
            ],
          }),
        );
        const stored = requireDefined(
          await backend.getNode(graphId, "RvTag", ROW_ID),
        );
        expect({
          written: rows.length,
          name: rowPropsToObject(stored.props)["name"],
        }).toEqual(
          target.moves === "none" ?
            { written: 1, name: RENAMED }
          : { written: 0, name: "row" },
        );
      });
    }
  });

  describe("a node update is bound to the row version it was planned from", () => {
    // The backstop: a backend that DECLARES the capability and ignores the
    // predicate is caught by the returned row's version, after the write.
    it("a backend that declares the precondition but ignores it is refused and nothing it wrote survives", async () => {
      const shape = requireDefined(SHAPES[0]);
      const graphId = nextGraphId();
      const interleaver = createReadInterleaver(
        ignoringExpectedVersion(context.getBackend(), true),
        moveIntervention(graphId, shape),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      await collection(store, shape.kind).create(
        rowProps(shape, "row", shape.before) as never,
        { id: ROW_ID },
      );

      interleaver.arm(0);
      const refused = await collection(store, shape.kind)
        .update(ROW_ID as never, { name: RENAMED } as never)
        .then(
          () => "written",
          (error: unknown) =>
            error instanceof Error ?
              `${error.name}: ${String((error as { details?: { operation?: unknown } }).details?.operation)}`
            : String(error),
        );

      // The refusal aborted the write's transaction, which held the
      // interleaved move too: the row and its claims are as created.
      expect({
        outcome: refused,
        ...(await survivingState(store, interleaver.backend, shape)),
      }).toEqual({
        outcome: "ConfigurationError: updateNode",
        ...expectedState(shape, {
          value: "before",
          name: "row",
          outcome: "",
        }),
      });
    });

    // A backend that does not declare the capability is refused before the
    // update issues a statement, so a caller that catches the refusal and
    // commits commits nothing of it. A check of the returned row could not
    // do that: it runs once the row is written. The unrelated-field patch is
    // the shape that check let through: the stale write restores the old
    // unique value with an empty claim transition, and the claim the moved row
    // took stays live.
    for (const patch of [
      { name: "an unrelated field", props: { name: RENAMED } },
      { name: "the unique field", props: { code: "code-3" } },
    ] as const) {
      it(`a node update through a backend that does not declare the precondition, patching ${patch.name}, is refused before any statement and a caught refusal commits nothing`, async () => {
        const shape = requireDefined(
          SHAPES.find((candidate) => candidate.kind === "RvTag"),
        );
        const graphId = nextGraphId();
        const interleaver = createReadInterleaver(
          ignoringExpectedVersion(context.getBackend(), false),
          moveIntervention(graphId, shape),
        );
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          interleaver.backend,
        );
        await collection(store, shape.kind).create(
          rowProps(shape, "row", shape.before) as never,
          { id: ROW_ID },
        );

        interleaver.arm(0);
        const caught: { outcome?: string } = {};
        await store.transaction(async (tx) => {
          const nodes = tx.nodes.RvTag as unknown as RvCollection;
          caught.outcome = await refusal(() =>
            nodes.update(ROW_ID as never, patch.props as never),
          );
        });

        expect({
          caught: caught.outcome,
          // The row was never read: the armed interleaver is still armed.
          readTheRow: interleaver.fired(),
          ...(await survivingState(store, interleaver.backend, shape)),
        }).toEqual({
          caught: "ConfigurationError: NODE_UPDATE_PRECONDITION_UNSUPPORTED",
          readTheRow: false,
          ...expectedState(shape, {
            value: "before",
            name: "row",
            outcome: "",
          }),
        });
      });
    }

    // A row hard-deleted and recreated under the same id between the update's
    // read and its write starts again at version 1. With the application clock
    // pinned, the recreated row matches the one the update read on id,
    // version, created_at, updated_at and valid_from: no column the row
    // carries tells the two incarnations apart. What the update's decisions
    // were derived from is the stored props, so the write is conditioned on
    // them too. A recreate holding different props makes the write miss and
    // the patch re-applies to the row that is there; one holding the same
    // props is, for every decision the update made, the row it read.
    for (const recreate of [
      {
        name: "another unique value",
        props: { name: "row", code: "code-2" },
        expected: { value: "after", name: RENAMED, outcome: "" },
      },
      {
        // CONTROL: passes on main and without the props predicate; it pins
        // that the predicate does not refuse a row it has no reason to.
        name: "the same props (control)",
        props: { name: "row", code: "code-1" },
        expected: { value: "before", name: RENAMED, outcome: "" },
      },
    ] as const) {
      it(`a patch across a same-millisecond hard delete and recreate holding ${recreate.name} lands on the recreated row's props`, async () => {
        const shape = requireDefined(
          SHAPES.find((candidate) => candidate.kind === "RvTag"),
        );
        const graphId = nextGraphId();
        const seen: {
          read?: IncarnationFields;
          recreated?: IncarnationFields;
        } = {};
        const interleaver = createReadInterleaver(
          context.getBackend(),
          async (target) => {
            seen.read = incarnationFields(
              await target.getNode(graphId, shape.kind, ROW_ID),
            );
            await target.hardDeleteNode({
              graphId,
              kind: shape.kind,
              id: ROW_ID,
            });
            await target.insertNode({
              graphId,
              kind: shape.kind,
              id: ROW_ID,
              props: recreate.props,
            });
            await target.insertUnique({
              graphId,
              nodeKind: shape.kind,
              constraintName: shape.constraintName,
              key: keyOf(shape, recreate.props.code),
              concreteKind: shape.kind,
              nodeId: ROW_ID,
            });
            seen.recreated = incarnationFields(
              await target.getNode(graphId, shape.kind, ROW_ID),
            );
          },
        );
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          interleaver.backend,
        );
        const result = await withPinnedClock(async () => {
          await collection(store, shape.kind).create(
            rowProps(shape, "row", shape.before) as never,
            { id: ROW_ID },
          );
          interleaver.arm(0);
          return entryOutcome(store, shape);
        });

        expect(interleaver.fired()).toBe(true);
        expect(seen.recreated).toEqual(seen.read);
        expect({
          outcome: result,
          ...(await survivingState(store, interleaver.backend, shape)),
        }).toEqual({
          outcome: "written",
          ...expectedState(shape, recreate.expected),
        });
      });
    }

    // The same schedule on two real connections: the update reads the row on
    // one, and another session hard-deletes and recreates it, committed, on
    // another before the update writes. SQLite refuses the second session
    // busy instead (`tests/backends/sqlite/update-row-version-two-connections.test.ts`).
    it.runIf(context.serverLaneConcurrency)(
      "a patch across a same-millisecond hard delete and recreate committed by another session lands on the recreated row's props (two connections)",
      async () => {
        const shape = requireDefined(
          SHAPES.find((candidate) => candidate.kind === "RvTag"),
        );
        const graphId = nextGraphId();
        const [peer] = await createStoreWithSchema(
          buildGraph(graphId),
          context.getBackend(),
        );
        const seen: {
          read?: IncarnationFields;
          recreated?: IncarnationFields;
        } = {};
        const interleaver = createReadInterleaver(
          context.getBackend(),
          async (target) => {
            seen.read = incarnationFields(
              await target.getNode(graphId, shape.kind, ROW_ID),
            );
            await peer.nodes.RvTag.hardDelete(ROW_ID as never);
            await peer.nodes.RvTag.create(
              { name: "row", code: "code-2" },
              { id: ROW_ID },
            );
            seen.recreated = incarnationFields(
              await context.getBackend().getNode(graphId, shape.kind, ROW_ID),
            );
          },
        );
        const [store] = await createStoreWithSchema(
          buildGraph(graphId),
          interleaver.backend,
        );
        const result = await withPinnedClock(async () => {
          await collection(store, shape.kind).create(
            rowProps(shape, "row", shape.before) as never,
            { id: ROW_ID },
          );
          interleaver.arm(0);
          return entryOutcome(store, shape);
        });

        expect(interleaver.fired()).toBe(true);
        expect(seen.recreated).toEqual(seen.read);
        expect({
          outcome: result,
          ...(await survivingState(store, context.getBackend(), shape)),
        }).toEqual({
          outcome: "written",
          ...expectedState(shape, {
            value: "after",
            name: RENAMED,
            outcome: "",
          }),
        });
        expect(await store.verifyConstraintFences()).toEqual([]);
      },
    );

    it("a provenance reopen across a concurrent write to the tombstone revives the props the row holds now", async () => {
      const graphId = nextGraphId();
      const interleaver = createReadInterleaver(
        context.getBackend(),
        tombstoneRewrite(graphId, { name: "rewritten", code: "code-2" }),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
        { history: true },
      );
      const source = await store.nodes.RvSource.create(
        { label: "source", retracted: false },
        { id: "source" },
      );
      const fact = await store.nodes.RvTag.create(
        { name: "row", code: "code-1" },
        { id: ROW_ID },
      );
      const justification = await store.nodes.RvJustification.create(
        { label: "justification" },
        { id: "justification" },
      );
      await store.edges.rvPremiseOf.create(source, justification, {});
      await store.edges.rvDerives.create(justification, fact, {});
      const provenance = createRetractionCapability(store, {
        source: { kind: "RvSource" },
        justification: { kind: "RvJustification" },
        fact: { kinds: ["RvTag"] },
        premiseOf: { kind: "rvPremiseOf" },
        derives: { kind: "rvDerives" },
      });
      await provenance.retract(source);

      interleaver.arm(1);
      await provenance.unRetract(source);

      expect(interleaver.fired()).toBe(true);
      const stored = await store.nodes.RvTag.getById(fact.id);
      expect({
        stored: { name: stored?.name, code: stored?.code },
        claims: await liveClaims(interleaver.backend, graphId, "RvTag_code"),
        duplicate: await outcome(() =>
          store.nodes.RvTag.create({ name: "duplicate", code: "code-2" }),
        ),
        vacated: await outcome(() =>
          store.nodes.RvTag.create({ name: "vacated", code: "code-1" }),
        ),
      }).toEqual({
        stored: { name: "rewritten", code: "code-2" },
        claims: [
          {
            constraint_name: "RvTag_code",
            key: computeUniqueKey({ code: "code-2" }, ["code"], "binary"),
            node_id: ROW_ID,
          },
        ],
        duplicate: "UniquenessError",
        vacated: "written",
      });
    });

    it("upsertById resurrecting a tombstone across a concurrent write to it resurrects with its own props", async () => {
      const graphId = nextGraphId();
      const interleaver = createReadInterleaver(
        context.getBackend(),
        tombstoneRewrite(graphId, { name: "rewritten", code: "code-2" }),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      const created = await store.nodes.RvTag.create(
        { name: "row", code: "code-1" },
        { id: ROW_ID },
      );
      await store.nodes.RvTag.delete(created.id);

      interleaver.arm(0);
      const resurrected = await outcome(() =>
        store.nodes.RvTag.upsertById(ROW_ID, {
          name: "upserted",
          code: "code-3",
        }),
      );

      expect(interleaver.fired()).toBe(true);
      const stored = await store.nodes.RvTag.getById(created.id);
      expect({
        resurrected,
        stored: { name: stored?.name, code: stored?.code },
        claims: await liveClaims(interleaver.backend, graphId, "RvTag_code"),
      }).toEqual({
        resurrected: "written",
        stored: { name: "upserted", code: "code-3" },
        claims: [
          {
            constraint_name: "RvTag_code",
            key: computeUniqueKey({ code: "code-3" }, ["code"], "binary"),
            node_id: ROW_ID,
          },
        ],
      });
    });

    // The probe sees a tombstone, so the upsert resurrects; a peer revives the
    // row before the planning read, which plans the claims of a live row (its
    // unchanged key is not re-reserved), and soft-deletes it again before the
    // write. A soft delete keeps the version and props and releases the
    // claims, so a resurrecting write that matched would bring the row back
    // holding a unique value no claim reserves.
    it("upsertById resurrecting a tombstone a peer revived and deleted again around its planning read restores the row with its claim", async () => {
      const graphId = nextGraphId();
      const claim = {
        graphId,
        nodeKind: "RvTag",
        constraintName: "RvTag_code",
        key: computeUniqueKey({ code: "code-1" }, ["code"], "binary"),
        concreteKind: "RvTag",
        nodeId: ROW_ID,
      };
      const interleaver = createReadInterleaver(
        context.getBackend(),
        async (target) => {
          await target.deleteNode({ graphId, kind: "RvTag", id: ROW_ID });
          await target.deleteUnique(claim);
        },
      );
      const probe = { armed: false };
      const probed = deriveBackend(interleaver.backend, {
        getNode: async (graphId_: string, kind: string, id: string) => {
          const row = await interleaver.backend.getNode(graphId_, kind, id);
          if (probe.armed && id === ROW_ID) {
            probe.armed = false;
            const peer = context.getBackend();
            await peer.updateNode({
              graphId,
              kind: "RvTag",
              id: ROW_ID,
              props: { name: "row", code: "code-1" },
              incrementVersion: true,
              clearDeleted: true,
            });
            await peer.insertUnique(claim);
            interleaver.arm(0);
          }
          return row;
        },
      });
      const [store] = await createStoreWithSchema(buildGraph(graphId), probed);
      const created = await store.nodes.RvTag.create(
        { name: "row", code: "code-1" },
        { id: ROW_ID },
      );
      await store.nodes.RvTag.delete(created.id);

      probe.armed = true;
      const upserted = await outcome(() =>
        store.nodes.RvTag.upsertById(ROW_ID, { name: RENAMED, code: "code-1" }),
      );

      expect({ probed: !probe.armed, planned: interleaver.fired() }).toEqual({
        probed: true,
        planned: true,
      });
      const stored = await store.nodes.RvTag.getById(created.id);
      expect({
        upserted,
        stored: { name: stored?.name, code: stored?.code },
        claims: await liveClaims(probed, graphId, "RvTag_code"),
        duplicate: await outcome(() =>
          store.nodes.RvTag.create({ name: "duplicate", code: "code-1" }),
        ),
      }).toEqual({
        upserted: "written",
        stored: { name: RENAMED, code: "code-1" },
        claims: [
          {
            constraint_name: "RvTag_code",
            key: claim.key,
            node_id: ROW_ID,
          },
        ],
        duplicate: "UniquenessError",
      });
    });

    it("bulkUpsertById resurrecting a tombstone across a concurrent write to it resurrects with its own props", async () => {
      const graphId = nextGraphId();
      const interleaver = createReadInterleaver(
        context.getBackend(),
        tombstoneRewrite(graphId, { name: "rewritten", code: "code-2" }),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      const created = await store.nodes.RvTag.create(
        { name: "row", code: "code-1" },
        { id: ROW_ID },
      );
      await store.nodes.RvTag.delete(created.id);

      interleaver.arm(1);
      const resurrected = await outcome(() =>
        store.nodes.RvTag.bulkUpsertById([
          { id: ROW_ID, props: { name: "upserted", code: "code-3" } },
        ]),
      );

      expect(interleaver.fired()).toBe(true);
      const stored = await store.nodes.RvTag.getById(created.id);
      expect({
        resurrected,
        stored: { name: stored?.name, code: stored?.code },
        claims: await liveClaims(interleaver.backend, graphId, "RvTag_code"),
      }).toEqual({
        resurrected: "written",
        stored: { name: "upserted", code: "code-3" },
        claims: [
          {
            constraint_name: "RvTag_code",
            key: computeUniqueKey({ code: "code-3" }, ["code"], "binary"),
            node_id: ROW_ID,
          },
        ],
      });
    });

    it("a create landing on a tombstone across a concurrent write to it resurrects with its own props", async () => {
      const graphId = nextGraphId();
      const interleaver = createReadInterleaver(
        context.getBackend(),
        tombstoneRewrite(graphId, { name: "rewritten", code: "code-2" }),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      const created = await store.nodes.RvTag.create(
        { name: "row", code: "code-1" },
        { id: ROW_ID },
      );
      await store.nodes.RvTag.delete(created.id);

      interleaver.arm(1);
      const resurrected = await outcome(() =>
        store.nodes.RvTag.create(
          { name: "created", code: "code-3" },
          { id: ROW_ID },
        ),
      );

      expect(interleaver.fired()).toBe(true);
      const stored = await store.nodes.RvTag.getById(created.id);
      expect({
        resurrected,
        stored: { name: stored?.name, code: stored?.code },
        claims: await liveClaims(interleaver.backend, graphId, "RvTag_code"),
        duplicate: await outcome(() =>
          store.nodes.RvTag.create({ name: "duplicate", code: "code-3" }),
        ),
        vacated: await outcome(() =>
          store.nodes.RvTag.create({ name: "vacated", code: "code-2" }),
        ),
      }).toEqual({
        resurrected: "written",
        stored: { name: "created", code: "code-3" },
        claims: [
          {
            constraint_name: "RvTag_code",
            key: computeUniqueKey({ code: "code-3" }, ["code"], "binary"),
            node_id: ROW_ID,
          },
        ],
        duplicate: "UniquenessError",
        vacated: "written",
      });
    });

    // Two writers move the same node to the same key. The loser probed the
    // key while it was free, so it claims it; the winner commits the move
    // first, so the loser's claim statement finds the key held by this node,
    // and the loser's row write then misses on the version. Giving back what
    // the loser claimed must not release the claim the winner's committed row
    // holds.
    const MOVES = [
      {
        name: "update",
        expected: "written",
        run: (store: RvStore, shape: UniqueShape) =>
          outcome(() =>
            collection(store, shape.kind).update(
              ROW_ID as never,
              { [shape.field]: shape.after } as never,
            ),
          ),
      },
      {
        name: "importGraph onConflict update",
        expected: "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED",
        run: async (store: RvStore, shape: UniqueShape) => {
          const result = await importGraph(
            store,
            {
              formatVersion: FORMAT_VERSION,
              exportedAt: new Date().toISOString(),
              source: { type: "external", description: "update row version" },
              nodes: [
                {
                  kind: shape.kind,
                  id: ROW_ID,
                  properties: {
                    name: "row",
                    [shape.field]: shape.asJson(shape.after),
                  },
                },
              ],
              edges: [],
            },
            { onConflict: "update", onUnknownProperty: "error" },
          );
          return result.errors.length === 0 ?
              "written"
            : result.errors
                .map((error) => error.error.split(":")[0] ?? error.error)
                .join(", ");
        },
      },
    ] as const;
    // An import slice primes a uniqueness cache before it writes, and a row it
    // refuses because the row moved holds what the peer wrote, not what the
    // cache primed: A, which the row gave up, is free, and B, which it took,
    // is held. Creates of each later in the same slice must see that.
    it("importGraph refusing a row a peer moved after the slice primed its uniqueness reads admits a create of the value the row gave up and refuses one of the value it took", async () => {
      const shape = requireDefined(
        SHAPES.find((candidate) => candidate.kind === "RvTag"),
      );
      const graphId = nextGraphId();
      const interleaver = createProbeInterleaver(
        context.getBackend(),
        keyOf(shape, shape.after),
        moveIntervention(graphId, shape),
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      await collection(store, shape.kind).create(
        rowProps(shape, "row", shape.before) as never,
        { id: ROW_ID },
      );

      interleaver.arm();
      const outcomeOf = await importGraph(
        store,
        {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "update row version" },
          nodes: [
            {
              kind: shape.kind,
              id: ROW_ID,
              properties: { name: RENAMED, code: "code-1" },
            },
            {
              kind: shape.kind,
              id: "gave-up",
              properties: { name: "gave-up", code: "code-1" },
            },
            {
              kind: shape.kind,
              id: "taken",
              properties: { name: "taken", code: "code-2" },
            },
          ],
          edges: [],
        },
        { onConflict: "update", onUnknownProperty: "error" },
      ).then(
        (result) => ({
          created: result.nodes.created,
          updated: result.nodes.updated,
          errors: result.errors.map((entry) => ({
            id: entry.id,
            code: entry.error.split(":")[0] ?? entry.error,
          })),
        }),
        (error: unknown) => ({
          aborted: error instanceof Error ? error.name : String(error),
        }),
      );

      expect(interleaver.fired()).toBe(true);
      const nodes = store.nodes.RvTag;
      const row = await nodes.getById(ROW_ID as never);
      const gaveUp = await nodes.getById("gave-up" as never);
      expect({
        outcome: outcomeOf,
        row: row?.code,
        gaveUp: gaveUp?.code,
        taken: await nodes.getById("taken" as never),
        claims: await liveClaims(interleaver.backend, graphId, "RvTag_code"),
      }).toEqual({
        outcome: {
          created: 1,
          updated: 0,
          errors: [
            { id: ROW_ID, code: "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED" },
            { id: "taken", code: 'Uniqueness violation on "RvTag"' },
          ],
        },
        row: "code-2",
        gaveUp: "code-1",
        taken: undefined,
        claims: [
          {
            constraint_name: "RvTag_code",
            key: keyOf(shape, "code-1"),
            node_id: "gave-up",
          },
          {
            constraint_name: "RvTag_code",
            key: keyOf(shape, "code-2"),
            node_id: ROW_ID,
          },
        ],
      });
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    // The same schedule, with the peer handing the value the row gave up to
    // another node in the same commit: the slice must not read that value as
    // free because the moved row released it.
    it("importGraph refusing a moved row whose old value a peer gave to another node refuses a later create of that value per row", async () => {
      const shape = requireDefined(
        SHAPES.find((candidate) => candidate.kind === "RvTag"),
      );
      const graphId = nextGraphId();
      const move = moveIntervention(graphId, shape);
      const interleaver = createProbeInterleaver(
        context.getBackend(),
        keyOf(shape, shape.before),
        async (target) => {
          await move(target);
          await target.insertNode({
            graphId,
            kind: shape.kind,
            id: "other",
            props: { name: "other", code: "code-1" },
          });
          await target.insertUnique({
            graphId,
            nodeKind: shape.kind,
            constraintName: shape.constraintName,
            key: keyOf(shape, shape.before),
            concreteKind: shape.kind,
            nodeId: "other",
          });
        },
      );
      const [store] = await createStoreWithSchema(
        buildGraph(graphId),
        interleaver.backend,
      );
      await collection(store, shape.kind).create(
        rowProps(shape, "row", shape.before) as never,
        { id: ROW_ID },
      );

      interleaver.arm();
      const outcomeOf = await importGraph(
        store,
        {
          formatVersion: FORMAT_VERSION,
          exportedAt: new Date().toISOString(),
          source: { type: "external", description: "update row version" },
          nodes: [
            {
              kind: shape.kind,
              id: ROW_ID,
              properties: { name: RENAMED, code: "code-1" },
            },
            {
              kind: shape.kind,
              id: "gave-up",
              properties: { name: "gave-up", code: "code-1" },
            },
          ],
          edges: [],
        },
        { onConflict: "update", onUnknownProperty: "error" },
      ).then(
        (result) => ({
          created: result.nodes.created,
          errors: result.errors.map((entry) => ({
            id: entry.id,
            code: entry.error.split(":")[0] ?? entry.error,
          })),
        }),
        (error: unknown) => ({
          aborted: error instanceof Error ? error.name : String(error),
        }),
      );

      expect(interleaver.fired()).toBe(true);
      expect({
        outcome: outcomeOf,
        gaveUp: await store.nodes.RvTag.getById("gave-up" as never),
      }).toEqual({
        outcome: {
          created: 0,
          errors: [
            { id: ROW_ID, code: "INTERCHANGE_NODE_UPDATE_TARGET_CHANGED" },
            { id: "gave-up", code: 'Uniqueness violation on "RvTag"' },
          ],
        },
        gaveUp: undefined,
      });
      expect(await store.verifyConstraintFences()).toEqual([]);
    });

    for (const shape of SHAPES.filter((candidate) => candidate.importable)) {
      for (const move of MOVES) {
        it(`${move.name} that loses a race to the same move of ${shape.name} leaves the winner's claim live`, async () => {
          const graphId = nextGraphId();
          const interleaver = createProbeInterleaver(
            context.getBackend(),
            keyOf(shape, shape.after),
            moveIntervention(graphId, shape),
          );
          const [store] = await createStoreWithSchema(
            buildGraph(graphId),
            interleaver.backend,
          );
          await collection(store, shape.kind).create(
            rowProps(shape, "row", shape.before) as never,
            { id: ROW_ID },
          );

          interleaver.arm();
          const result = await move.run(store, shape);

          expect(interleaver.fired()).toBe(true);
          expect({
            outcome: result,
            ...(await survivingState(store, interleaver.backend, shape)),
          }).toEqual({
            outcome: move.expected,
            ...expectedState(shape, {
              value: "after",
              name: "row",
              outcome: "",
            }),
          });
        });
      }
    }

    for (const shape of SHAPES) {
      for (const entry of ENTRY_POINTS.filter((candidate) =>
        candidate.appliesTo(shape),
      )) {
        it(`${entry.name} across a concurrent move of ${shape.name} ${entry.rule} (same session, injected${entry.controls?.move === true ? "; control" : ""})`, async () => {
          const graphId = nextGraphId();
          const interleaver = createReadInterleaver(
            context.getBackend(),
            moveIntervention(graphId, shape),
          );
          const [store] = await createStoreWithSchema(
            buildGraph(graphId),
            interleaver.backend,
          );
          await collection(store, shape.kind).create(
            rowProps(shape, "row", shape.before) as never,
            { id: ROW_ID },
          );

          interleaver.arm(entry.plannedFromRead);
          const result = await entry.run(store, shape);

          expect(interleaver.fired()).toBe(true);
          expect({
            outcome: result,
            ...(await survivingState(store, interleaver.backend, shape)),
          }).toEqual({
            outcome: entry.expected.outcome,
            ...expectedState(shape, entry.expected),
          });
          expect(await store.verifyConstraintFences()).toEqual([]);
        });

        // The same entry point across a hard delete and recreate holding the
        // moved value, within one millisecond: the recreated row matches the
        // one read on version and every timestamp, and only its props differ.
        it(`${entry.name} across a same-millisecond hard delete and recreate of ${shape.name} ${entry.rule} (same session, injected${entry.controls?.recreate === true ? "; control" : ""})`, async () => {
          const graphId = nextGraphId();
          const interleaver = createReadInterleaver(
            context.getBackend(),
            recreateIntervention(graphId, shape),
          );
          const [store] = await createStoreWithSchema(
            buildGraph(graphId),
            interleaver.backend,
          );
          const result = await withPinnedClock(async () => {
            await collection(store, shape.kind).create(
              rowProps(shape, "row", shape.before) as never,
              { id: ROW_ID },
            );
            interleaver.arm(entry.plannedFromRead);
            return entry.run(store, shape);
          });

          expect(interleaver.fired()).toBe(true);
          expect({
            outcome: result,
            ...(await survivingState(store, interleaver.backend, shape)),
          }).toEqual({
            outcome: entry.expected.outcome,
            ...expectedState(shape, entry.expected),
          });
          expect(await store.verifyConstraintFences()).toEqual([]);
        });

        it.runIf(context.serverLaneConcurrency)(
          `${entry.name} across a concurrent move of ${shape.name} ${entry.rule} (two connections)`,
          async () => {
            const store = await context.createStore(buildGraph(nextGraphId()));
            await collection(store, shape.kind).create(
              rowProps(shape, "row", shape.before) as never,
              { id: ROW_ID },
            );

            const race = await raceAgainstHeldMove(context, store, shape, () =>
              entry.run(store, shape),
            );

            expect({
              holder: race.holder,
              contender: race.contender,
              ...(await survivingState(store, context.getBackend(), shape)),
            }).toEqual({
              holder: "written",
              contender: entry.expected.outcome,
              ...expectedState(shape, entry.expected),
            });
            expect(await store.verifyConstraintFences()).toEqual([]);
          },
        );
      }
    }
  });
}
