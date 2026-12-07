/**
 * A backend member that refuses or declines a write leaves every table
 * byte-identical.
 *
 * Each case calls one member of the transaction backend inside
 * `backend.transaction()`, on a seeded graph whose rows make the call refuse:
 * a unique key another owner holds, an edge-cardinality axis an edge already
 * holds, an occupied id, a stale schema fence, an update of an id no live row
 * holds. Every graph-scoped relation is read before and after the call,
 * timestamps included, and must be identical.
 *
 * Where PostgreSQL ends the transaction itself on a duplicate key, the case
 * reads nothing after the call; the transaction must then reject with the
 * engine's abort.
 *
 * The negative controls run the neighbouring calls that DO write (a claimed
 * axis, a mixed batch, a free id) and assert the snapshot differs, so an
 * identical snapshot is not an artefact of the harness.
 */
/* eslint-disable vitest/no-standalone-expect -- every case body runs inside an `it` registered below. */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineEdge,
  defineGraph,
  defineNode,
  partOf,
} from "../../../src";
import type {
  ClaimEdgeCardinalityParams,
  InsertEdgeParams,
  InsertNodeParams,
  InsertUniqueParams,
  TransactionBackend,
} from "../../../src/backend";
import {
  sameRows,
  snapshotGraphTables,
  tableDiff,
  type TableRows,
} from "../../helpers/graph-table-snapshot";
import type { InspectableStore, IntegrationTestContext } from "./test-context";

const STALE_SCHEMA_VERSION = 9999;
const UNIQUE_CONSTRAINT = "no_change_name";

// ---------------------------------------------------------------------------
// Graph and seed
// ---------------------------------------------------------------------------

const EDGE_PROPS = z.object({ label: z.string() });

const MxItem = defineNode("MxItem", { schema: z.object({}) });
const MxWhole = defineNode("MxWhole", { schema: z.object({}) });
const MxPart = defineNode("MxPart", { schema: z.object({}) });

const mxSource = defineEdge("mxSource", { schema: EDGE_PROPS });
const mxPlain = defineEdge("mxPlain", { schema: EDGE_PROPS });
const mxBoth = defineEdge("mxBoth", { schema: EDGE_PROPS });
const mxMember = defineEdge("mxMember", { schema: EDGE_PROPS });

function refusalGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      MxItem: { type: MxItem },
      MxWhole: { type: MxWhole },
      MxPart: { type: MxPart },
    },
    edges: {
      mxSource: {
        type: mxSource,
        from: [MxItem],
        to: [MxItem],
        cardinality: "one",
      },
      mxPlain: { type: mxPlain, from: [MxItem], to: [MxItem] },
      mxBoth: {
        type: mxBoth,
        from: [MxItem],
        to: [MxItem],
        cardinality: "one",
        targetCardinality: "one",
      },
      mxMember: {
        type: mxMember,
        from: [MxPart],
        to: [MxWhole],
        cardinality: "oneActive",
      },
    },
    ontology: [partOf(MxPart, MxWhole, { via: mxMember })],
  });
}

type RefusalStore = InspectableStore<ReturnType<typeof refusalGraph>>;

const ITEM = {
  a: { kind: "MxItem", id: "a" },
  b: { kind: "MxItem", id: "b" },
  c: { kind: "MxItem", id: "c" },
  d: { kind: "MxItem", id: "d" },
} as const;

const WHOLE = {
  w1: { kind: "MxWhole", id: "w1" },
  w2: { kind: "MxWhole", id: "w2" },
} as const;

const PART = {
  p1: { kind: "MxPart", id: "p1" },
  p2: { kind: "MxPart", id: "p2" },
} as const;

/**
 * Items a, b, c, d live and `dead` tombstoned; `s-ab` a→b holds a's
 * `mxSource` source axis, `b-ab` a→b holds a's `mxBoth` source and b's
 * target axis, `p-ab` a→b is a plain edge; part p1 is attached to w1 through
 * `m-p1`, p2 is unattached.
 */
async function seedRefusalGraph(store: RefusalStore): Promise<void> {
  await store.transaction(async (tx) => {
    for (const id of ["a", "b", "c", "d", "dead"]) {
      await tx.nodes.MxItem.create({}, { id });
    }
    for (const id of ["w1", "w2"]) await tx.nodes.MxWhole.create({}, { id });
    for (const id of ["p1", "p2"]) await tx.nodes.MxPart.create({}, { id });
    await tx.edges.mxSource.create(
      ITEM.a,
      ITEM.b,
      { label: "ab" },
      { id: "s-ab" },
    );
    await tx.edges.mxPlain.create(
      ITEM.a,
      ITEM.b,
      { label: "ab" },
      { id: "p-ab" },
    );
    await tx.edges.mxBoth.create(
      ITEM.a,
      ITEM.b,
      { label: "ab" },
      { id: "b-ab" },
    );
    await tx.edges.mxMember.create(
      PART.p1,
      WHOLE.w1,
      { label: "m" },
      { id: "m-p1" },
    );
    await tx.nodes.MxItem.delete(asNodeId<typeof MxItem>("dead"));
  });
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type Settled<Result> =
  | Readonly<{ ok: true; value: Result }>
  | Readonly<{ ok: false; error: unknown }>;

type Observation<Result> = Readonly<{
  settled: Settled<Result>;
  before: TableRows;
  after: TableRows | undefined;
}>;

type Harness = Readonly<{
  store: RefusalStore;
  graphId: string;
  /** The graph's active schema version, read before any transaction opens. */
  schemaVersion: number;
  /** Runs `call` on the transaction backend, snapshotting around it. */
  observe: <Result>(
    call: (transaction: TransactionBackend) => Promise<Result>,
    options?: Readonly<{ readAfter?: boolean }>,
  ) => Promise<Observation<Result>>;
}>;

type Case = Readonly<{
  name: string;
  run: (harness: Harness) => Promise<void>;
}>;

function requireDefined<T>(value: T | undefined, what = "value"): T {
  if (value === undefined) throw new Error(`expected a defined ${what}`);
  return value;
}

async function settle<Result>(
  run: () => Promise<Result>,
): Promise<Settled<Result>> {
  try {
    return { ok: true, value: await run() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function expectIdentical(observation: Observation<unknown>): void {
  const { before, after } = observation;
  expect(after).toBeDefined();
  expect(tableDiff(before, requireDefined(after))).toEqual([]);
}

function failedWith(observation: Observation<unknown>): unknown {
  const { settled } = observation;
  if (settled.ok) throw new Error("the call was expected to throw");
  return settled.error;
}

function valueOf<Result>(observation: Observation<Result>): Result {
  const { settled } = observation;
  if (!settled.ok) throw settled.error as Error;
  return settled.value;
}

function expectWrote(observation: Observation<unknown>): void {
  expect(sameRows(observation.before, requireDefined(observation.after))).toBe(
    false,
  );
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

function sourceClaim(
  graphId: string,
  edgeId: string,
  from: typeof ITEM.a | typeof ITEM.c,
  to: typeof ITEM.d,
): ClaimEdgeCardinalityParams {
  return {
    graphId,
    direction: "source",
    cardinality: "one",
    edgeKind: "mxSource",
    edgeId,
    fromKind: from.kind,
    fromId: from.id,
    toKind: to.kind,
    toId: to.id,
  };
}

/** `a` already holds the `mxSource` source axis through `s-ab`. */
function heldSourceClaim(graphId: string, edgeId: string) {
  return sourceClaim(graphId, edgeId, ITEM.a, ITEM.d);
}

/** `c` holds no `mxSource` source axis. */
function freeSourceClaim(graphId: string, edgeId: string) {
  return sourceClaim(graphId, edgeId, ITEM.c, ITEM.d);
}

/** `a` also holds the `mxBoth` source axis through `b-ab`. */
function heldBothClaim(
  graphId: string,
  edgeId: string,
): ClaimEdgeCardinalityParams {
  return { ...heldSourceClaim(graphId, edgeId), edgeKind: "mxBoth" };
}

function compositionClaim(
  graphId: string,
  edgeId: string,
): ClaimEdgeCardinalityParams {
  return {
    graphId,
    direction: "source",
    cardinality: "oneActive",
    edgeKind: "mxMember",
    edgeId,
    fromKind: PART.p2.kind,
    fromId: PART.p2.id,
    toKind: WHOLE.w1.kind,
    toId: WHOLE.w1.id,
    scope: {
      kind: "composition",
      holders: [{ edgeKind: "mxMember", partSide: "from" }],
    },
  };
}

function uniqueParams(
  graphId: string,
  key: string,
  nodeId: string,
): InsertUniqueParams {
  return {
    graphId,
    nodeKind: "MxItem",
    constraintName: UNIQUE_CONSTRAINT,
    key,
    nodeId,
    concreteKind: "MxItem",
  };
}

function nodeParams(graphId: string, id: string): InsertNodeParams {
  return { graphId, kind: "MxItem", id, props: {} };
}

function edgeParams(
  graphId: string,
  id: string,
  from: Readonly<{ kind: string; id: string }>,
  to: Readonly<{ kind: string; id: string }>,
  kind = "mxPlain",
): InsertEdgeParams {
  return {
    graphId,
    id,
    kind,
    fromKind: from.kind,
    fromId: from.id,
    toKind: to.kind,
    toId: to.id,
    props: { label: id },
  };
}

/** A claimless live incumbent on `p2`'s composition axis, beneath the store. */
async function plantClaimlessCompositionIncumbent(
  harness: Harness,
): Promise<void> {
  await harness.store.backend.insertEdge(
    edgeParams(harness.graphId, "raw-incumbent", PART.p2, WHOLE.w2, "mxMember"),
  );
}

/** Claims each key for another owner, outside any transaction. */
async function plantUniqueHolder(
  harness: Harness,
  keys: readonly string[],
): Promise<void> {
  const insertUnique = requireDefined(
    harness.store.backend.insertUnique,
    "insertUnique",
  );
  for (const key of keys) {
    await insertUnique(uniqueParams(harness.graphId, key, `holder-${key}`));
  }
}

// ---------------------------------------------------------------------------
// Refusals that must leave every table unchanged
// ---------------------------------------------------------------------------

const UNIQUE_REFUSALS: readonly Case[] = [
  {
    name: "insertUnique refusing a key a different live owner holds",
    async run(harness) {
      await plantUniqueHolder(harness, ["k1"]);
      const params = uniqueParams(harness.graphId, "k1", "intruder");
      const observation = await harness.observe((tx) =>
        requireDefined(tx.insertUnique, "insertUnique")(params),
      );
      expect(errorName(failedWith(observation))).toBe("UniquenessError");
      expectIdentical(observation);
    },
  },
  {
    name: "insertUniqueBatch refusing a batch whose every key a different live owner holds",
    async run(harness) {
      await plantUniqueHolder(harness, ["k1", "k2"]);
      const entries = [
        uniqueParams(harness.graphId, "k1", "intruder-1"),
        uniqueParams(harness.graphId, "k2", "intruder-2"),
      ];
      const observation = await harness.observe((tx) =>
        requireDefined(tx.insertUniqueBatch, "insertUniqueBatch")(entries),
      );
      expect(errorName(failedWith(observation))).toBe("UniquenessError");
      expectIdentical(observation);
    },
  },
];

const EDGE_CLAIM_REFUSALS: readonly Case[] = [
  {
    name: "claimEdgeCardinality refused by the holder of the axis",
    async run(harness) {
      const params = heldSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(tx.claimEdgeCardinality, "claimEdgeCardinality")(params),
      );
      expect(valueOf(observation)).toMatchObject({ status: "refused" });
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinalityBatch refused by the holders of every axis",
    async run(harness) {
      const entries = [
        heldSourceClaim(harness.graphId, "new-1"),
        heldBothClaim(harness.graphId, "new-2"),
      ];
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityBatch,
          "claimEdgeCardinalityBatch",
        )(entries),
      );
      expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
        "refused",
        "refused",
      ]);
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinality refused by a claimless incumbent writes no claim row",
    async run(harness) {
      await plantClaimlessCompositionIncumbent(harness);
      const params = compositionClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(tx.claimEdgeCardinality, "claimEdgeCardinality")(params),
      );
      expect(valueOf(observation)).toEqual({
        status: "refused",
        holderEdgeId: "raw-incumbent",
      });
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinalityBatch refused by a claimless incumbent writes no claim row",
    async run(harness) {
      await plantClaimlessCompositionIncumbent(harness);
      const entries = [compositionClaim(harness.graphId, "new")];
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityBatch,
          "claimEdgeCardinalityBatch",
        )(entries),
      );
      expect(valueOf(observation)).toEqual([
        { status: "refused", holderEdgeId: "raw-incumbent" },
      ]);
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinalityBatch refused by an incumbent for one entry and a holder for the other",
    async run(harness) {
      await plantClaimlessCompositionIncumbent(harness);
      const entries = [
        compositionClaim(harness.graphId, "new-1"),
        heldSourceClaim(harness.graphId, "new-2"),
      ];
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityBatch,
          "claimEdgeCardinalityBatch",
        )(entries),
      );
      expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
        "refused",
        "refused",
      ]);
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinalityGuarded refused by the live edge occupying the axis writes no claim row",
    async run(harness) {
      const params = heldSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityGuarded,
          "claimEdgeCardinalityGuarded",
        )(params),
      );
      expect(valueOf(observation)).toEqual({
        status: "refused",
        holderEdgeId: "s-ab",
      });
      expectIdentical(observation);
    },
  },
  {
    name: "claimEdgeCardinalityGuarded refused by a claimless composition incumbent writes no claim row",
    async run(harness) {
      await plantClaimlessCompositionIncumbent(harness);
      const params = compositionClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityGuarded,
          "claimEdgeCardinalityGuarded",
        )(params),
      );
      expect(valueOf(observation)).toEqual({
        status: "refused",
        holderEdgeId: "raw-incumbent",
      });
      expectIdentical(observation);
    },
  },
];

const NODE_INSERT_DECLINES: readonly Case[] = [
  {
    name: "insertNodeIfAbsent on an occupied id",
    async run(harness) {
      const params = nodeParams(harness.graphId, ITEM.a.id);
      const observation = await harness.observe((tx) =>
        requireDefined(tx.insertNodeIfAbsent, "insertNodeIfAbsent")(params),
      );
      expect(valueOf(observation)).toBeUndefined();
      expectIdentical(observation);
    },
  },
  {
    name: "insertNodeIfAbsentWithSchemaFence on an occupied id",
    async run(harness) {
      const params = nodeParams(harness.graphId, ITEM.a.id);
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.insertNodeIfAbsentWithSchemaFence,
          "insertNodeIfAbsentWithSchemaFence",
        )(params, {
          graphId: harness.graphId,
          expectedVersion: harness.schemaVersion,
        }),
      );
      expect(valueOf(observation)).toBeUndefined();
      expectIdentical(observation);
    },
  },
  {
    name: "insertNodeIfAbsentWithSchemaFence under a stale fence",
    async run(harness) {
      const params = nodeParams(harness.graphId, "fresh-id");
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.insertNodeIfAbsentWithSchemaFence,
          "insertNodeIfAbsentWithSchemaFence",
        )(params, {
          graphId: harness.graphId,
          expectedVersion: STALE_SCHEMA_VERSION,
        }),
      );
      expect(valueOf(observation)).toBeUndefined();
      expectIdentical(observation);
    },
  },
  {
    name: "insertNodeWithSchemaFence under a stale fence",
    async run(harness) {
      const params = nodeParams(harness.graphId, "fresh-id");
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.insertNodeWithSchemaFence,
          "insertNodeWithSchemaFence",
        )(params, {
          graphId: harness.graphId,
          expectedVersion: STALE_SCHEMA_VERSION,
        }),
      );
      expect(valueOf(observation)).toBeUndefined();
      expectIdentical(observation);
    },
  },
];

/** Dialects whose engine aborts the transaction on a duplicate key. */
function duplicateKeyAbortsTransaction(harness: Harness): boolean {
  return harness.store.backend.dialect === "postgres";
}

/**
 * A duplicate primary key is refused with reason `duplicate_key`. Where the
 * engine keeps the transaction open, the tables are unchanged.
 */
async function proveDuplicateKey(
  harness: Harness,
  call: (tx: TransactionBackend) => Promise<unknown>,
): Promise<void> {
  const aborts = duplicateKeyAbortsTransaction(harness);
  const observation = await harness.observe(call, { readAfter: !aborts });
  expect(failedWith(observation)).toMatchObject({
    details: { reason: "duplicate_key" },
  });
  if (!aborts) expectIdentical(observation);
}

/** The seeded node `a`, inserted again. */
function occupiedNode(harness: Harness): InsertNodeParams {
  return nodeParams(harness.graphId, ITEM.a.id);
}

/** The seeded `p-ab` id, inserted again for other endpoints. */
function occupiedEdge(harness: Harness): InsertEdgeParams {
  return edgeParams(harness.graphId, "p-ab", ITEM.c, ITEM.d);
}

function nodeDuplicateKeyCases(): readonly Case[] {
  return [
    {
      name: "insertNode on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          tx.insertNode(occupiedNode(harness)),
        ),
    },
    {
      name: "insertNodeNoReturn on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertNodeNoReturn,
            "insertNodeNoReturn",
          )(occupiedNode(harness)),
        ),
    },
    {
      name: "insertNodesBatch on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertNodesBatch,
            "insertNodesBatch",
          )([occupiedNode(harness)]),
        ),
    },
    {
      name: "insertNodesBatchReturning on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertNodesBatchReturning,
            "insertNodesBatchReturning",
          )([occupiedNode(harness)]),
        ),
    },
    {
      name: "insertNodeWithSchemaFence on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertNodeWithSchemaFence,
            "insertNodeWithSchemaFence",
          )(occupiedNode(harness), {
            graphId: harness.graphId,
            expectedVersion: harness.schemaVersion,
          }),
        ),
    },
  ];
}

function edgeDuplicateKeyCases(): readonly Case[] {
  return [
    {
      name: "insertEdge on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          tx.insertEdge(occupiedEdge(harness)),
        ),
    },
    {
      name: "insertEdgeNoReturn on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertEdgeNoReturn,
            "insertEdgeNoReturn",
          )(occupiedEdge(harness)),
        ),
    },
    {
      name: "insertEdgesBatch on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertEdgesBatch,
            "insertEdgesBatch",
          )([occupiedEdge(harness)]),
        ),
    },
    {
      name: "insertEdgesBatchReturning on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx) =>
          requireDefined(
            tx.insertEdgesBatchReturning,
            "insertEdgesBatchReturning",
          )([occupiedEdge(harness)]),
        ),
    },
  ];
}

const UPDATE_MISSES: readonly Case[] = [
  {
    name: "updateNode on an id no live node holds",
    async run(harness) {
      const params = {
        graphId: harness.graphId,
        kind: "MxItem",
        id: "absent",
        props: {},
      };
      const observation = await harness.observe((tx) => tx.updateNode(params));
      expect(failedWith(observation)).toMatchObject({
        details: { reason: "no_row_returned" },
      });
      expectIdentical(observation);
    },
  },
  {
    name: "updateEdge on an id no live edge holds",
    async run(harness) {
      const params = { graphId: harness.graphId, id: "absent", props: {} };
      const observation = await harness.observe((tx) => tx.updateEdge(params));
      expect(failedWith(observation)).toMatchObject({
        details: { reason: "no_row_returned" },
      });
      expectIdentical(observation);
    },
  },
];

// ---------------------------------------------------------------------------
// Negative controls: neighbouring calls that do write
// ---------------------------------------------------------------------------

const CONTROLS: readonly Case[] = [
  {
    name: "a claim on a free axis writes its claim row",
    async run(harness) {
      const params = freeSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(tx.claimEdgeCardinality, "claimEdgeCardinality")(params),
      );
      expect(valueOf(observation)).toEqual({ status: "claimed" });
      expectWrote(observation);
    },
  },
  {
    name: "a guarded claim on a free axis writes its claim row",
    async run(harness) {
      const params = freeSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityGuarded,
          "claimEdgeCardinalityGuarded",
        )(params),
      );
      expect(valueOf(observation)).toEqual({ status: "claimed" });
      expectWrote(observation);
    },
  },
  {
    name: "a claim batch that claims one axis and is refused on the other writes",
    async run(harness) {
      const entries = [
        freeSourceClaim(harness.graphId, "new-1"),
        heldSourceClaim(harness.graphId, "new-2"),
      ];
      const observation = await harness.observe((tx) =>
        requireDefined(
          tx.claimEdgeCardinalityBatch,
          "claimEdgeCardinalityBatch",
        )(entries),
      );
      expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
        "claimed",
        "refused",
      ]);
      expectWrote(observation);
    },
  },
  {
    name: "a unique batch that refuses one key and inserts the other writes",
    async run(harness) {
      await plantUniqueHolder(harness, ["k1"]);
      const entries = [
        uniqueParams(harness.graphId, "k1", "intruder"),
        uniqueParams(harness.graphId, "fresh", "newcomer"),
      ];
      const observation = await harness.observe((tx) =>
        requireDefined(tx.insertUniqueBatch, "insertUniqueBatch")(entries),
      );
      expect(errorName(failedWith(observation))).toBe("UniquenessError");
      expectWrote(observation);
    },
  },
  {
    name: "insertNodeIfAbsent on a free id inserts",
    async run(harness) {
      const params = nodeParams(harness.graphId, "free-id");
      const observation = await harness.observe((tx) =>
        requireDefined(tx.insertNodeIfAbsent, "insertNodeIfAbsent")(params),
      );
      expect(valueOf(observation)).toBeDefined();
      expectWrote(observation);
    },
  },
];

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

let harnessCounter = 0;

export function registerRefusedMemberTablesUnchangedIntegrationTests(
  context: IntegrationTestContext,
): void {
  async function harnessFor(): Promise<Harness> {
    harnessCounter += 1;
    const graphId = `refused_member_${harnessCounter}`;
    const store = await context.createStore(refusalGraph(graphId));
    await seedRefusalGraph(store);
    const root = store.backend;
    // Found outside any transaction, so the catalog read never runs inside
    // the transaction under test.
    await snapshotGraphTables(root, graphId);
    const schemaVersion = requireDefined(
      await root.getActiveSchema(graphId),
      "active schema",
    ).version;
    return {
      store,
      graphId,
      schemaVersion,
      async observe<Result>(
        call: (transaction: TransactionBackend) => Promise<Result>,
        options: Readonly<{ readAfter?: boolean }> = {},
      ): Promise<Observation<Result>> {
        let observation: Observation<Result> | undefined;
        const aborted = options.readAfter === false;
        try {
          await root.transaction(async (transaction) => {
            const read = () =>
              snapshotGraphTables(transaction, graphId, {
                tableSource: root,
                timestamps: "exact",
              });
            const before = await read();
            const settled = await settle(() => call(transaction));
            observation = {
              settled,
              before,
              after: aborted ? undefined : await read(),
            };
          });
        } catch (error: unknown) {
          // The engine ended the transaction itself, or TypeGraph observed the
          // abort and refused the commit; nothing is left to read.
          const name = errorName(error);
          if (
            !aborted ||
            (name !== "TransactionRolledBackError" &&
              name !== "TransactionDoomedError")
          )
            throw error;
        }
        return requireDefined(observation, "observation");
      },
    };
  }

  function registerCases(cases: readonly Case[]): void {
    it.each(cases.map((testCase) => [testCase.name, testCase] as const))(
      "%s",
      async (_name, testCase) => {
        await testCase.run(await harnessFor());
      },
    );
  }

  describe("a refused backend member leaves every table unchanged", () => {
    describe("unique keys", () => {
      registerCases(UNIQUE_REFUSALS);
    });
    describe("edge-cardinality claims", () => {
      registerCases(EDGE_CLAIM_REFUSALS);
    });
    describe("insert-if-absent and schema-fenced node inserts", () => {
      registerCases(NODE_INSERT_DECLINES);
    });
    describe("node inserts on an occupied id", () => {
      registerCases(nodeDuplicateKeyCases());
    });
    describe("edge inserts on an occupied id", () => {
      registerCases(edgeDuplicateKeyCases());
    });
    describe("updates of an id no live row holds", () => {
      registerCases(UPDATE_MISSES);
    });
    describe("controls: a neighbouring call that writes changes the tables", () => {
      registerCases(CONTROLS);
    });
  });
}
