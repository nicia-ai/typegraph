/**
 * A caught write failure leaves either nothing or a doomed transaction.
 *
 * Every write family runs once unfaulted to record the mutating backend calls
 * it makes, then once per call per fault mode with that call failing
 * (`tests/helpers/write-fault-gate.ts`): `before` throws instead of running
 * the statement, `after` runs it and then throws, as a lost reply does.
 *
 * Inside `store.transaction()` the body writes a sentinel, makes the armed
 * call and catches its failure, then makes a probe write. A faulted call may
 * have run statements before it failed, so two outcomes meet its contract:
 *
 *  - restored: the transaction stays usable and commits, and the database
 *    holds the pre-state, the sentinel and the probe, with no row, claim,
 *    sidecar, revision or history residue from the armed call;
 *  - doomed: the probe is refused with `TransactionDoomedError`, the
 *    transaction rejects, and the database holds exactly the pre-state.
 *
 * Called on the Store itself, the failing call must reject and leave the
 * pre-state. Refusals TypeGraph can decide before its first mutating
 * statement (validation, probe conflicts, intra-batch duplicates) run with no
 * fault at all, and only `restored` meets their contract: a refusal before the
 * first effect leaves the transaction usable and unchanged, so dooming it is a
 * violation too.
 *
 * Every item family and refusal runs on a plain store and on a history store,
 * whose recorded-capture overlay wraps each write member the families reach.
 *
 * Any other outcome is a violation. Where a violation leaves residue, a
 * duplicate probe also tries to create a second holder of every live unique
 * value and cardinality slot. The fault ledger
 * (`write-fault-injection.ledger.json`, see `write-fault-injection-ledger.ts`)
 * is empty, so every violation fails its family's case.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  type Store,
  type TransactionContext,
} from "../../../src";
import type { AdapterBackend } from "../../../src/backend";
import {
  FORMAT_VERSION,
  type GraphData,
  importGraph,
} from "../../../src/interchange";
import { createRetractionCapability } from "../../../src/provenance";
import { type HistoryStore } from "../../../src/store-entry";
import {
  sameRows,
  snapshotGraphTables,
  tableDiff,
  type TableRows,
} from "../../helpers/graph-table-snapshot";
import {
  faultGatedBackend,
  forwardingBackend,
  type WriteFaultGate,
  type WriteFaultMode,
} from "../../helpers/write-fault-gate";
import { type IntegrationTestContext } from "./test-context";
import {
  expectLedgeredViolations,
  type ObservedViolation,
} from "./write-fault-injection-ledger";

const FAMILY_TIMEOUT_MS = 600_000;

function requireDefined<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a defined value");
  return value;
}

/** A transaction refused because an earlier failure doomed it. */
function isTransactionDoomed(error: unknown): boolean {
  return error instanceof Error && error.name === "TransactionDoomedError";
}

const SENTINEL_ID = "fault-sentinel";
const PROBE_ID = "fault-probe";

// ---------------------------------------------------------------------------
// Graphs
// ---------------------------------------------------------------------------

const FaultItem = defineNode("FaultItem", {
  schema: z.object({
    name: z.string(),
    born: z.date().optional(),
    label: z.string().optional(),
  }),
});

const faultLink = defineEdge("faultLink", {
  schema: z.object({ note: z.string().optional() }),
});

function itemGraph(graphId: string) {
  return defineGraph({
    id: graphId,
    nodes: {
      FaultItem: {
        type: FaultItem,
        onDelete: "cascade",
        unique: [
          {
            name: "fault_item_name",
            fields: ["name"],
            scope: "kind",
            collation: "binary",
          },
          {
            name: "fault_item_born",
            fields: ["born"],
            scope: "kind",
            collation: "binary",
            where: (props) => requireDefined(props["born"]).isNotNull(),
          },
        ],
      },
    },
    edges: {
      faultLink: {
        type: faultLink,
        from: [FaultItem],
        to: [FaultItem],
        cardinality: "one",
      },
    },
  });
}

type ItemGraph = ReturnType<typeof itemGraph>;
type ItemStore = Store<ItemGraph>;
type ItemWriter = ItemStore | TransactionContext<ItemGraph>;

const FaultSource = defineNode("FaultSource", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});
const FaultFact = defineNode("FaultFact", {
  schema: z.object({ label: z.string(), at: z.date() }),
});
const FaultJustification = defineNode("FaultJustification", {
  schema: z.object({ label: z.string() }),
});
const faultPremiseOf = defineEdge("faultPremiseOf");
const faultDerives = defineEdge("faultDerives");

function provenanceGraph(graphId: string) {
  return defineGraph({
    id: graphId,
    nodes: {
      FaultSource: { type: FaultSource },
      FaultFact: {
        type: FaultFact,
        unique: [
          {
            name: "fault_fact_at",
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      FaultJustification: { type: FaultJustification },
    },
    edges: {
      faultPremiseOf: {
        type: faultPremiseOf,
        from: [FaultSource],
        to: [FaultJustification],
      },
      faultDerives: {
        type: faultDerives,
        from: [FaultJustification],
        to: [FaultFact],
      },
    },
  });
}

type ProvenanceGraph = ReturnType<typeof provenanceGraph>;
type ProvenanceStore = HistoryStore<ProvenanceGraph>;

const PROVENANCE_CONFIG = {
  source: { kinds: ["FaultSource"] },
  justification: { kind: "FaultJustification" },
  fact: { kinds: ["FaultFact"] },
  premiseOf: { kind: "faultPremiseOf" },
  derives: { kind: "faultDerives" },
} as const;

function retraction(store: ProvenanceStore) {
  return createRetractionCapability<ProvenanceGraph, typeof PROVENANCE_CONFIG>(
    store,
    PROVENANCE_CONFIG,
  );
}

function day(n: number): Date {
  return new Date(Date.UTC(2000, 0, n));
}

function itemRef(id: string) {
  return { kind: "FaultItem" as const, id };
}

// ---------------------------------------------------------------------------
// Fixtures: how a family's graph is installed, seeded, reopened over a gated
// backend, and probed.
// ---------------------------------------------------------------------------

type Fixture<S, Tx> = Readonly<{
  name: string;
  /** Installs the schema on the suite's backend and seeds it. */
  install: (backend: GraphBackend, graphId: string) => Promise<S>;
  /** The same graph's store over another backend, schema already installed. */
  reopen: (backend: GraphBackend, graphId: string) => S;
  adopt: (
    backend: AdapterBackend<unknown>,
    graphId: string,
    native: unknown,
    body: (store: S, tx: Tx) => Promise<void>,
  ) => Promise<void>;
  transaction: (store: S, body: (tx: Tx) => Promise<void>) => Promise<void>;
  sentinel: (tx: Tx) => Promise<unknown>;
  probe: (tx: Tx) => Promise<unknown>;
  /** Second holders of live unique values and slots that were admitted. */
  duplicates: (store: S) => Promise<readonly string[]>;
}>;

async function seedItems(store: ItemStore): Promise<void> {
  await store.nodes.FaultItem.create({ name: "a", born: day(1) }, { id: "a" });
  await store.nodes.FaultItem.create({ name: "b", born: day(2) }, { id: "b" });
  await store.nodes.FaultItem.create({ name: "c" }, { id: "c" });
  await store.nodes.FaultItem.create({ name: "d", born: day(4) }, { id: "d" });
  await store.nodes.FaultItem.delete("d" as never);
  await store.edges.faultLink.create(
    itemRef("a"),
    itemRef("b"),
    {},
    {
      id: "ab",
    },
  );
  await store.edges.faultLink.create(
    itemRef("c"),
    itemRef("a"),
    {},
    {
      id: "ca",
    },
  );
  await store.edges.faultLink.delete("ca" as never);
}

async function admitted(work: () => Promise<unknown>): Promise<boolean> {
  try {
    await work();
    return true;
  } catch {
    return false;
  }
}

type ItemFixture = Fixture<ItemStore, TransactionContext<ItemGraph>>;

/** How a transaction on the item graph is opened, probed and checked. */
const ITEM_FIXTURE_PROBES: Omit<
  ItemFixture,
  "name" | "install" | "reopen" | "adopt"
> = {
  transaction: (store, body) => store.transaction(body),
  sentinel: (tx) =>
    tx.nodes.FaultItem.create({ name: SENTINEL_ID }, { id: SENTINEL_ID }),
  probe: (tx) =>
    tx.nodes.FaultItem.create({ name: PROBE_ID }, { id: PROBE_ID }),
  duplicates: async (store) => {
    const found: string[] = [];
    const nodes = await store.nodes.FaultItem.find();
    for (const node of nodes) {
      if (
        await admitted(() => store.nodes.FaultItem.create({ name: node.name }))
      ) {
        found.push(`name ${node.name} beside ${node.id}`);
      }
      const born = node.born as unknown;
      if (born !== undefined) {
        const instant = new Date(born as string | Date);
        if (
          await admitted(() =>
            store.nodes.FaultItem.create({
              name: `born-twin-${node.id}`,
              born: instant,
            }),
          )
        ) {
          found.push(`born ${instant.toISOString()} beside ${node.id}`);
        }
      }
    }
    const target = await store.nodes.FaultItem.create({
      name: "duplicate-probe-target",
    });
    const edges = await store.edges.faultLink.find();
    for (const edge of edges) {
      if (
        await admitted(() =>
          store.edges.faultLink.create(
            itemRef(edge.fromId),
            itemRef(target.id),
            {},
          ),
        )
      ) {
        found.push(`outgoing faultLink of ${edge.fromId} beside ${edge.id}`);
      }
    }
    return found;
  },
};

/** The item graph's fixture, on a plain store or on a history store. */
function itemFixture(history: boolean): ItemFixture {
  const options = history ? { history: true as const } : undefined;
  return {
    ...ITEM_FIXTURE_PROBES,
    name: history ? "items on a history store" : "items",
    install: async (backend, graphId) => {
      const [store] = await createStoreWithSchema(
        itemGraph(graphId),
        backend,
        options,
      );
      await seedItems(store);
      return store;
    },
    reopen: (backend, graphId) =>
      createStore(itemGraph(graphId), backend, options),
    adopt: async (backend, graphId, native, body) => {
      if (history) {
        const store = createAdapterStore(itemGraph(graphId), backend, {
          history: true,
        });
        await store.withRecordedTransaction(native, (tx) => body(store, tx));
      } else {
        const store = createAdapterStore(itemGraph(graphId), backend);
        await body(store, store.withTransaction(native));
      }
    },
  };
}

const ITEM_FIXTURES: readonly ItemFixture[] = [
  itemFixture(false),
  itemFixture(true),
];

const PROVENANCE_FIXTURE: Fixture<
  ProvenanceStore,
  TransactionContext<ProvenanceGraph>
> = {
  name: "provenance",
  install: async (backend, graphId) => {
    const [store] = await createStoreWithSchema(
      provenanceGraph(graphId),
      backend,
      { history: true },
    );
    const live = await store.nodes.FaultSource.create(
      { label: "live" },
      { id: "live-source" },
    );
    const retracted = await store.nodes.FaultSource.create(
      { label: "retracted" },
      { id: "retracted-source" },
    );
    const holding = await store.nodes.FaultFact.create(
      { label: "holding", at: day(1) },
      { id: "holding-fact" },
    );
    const dead = await store.nodes.FaultFact.create(
      { label: "dead", at: day(2) },
      { id: "dead-fact" },
    );
    const holdingWhy = await store.nodes.FaultJustification.create(
      { label: "holding-why" },
      { id: "holding-why" },
    );
    const deadWhy = await store.nodes.FaultJustification.create(
      { label: "dead-why" },
      { id: "dead-why" },
    );
    await store.edges.faultPremiseOf.create(
      live,
      holdingWhy,
      {},
      {
        id: "live-premise",
      },
    );
    await store.edges.faultDerives.create(
      holdingWhy,
      holding,
      {},
      {
        id: "holding-derives",
      },
    );
    await store.edges.faultPremiseOf.create(
      retracted,
      deadWhy,
      {},
      {
        id: "retracted-premise",
      },
    );
    await store.edges.faultDerives.create(
      deadWhy,
      dead,
      {},
      {
        id: "dead-derives",
      },
    );
    await retraction(store).retract(retracted);
    return store;
  },
  reopen: (backend, graphId) =>
    createStore(provenanceGraph(graphId), backend, { history: true }),
  adopt: async (backend, graphId, native, body) => {
    const store = createAdapterStore(provenanceGraph(graphId), backend, {
      history: true,
    });
    await store.withRecordedTransaction(native, (tx) => body(store, tx));
  },
  transaction: (store, body) => store.transaction(body),
  sentinel: (tx) =>
    tx.nodes.FaultSource.create({ label: SENTINEL_ID }, { id: SENTINEL_ID }),
  probe: (tx) =>
    tx.nodes.FaultSource.create({ label: PROBE_ID }, { id: PROBE_ID }),
  duplicates: async (store) => {
    const found: string[] = [];
    for (const fact of await store.nodes.FaultFact.find()) {
      const instant = new Date(fact.at);
      if (
        await admitted(() =>
          store.nodes.FaultFact.create({ label: "twin", at: instant }),
        )
      ) {
        found.push(`at ${instant.toISOString()} beside ${fact.id}`);
      }
    }
    return found;
  },
};

// ---------------------------------------------------------------------------
// Families
// ---------------------------------------------------------------------------

type Family<S, Tx> = Readonly<{
  name: string;
  /** The call inside the caller's transaction; absent when it has no tx form. */
  inTransaction?: (store: S, tx: Tx) => Promise<unknown>;
  /** The call on the Store itself. */
  standalone: (store: S) => Promise<unknown>;
}>;

type ItemFamily = Family<ItemStore, TransactionContext<ItemGraph>>;

/** A family whose call is the same on the Store and on a transaction. */
function itemFamily(
  name: string,
  call: (writer: ItemWriter) => Promise<unknown>,
): ItemFamily {
  return {
    name,
    inTransaction: (_store, tx) => call(tx),
    standalone: (store) => call(store),
  };
}

const ITEM_FAMILIES: readonly ItemFamily[] = [
  itemFamily("node create", (w) =>
    w.nodes.FaultItem.create({ name: "n", born: day(9) }, { id: "n" }),
  ),
  itemFamily("node update moving keys", (w) =>
    w.nodes.FaultItem.update("a" as never, { name: "a2", born: day(10) }),
  ),
  itemFamily("node update label only", (w) =>
    w.nodes.FaultItem.update("a" as never, { label: "relabelled" }),
  ),
  itemFamily("node upsertById existing", (w) =>
    w.nodes.FaultItem.upsertById("a", { name: "a3", born: day(11) }),
  ),
  itemFamily("node upsertById resurrection", (w) =>
    w.nodes.FaultItem.upsertById("d", { name: "d", born: day(12) }),
  ),
  itemFamily("node upsertById create", (w) =>
    w.nodes.FaultItem.upsertById("u", { name: "u", born: day(21) }),
  ),
  itemFamily("node bulkUpsertById mixed", (w) =>
    w.nodes.FaultItem.bulkUpsertById([
      { id: "a", props: { name: "a4", born: day(13) } },
      { id: "f", props: { name: "f", born: day(14) } },
    ]),
  ),
  itemFamily("node bulkReplaceById", (w) =>
    w.nodes.FaultItem.bulkReplaceById([
      { id: "a", props: { name: "a5" } },
      { id: "b", props: { name: "b5" } },
    ]),
  ),
  itemFamily("node bulkCreate", (w) =>
    w.nodes.FaultItem.bulkCreate([
      { id: "x1", props: { name: "x1", born: day(15) } },
      { id: "x2", props: { name: "x2", born: day(16) } },
    ]),
  ),
  itemFamily("node bulkInsert", (w) =>
    w.nodes.FaultItem.bulkInsert([
      { id: "y1", props: { name: "y1" } },
      { id: "y2", props: { name: "y2" } },
    ]),
  ),
  itemFamily("node delete cascading an edge", (w) =>
    w.nodes.FaultItem.delete("a" as never),
  ),
  itemFamily("node hardDelete cascading an edge", (w) =>
    w.nodes.FaultItem.hardDelete("a" as never),
  ),
  itemFamily("node bulkDelete", (w) =>
    w.nodes.FaultItem.bulkDelete(["a", "b"] as never),
  ),
  itemFamily("node bulkHardDelete", (w) =>
    w.nodes.FaultItem.bulkHardDelete(["a", "b"] as never),
  ),
  itemFamily("node updateWhere moving a key", (w) =>
    w.nodes.FaultItem.updateWhere({
      where: (props) => props.name.eq("a"),
      patch: { born: day(17) },
    }),
  ),
  itemFamily("node compareAndSet", (w) =>
    w.nodes.FaultItem.compareAndSet("a" as never, {
      expected: { name: "a" },
      patch: { name: "a6", born: day(18) },
    }),
  ),
  itemFamily("node getOrCreateByConstraint create", (w) =>
    w.nodes.FaultItem.getOrCreateByConstraint("fault_item_name", {
      name: "g0",
      born: day(22),
    }),
  ),
  itemFamily("node getOrCreateByConstraint resurrect", (w) =>
    w.nodes.FaultItem.getOrCreateByConstraint("fault_item_name", {
      name: "d",
      born: day(4),
    }),
  ),
  itemFamily("node getOrCreateByConstraint update", (w) =>
    w.nodes.FaultItem.getOrCreateByConstraint(
      "fault_item_name",
      { name: "a", born: day(19) },
      { ifExists: "update" },
    ),
  ),
  itemFamily("node bulkGetOrCreateByConstraint", (w) =>
    w.nodes.FaultItem.bulkGetOrCreateByConstraint("fault_item_name", [
      { props: { name: "d", born: day(4) } },
      { props: { name: "g", born: day(20) } },
    ]),
  ),
  itemFamily("edge create", (w) =>
    w.edges.faultLink.create(itemRef("b"), itemRef("c"), {}, { id: "bc" }),
  ),
  itemFamily("edge create taking over a tombstoned claim", (w) =>
    w.edges.faultLink.create(itemRef("c"), itemRef("b"), {}, { id: "cb" }),
  ),
  itemFamily("edge update", (w) =>
    w.edges.faultLink.update("ab" as never, { note: "z" }),
  ),
  itemFamily("edge delete", (w) => w.edges.faultLink.delete("ab" as never)),
  itemFamily("edge hardDelete", (w) =>
    w.edges.faultLink.hardDelete("ab" as never),
  ),
  itemFamily("edge bulkCreate", (w) =>
    w.edges.faultLink.bulkCreate([
      { from: itemRef("b"), to: itemRef("c"), id: "e1" },
      { from: itemRef("c"), to: itemRef("b"), id: "e2" },
    ]),
  ),
  itemFamily("edge bulkInsert", (w) =>
    w.edges.faultLink.bulkInsert([
      { from: itemRef("b"), to: itemRef("c"), id: "e1" },
      { from: itemRef("c"), to: itemRef("b"), id: "e2" },
    ]),
  ),
  itemFamily("edge bulkUpsertById mixed", (w) =>
    w.edges.faultLink.bulkUpsertById([
      { id: "ab", from: itemRef("a"), to: itemRef("b"), props: { note: "u" } },
      { id: "e3", from: itemRef("b"), to: itemRef("c"), props: {} },
    ]),
  ),
  itemFamily("edge bulkDelete", (w) =>
    w.edges.faultLink.bulkDelete(["ab"] as never),
  ),
  itemFamily("edge bulkHardDelete", (w) =>
    w.edges.faultLink.bulkHardDelete(["ab", "ca"] as never),
  ),
  itemFamily("edge getOrCreateByEndpoints", (w) =>
    w.edges.faultLink.getOrCreateByEndpoints(itemRef("b"), itemRef("c"), {}),
  ),
];

const IMPORT_GRAPH_FAMILY: ItemFamily = {
  name: "importGraph update and create",
  standalone: (store) =>
    importGraph(store, importDocument(), {
      onConflict: "update",
      onUnknownProperty: "error",
      validateReferences: true,
      batchSize: 100,
      refreshStatistics: false,
    }),
};

function importDocument(): GraphData {
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: "2000-01-01T00:00:00.000Z",
    source: { type: "external", description: "write fault injection" },
    nodes: [
      { kind: "FaultItem", id: "a", properties: { name: "a7" } },
      { kind: "FaultItem", id: "i1", properties: { name: "i1" } },
    ],
    edges: [
      {
        kind: "faultLink",
        id: "i1c",
        from: { kind: "FaultItem", id: "i1" },
        to: { kind: "FaultItem", id: "c" },
        properties: {},
      },
    ],
  };
}

type ProvenanceFamily = Family<
  ProvenanceStore,
  TransactionContext<ProvenanceGraph>
>;

function provenanceSource(id: string) {
  return { kind: "FaultSource" as const, id };
}

const PROVENANCE_FAMILIES: readonly ProvenanceFamily[] = [
  {
    name: "provenance retract",
    inTransaction: (store, tx) =>
      retraction(store).retract(provenanceSource("live-source"), tx),
    standalone: (store) =>
      retraction(store).retract(provenanceSource("live-source")),
  },
  {
    name: "provenance unRetract",
    inTransaction: (store, tx) =>
      retraction(store).unRetract(provenanceSource("retracted-source"), tx),
    standalone: (store) =>
      retraction(store).unRetract(provenanceSource("retracted-source")),
  },
];

/**
 * Refusals TypeGraph can decide before its first mutating statement. Named
 * `refusal: …` so their ledger keys sort apart from the faulted families.
 */
const ITEM_REFUSALS: readonly ItemFamily[] = [
  itemFamily("refusal: node create failing validation", (w) =>
    w.nodes.FaultItem.create({ name: 7 } as never, { id: "n" }),
  ),
  itemFamily("refusal: node create taking a held key", (w) =>
    w.nodes.FaultItem.create({ name: "a" }, { id: "n" }),
  ),
  itemFamily("refusal: node create with an existing id", (w) =>
    w.nodes.FaultItem.create({ name: "n" }, { id: "a" }),
  ),
  itemFamily("refusal: node update taking a held key", (w) =>
    w.nodes.FaultItem.update("a" as never, { name: "b" }),
  ),
  itemFamily("refusal: node bulkCreate repeating an id", (w) =>
    w.nodes.FaultItem.bulkCreate([
      { id: "x1", props: { name: "x1" } },
      { id: "x1", props: { name: "x2" } },
    ]),
  ),
  itemFamily("refusal: node bulkCreate with an existing id", (w) =>
    w.nodes.FaultItem.bulkCreate([
      { id: "x1", props: { name: "x1" } },
      { id: "a", props: { name: "x2" } },
    ]),
  ),
  itemFamily("refusal: node bulkReplaceById colliding in the batch", (w) =>
    w.nodes.FaultItem.bulkReplaceById([
      { id: "a", props: { name: "z" } },
      { id: "b", props: { name: "z" } },
    ]),
  ),
  itemFamily("refusal: node bulkUpsertById colliding in the batch", (w) =>
    w.nodes.FaultItem.bulkUpsertById([
      { id: "a", props: { name: "z" } },
      { id: "n1", props: { name: "z" } },
    ]),
  ),
  itemFamily("refusal: node updateWhere taking a held key", (w) =>
    w.nodes.FaultItem.updateWhere({
      where: (props) => props.name.eq("a"),
      patch: { name: "b" },
    }),
  ),
  itemFamily("refusal: edge create over an occupied slot", (w) =>
    w.edges.faultLink.create(itemRef("a"), itemRef("c"), {}),
  ),
  itemFamily("refusal: edge create with an existing id", (w) =>
    w.edges.faultLink.create(itemRef("b"), itemRef("c"), {}, { id: "ab" }),
  ),
  itemFamily("refusal: edge bulkCreate with an existing id", (w) =>
    w.edges.faultLink.bulkCreate([
      { id: "ab", from: itemRef("b"), to: itemRef("c") },
    ]),
  ),
  itemFamily("refusal: edge bulkCreate repeating an id", (w) =>
    w.edges.faultLink.bulkCreate([
      { id: "dup", from: itemRef("b"), to: itemRef("c") },
      { id: "dup", from: itemRef("c"), to: itemRef("b") },
    ]),
  ),
  itemFamily("refusal: edge bulkCreate colliding on a slot in the batch", (w) =>
    w.edges.faultLink.bulkCreate([
      { from: itemRef("b"), to: itemRef("c") },
      { from: itemRef("b"), to: itemRef("a") },
    ]),
  ),
  itemFamily("refusal: edge bulkUpsertById moving an endpoint", (w) =>
    w.edges.faultLink.bulkUpsertById([
      { id: "e1", from: itemRef("b"), to: itemRef("c"), props: {} },
      { id: "ab", from: itemRef("c"), to: itemRef("a"), props: {} },
    ]),
  ),
];

// ---------------------------------------------------------------------------
// Table snapshots
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Attribution: which completed mutating call can have landed a residue
// ---------------------------------------------------------------------------

type LogicalTable = "nodes" | "edges" | "uniques" | "edgeClaims" | "fulltext";

function memberTables(member: string): readonly LogicalTable[] | "any" {
  if (member.includes("Unique")) return ["uniques"];
  if (/EdgeCardinality|EdgeClaims/.test(member)) return ["edgeClaims"];
  if (member.includes("Fulltext")) return ["fulltext"];
  if (member.includes("Edge")) return ["edges"];
  if (member.includes("Node")) return ["nodes"];
  return "any";
}

/** The logical relation a physical table name stands for, by its suffix. */
function logicalTable(physical: string): string {
  if (physical.endsWith("uniques")) return "uniques";
  if (physical.endsWith("edge_claims")) return "edgeClaims";
  if (physical.includes("fulltext")) return "fulltext";
  if (physical.endsWith("_edges") || physical === "edges") return "edges";
  if (physical.endsWith("_nodes") || physical === "nodes") return "nodes";
  return physical;
}

function residueTables(
  expected: TableRows,
  actual: TableRows,
): ReadonlySet<string> {
  const touched = new Set<string>();
  for (const line of tableDiff(expected, actual)) {
    const physical = line.trim().split(" ")[1] ?? "";
    touched.add(logicalTable(physical));
  }
  return touched;
}

function landedBy(
  calls: readonly string[],
  ordinal: number,
  mode: WriteFaultMode,
  residue: ReadonlySet<string>,
): readonly string[] {
  const completed = mode === "after" ? ordinal : ordinal - 1;
  return calls.slice(0, completed).flatMap((member, index) => {
    const tables = memberTables(member);
    const lands =
      tables === "any" || tables.some((table) => residue.has(table));
    return lands ? [`${member}#${index + 1}`] : [];
  });
}

// ---------------------------------------------------------------------------
// One case
// ---------------------------------------------------------------------------

type Form = "transaction" | "standalone" | "adopted" | "derived-root";
const FORMS: readonly Form[] = [
  "transaction",
  "standalone",
  "adopted",
  "derived-root",
];
const FORM_EXCLUSIONS = [
  {
    family: "importGraph update and create",
    form: "transaction",
    reason: "importGraph has no transaction-context entry",
  },
  {
    family: "importGraph update and create",
    form: "adopted",
    reason: "importGraph has no transaction-context entry",
  },
] as const;

function formsFor(
  family: Readonly<{ name: string; inTransaction?: unknown }>,
): readonly Form[] {
  return FORMS.filter((form) => {
    const excluded = FORM_EXCLUSIONS.find(
      (entry) => entry.family === family.name && entry.form === form,
    );
    if (excluded !== undefined) return false;
    if (
      (form === "transaction" || form === "adopted") &&
      family.inTransaction === undefined
    )
      throw new Error(`${family.name}: unnamed ${form} exclusion`);
    return true;
  });
}

type Fault = Readonly<{ mode: WriteFaultMode; at: number }> | "unfaulted";

type CaseRun = Readonly<{
  pre: TableRows;
  post: TableRows;
  calls: readonly string[];
  fired: boolean;
  callError: unknown;
  probeError: unknown;
  transactionError: unknown;
}>;

type Sweep<S, Tx> = Readonly<{
  context: IntegrationTestContext;
  fixture: Fixture<S, Tx>;
  family: Family<S, Tx>;
  nextGraphId: () => string;
}>;

/**
 * The outcomes that meet a case's contract. A faulted call may have run
 * statements before it failed, so the transaction it ran in is restored or
 * doomed; a refusal decided before any statement leaves it usable and
 * unchanged.
 */
const FAULTED_CONTRACT: ReadonlySet<Verdict> = new Set(["restored", "doomed"]);
const REFUSAL_CONTRACT: ReadonlySet<Verdict> = new Set(["restored"]);

function describeError(error: unknown): string {
  if (error === undefined) return "none";
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return `${error.name}${typeof code === "string" ? ` ${code}` : ""}: ${error.message.slice(0, 160)}`;
  }
  return JSON.stringify(error);
}

async function runCase<S, Tx>(
  sweep: Sweep<S, Tx>,
  form: Form,
  fault: Fault,
  withCall: boolean,
): Promise<CaseRun & Readonly<{ base: S; graphId: string }>> {
  const backend = sweep.context.getBackend();
  const graphId = sweep.nextGraphId();
  const base = await sweep.fixture.install(backend, graphId);
  const pre = await snapshotGraphTables(backend, graphId);
  const target = form === "derived-root" ? forwardingBackend(backend) : backend;
  const gated = faultGatedBackend(target);
  const store = sweep.fixture.reopen(gated.backend, graphId);
  const plan = fault === "unfaulted" ? undefined : fault;
  let callError: unknown;
  let probeError: unknown;
  let transactionError: unknown;

  async function armedCall(gate: WriteFaultGate, call: () => Promise<unknown>) {
    gate.arm(plan);
    try {
      await call();
    } catch (error) {
      callError = error;
    } finally {
      gate.disarm();
    }
  }

  if (form === "transaction") {
    const inTransaction = sweep.family.inTransaction;
    try {
      await sweep.fixture.transaction(store, async (tx) => {
        await sweep.fixture.sentinel(tx);
        if (withCall && inTransaction !== undefined) {
          await armedCall(gated.gate, () => inTransaction(store, tx));
        }
        try {
          await sweep.fixture.probe(tx);
        } catch (error) {
          probeError = error;
        }
      });
    } catch (error) {
      transactionError = error;
    }
  } else if (form === "adopted") {
    try {
      await backend.transactionWithNative(async (_transaction, native) => {
        await sweep.fixture.adopt(
          gated.backend as AdapterBackend<unknown>,
          graphId,
          native,
          async (adopted, tx) => {
            await sweep.fixture.sentinel(tx);
            const inTransaction = sweep.family.inTransaction;
            if (withCall && inTransaction !== undefined)
              await armedCall(gated.gate, () => inTransaction(adopted, tx));
            try {
              await sweep.fixture.probe(tx);
            } catch (error) {
              probeError = error;
            }
          },
        );
      });
    } catch (error) {
      transactionError = error;
    }
  } else if (withCall) {
    await armedCall(gated.gate, () => sweep.family.standalone(store));
  }

  return {
    base,
    graphId,
    pre,
    post: await snapshotGraphTables(backend, graphId),
    calls: gated.gate.calls(),
    fired: gated.gate.fired(),
    callError,
    probeError,
    transactionError,
  };
}

type Verdict =
  | "restored"
  | "doomed"
  | "call-resolved"
  | "partial-commit"
  | "committed-in-full-after-error"
  | "probe-refused"
  | "rejected-at-commit"
  | "probe-raw-error"
  | "rejected-with-residue"
  | "duplicate-admitted";

function transactionVerdict(
  run: CaseRun,
  restoredState: TableRows,
  fullState: TableRows,
): Verdict {
  if (run.callError === undefined) return "call-resolved";
  if (run.transactionError === undefined) {
    if (run.probeError !== undefined) return "probe-refused";
    if (sameRows(restoredState, run.post)) return "restored";
    return sameRows(fullState, run.post) ?
        "committed-in-full-after-error"
      : "partial-commit";
  }
  if (!sameRows(run.pre, run.post)) return "rejected-with-residue";
  if (run.probeError === undefined) return "rejected-at-commit";
  return isTransactionDoomed(run.probeError) ? "doomed" : "probe-raw-error";
}

function standaloneVerdict(run: CaseRun, fullState: TableRows): Verdict {
  if (run.callError === undefined) return "call-resolved";
  if (sameRows(run.pre, run.post)) return "restored";
  return sameRows(fullState, run.post) ?
      "committed-in-full-after-error"
    : "partial-commit";
}

/** The state a violating case should have left, to diff its residue against. */
function nearestLegalState(
  form: Form,
  run: CaseRun,
  restoredState: TableRows,
): TableRows {
  return (
      (form === "transaction" || form === "adopted") &&
        run.transactionError === undefined
    ) ?
      restoredState
    : run.pre;
}

async function judge<S, Tx>(
  sweep: Sweep<S, Tx>,
  contract: ReadonlySet<Verdict>,
  form: Form,
  fault: Fault,
  run: CaseRun & Readonly<{ base: S }>,
  expectedCalls: readonly string[],
  restoredState: TableRows,
  fullState: TableRows,
): Promise<ObservedViolation | undefined> {
  const faultLabel =
    fault === "unfaulted" ? "unfaulted" : (
      `${fault.mode} #${fault.at} ${expectedCalls[fault.at - 1] ?? "?"}`
    );
  const key = `${sweep.fixture.name} | ${sweep.family.name} | ${form} | ${faultLabel}`;
  if (fault !== "unfaulted" && !run.fired) {
    throw new Error(
      `${key}: the fault was never raised. Dry run called [${expectedCalls.join(", ")}], armed run called [${run.calls.join(", ")}]: the family's mutating calls are not deterministic.`,
    );
  }
  let verdict =
    form === "transaction" || form === "adopted" ?
      transactionVerdict(run, restoredState, fullState)
    : standaloneVerdict(run, fullState);
  if (contract.has(verdict)) return undefined;

  const legal = nearestLegalState(form, run, restoredState);
  const diff = tableDiff(legal, run.post);
  const duplicates =
    diff.length === 0 ? [] : await sweep.fixture.duplicates(run.base);
  if (duplicates.length > 0) verdict = "duplicate-admitted";

  const residue = residueTables(legal, run.post);
  const writers =
    fault === "unfaulted" ?
      run.calls.map((member, index) => `${member}#${index + 1}`)
    : landedBy(run.calls, fault.at, fault.mode, residue);
  const residueText =
    residue.size === 0 ? "no residue" : `residue in ${[...residue].join(", ")}`;
  const reason = `${residueText}; stray effect landed by ${writers.length === 0 ? "none" : writers.join(", ")}`;
  const details = [
    `  fixture=${sweep.fixture.name} family=${sweep.family.name} form=${form} fault=${faultLabel}`,
    `  calls: ${run.calls.join(", ") || "none"}`,
    `  call error: ${describeError(run.callError)}`,
    `  probe error: ${describeError(run.probeError)}`,
    `  transaction error: ${describeError(run.transactionError)}`,
    ...(duplicates.length === 0 ?
      []
    : [`  duplicates: ${duplicates.join("; ")}`]),
    `  table diff against the ${legal === run.pre ? "pre-state" : "restored state"}:`,
    ...(diff.length === 0 ? ["    (none)"] : diff),
  ].join("\n");
  return { key, verdict, reason, details };
}

// ---------------------------------------------------------------------------
// Sweeps
// ---------------------------------------------------------------------------

async function sweepFamily<S, Tx>(
  sweep: Sweep<S, Tx>,
): Promise<readonly ObservedViolation[]> {
  const violations: ObservedViolation[] = [];
  const restored = await runCase(sweep, "transaction", "unfaulted", false);
  const forms = formsFor(sweep.family);
  for (const form of forms) {
    const dry = await runCase(sweep, form, "unfaulted", true);
    if (dry.callError !== undefined || dry.transactionError !== undefined) {
      throw new Error(
        `${sweep.family.name} | ${form}: the unfaulted dry run failed.\n  call: ${describeError(dry.callError)}\n  transaction: ${describeError(dry.transactionError)}`,
      );
    }
    for (const mode of ["before", "after"] as const) {
      for (let at = 1; at <= dry.calls.length; at += 1) {
        const fault = { mode, at } as const;
        const run = await runCase(sweep, form, fault, true);
        const violation = await judge(
          sweep,
          FAULTED_CONTRACT,
          form,
          fault,
          run,
          dry.calls,
          restored.post,
          dry.post,
        );
        if (violation !== undefined) violations.push(violation);
      }
    }
  }
  return violations;
}

async function sweepRefusal<S, Tx>(
  sweep: Sweep<S, Tx>,
): Promise<readonly ObservedViolation[]> {
  const violations: ObservedViolation[] = [];
  const restored = await runCase(sweep, "transaction", "unfaulted", false);
  for (const form of formsFor(sweep.family)) {
    const run = await runCase(sweep, form, "unfaulted", true);
    const violation = await judge(
      sweep,
      REFUSAL_CONTRACT,
      form,
      "unfaulted",
      run,
      run.calls,
      restored.post,
      run.pre,
    );
    if (violation !== undefined) violations.push(violation);
  }
  return violations;
}

export function registerWriteFaultInjectionIntegrationTests(
  context: IntegrationTestContext,
): void {
  it("the fault matrix covers every write family in every form", () => {
    expect(ITEM_FAMILIES).toHaveLength(31);
    expect(IMPORT_GRAPH_FAMILY.name).toBe("importGraph update and create");
    expect(PROVENANCE_FAMILIES).toHaveLength(2);
    expect(ITEM_REFUSALS).toHaveLength(15);
    expect(FORM_EXCLUSIONS).toEqual([
      {
        family: IMPORT_GRAPH_FAMILY.name,
        form: "transaction",
        reason: "importGraph has no transaction-context entry",
      },
      {
        family: IMPORT_GRAPH_FAMILY.name,
        form: "adopted",
        reason: "importGraph has no transaction-context entry",
      },
    ]);
    for (const family of [
      ...ITEM_FAMILIES,
      ...PROVENANCE_FAMILIES,
      ...ITEM_REFUSALS,
    ])
      expect(formsFor(family)).toEqual(FORMS);
    expect(formsFor(IMPORT_GRAPH_FAMILY)).toEqual([
      "standalone",
      "derived-root",
    ]);
  });
  let graphCounter = 0;
  function nextGraphId(): string {
    graphCounter += 1;
    return `write_fault_${graphCounter}`;
  }

  function register<S, Tx>(
    fixture: Fixture<S, Tx>,
    families: readonly Family<S, Tx>[],
    sweepOne: (sweep: Sweep<S, Tx>) => Promise<readonly ObservedViolation[]>,
  ): void {
    for (const family of families) {
      it(
        `${family.name} meets the contract`,
        async () => {
          const observed = await sweepOne({
            context,
            fixture,
            family,
            nextGraphId,
          });
          expectLedgeredViolations(
            context.driver,
            `${fixture.name} | ${family.name} | `,
            observed,
          );
        },
        FAMILY_TIMEOUT_MS,
      );
    }
  }

  describe("a caught write failure restores or dooms (fault injection)", () => {
    describe.each(ITEM_FIXTURES)("$name", (fixture) => {
      register(fixture, ITEM_FAMILIES, sweepFamily);
      register(fixture, [IMPORT_GRAPH_FAMILY], sweepFamily);
    });
    register(PROVENANCE_FIXTURE, PROVENANCE_FAMILIES, sweepFamily);
  });

  describe("a refusal decided before any write restores, unfaulted", () => {
    describe.each(ITEM_FIXTURES)("$name", (fixture) => {
      register(fixture, ITEM_REFUSALS, sweepRefusal);
    });
  });
}
