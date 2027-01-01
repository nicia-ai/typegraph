import { type GraphDef } from "../core/define-graph";
import { type AnyEdgeType, type AnyNodeType } from "../core/types";
import { TransactionClosedError } from "../errors";
import {
  type IdentityFacade,
  type IdentityReadFacade,
  type IdentityWriteSummary,
} from "../identity/types";
import { type Assert, type Equal } from "../utils/type-assert";
import type {
  IDENTITY_HISTORY_NAMES,
  IDENTITY_READ_NAMES,
  IDENTITY_WRITE_NAMES,
} from "./collection-surface";
import { EDGE_WRITE_NAMES, NODE_WRITE_NAMES } from "./collection-surface";
import type { CapturedBulkInput } from "./collections/bulk-input";
import { refuseReadOnlyTransactionWrite } from "./operations/write-transaction";
import type {
  CompositionCascadedPart,
  EdgeWrites,
  GraphEdgeCollections,
  GraphNodeCollections,
  NodeWrites,
  TransactionReceipt,
} from "./types";

/**
 * A receipt as TypeGraph produces it, with `writes.clears` present.
 * {@link TransactionReceipt} keeps the count optional at the public boundary,
 * where a receipt may have been authored outside TypeGraph.
 */
export type ResolvedTransactionReceipt = TransactionReceipt &
  Readonly<{ writes: Readonly<{ clears: number }> }>;

/**
 * The one reader of an absent `writes.clears`: a receipt that omits it
 * recorded no clear.
 */
export function resolveTransactionReceipt(
  receipt: TransactionReceipt,
): ResolvedTransactionReceipt {
  return {
    ...receipt,
    writes: { ...receipt.writes, clears: receipt.writes.clears ?? 0 },
  };
}

export type NodeWriteMethodName = (typeof NODE_WRITE_NAMES)[number];
export type EdgeWriteMethodName = (typeof EDGE_WRITE_NAMES)[number];

// If these fail, the receipt wrapper drifted away from the collection write
// surface that defines NodeWrites / EdgeWrites.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _receiptNodeSurfaceIsComplete = Assert<
  Equal<NodeWriteMethodName, keyof NodeWrites<AnyNodeType, string>>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _receiptEdgeSurfaceIsComplete = Assert<
  Equal<
    EdgeWriteMethodName,
    keyof EdgeWrites<AnyEdgeType, AnyNodeType, AnyNodeType>
  >
>;
// wrapTransactionIdentity re-implements the facade method by method, so a new
// IdentityFacade method that nobody adds here would silently bypass both the
// receipt counters and the sealing guard.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _receiptIdentityFacadeIsComplete = Assert<
  Equal<
    | (typeof IDENTITY_READ_NAMES)[number]
    | (typeof IDENTITY_WRITE_NAMES)[number]
    | (typeof IDENTITY_HISTORY_NAMES)[number],
    keyof IdentityFacade<GraphDef>
  >
>;
// And the read/write split itself: a method the read facade exposes must be
// classified as a read, so StoreView's read-only identity surface stays honest.
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _identityReadSplitIsHonest = Assert<
  Equal<
    (typeof IDENTITY_READ_NAMES)[number],
    keyof IdentityReadFacade<GraphDef>
  >
>;

/**
 * The receipt's identity counter buckets, minus the derived `total` and
 * `transitions` — `transitions` is an annotation count recorded through its
 * own {@link TransactionReceiptRecorder.recordIdentityTransitions}, never
 * through {@link TransactionReceiptRecorder.recordIdentity}, because it must
 * not bump `identity.total` or the receipt's overall `total` the way a real
 * write kind does.
 */
export type IdentityWriteCounterName = Exclude<
  keyof IdentityWriteSummary,
  "total" | "transitions"
>;

export type TransactionReceiptRecorder = Readonly<{
  recordNode: (kind: string, count: number) => void;
  recordEdge: (kind: string, count: number) => void;
  recordIdentity: (kind: IdentityWriteCounterName, count: number) => void;
  /** Records one completed `tx.clear()`, a write intent of its own. */
  recordClear: () => void;
  /**
   * Records `count` identity transition-log notes flushed for this
   * transaction's graph — an annotation of the writes `recordIdentity`
   * already counted, so it touches only `identity.transitions`, never
   * `identity.total` or the receipt's overall `total`.
   */
  recordIdentityTransitions: (count: number) => void;
  /**
   * Records the composition parts one node delete's cascade removed. Not a
   * write intent at the collection surface — the caller issued ONE `delete`,
   * which `recordNode` already counted — so this touches no counter; it only
   * appends to the receipt's `cascadedParts`. Called by the delete's own row
   * work (`node-operations.ts`), which is the only place the cascade plan
   * exists.
   */
  recordCascadedParts: (parts: readonly CompositionCascadedPart[]) => void;
  /**
   * Marks the counts recorded so far and returns the restore that puts them
   * back: for a scope of the transaction whose rows a savepoint rolled back,
   * so the receipt never counts a write that does not commit.
   */
  checkpoint: () => () => void;
  snapshot: (
    recorded?: TransactionReceipt["recorded"],
  ) => ResolvedTransactionReceipt;
}> &
  TransactionWriteGate;

export type TransactionWriteGate = Readonly<{
  /**
   * Seals the gate when the callback's admitted calls have settled. Subsequent
   * writes through the retained transaction context throw.
   */
  seal: () => void;
  /**
   * The one gate in front of every write a transaction context offers, named
   * by `operation` (`tx.nodes.<Kind>.create()`, `tx.identity.assertSame()`,
   * …). Throws {@link TransactionClosedError} once {@link seal} has been called,
   * and refuses every write of a transaction opened with
   * `accessMode: "read_only"` (`refuseReadOnlyTransactionWrite`). Invoked
   * at the top of every wrapped write method, before the live write issues
   * any statement, so neither write reaches the backend: a post-seal write
   * would persist uncounted, and a read-only one would write on SQLite and
   * abort the caller's transaction with the engine's error on PostgreSQL.
   */
  assertWritable: (operation: string) => void;
}>;

/**
 * The access a transaction was opened with, as the transaction gate checks
 * writes on it: read-only only when the transaction was opened with
 * `accessMode: "read_only"`, for the graph the refusal names.
 */
export type TransactionWriteAccess =
  Readonly<{ readOnly: false }> | Readonly<{ readOnly: true; graphId: string }>;

const READ_WRITE_ACCESS: TransactionWriteAccess = { readOnly: false };

export function createTransactionWriteGate(
  access: TransactionWriteAccess,
): TransactionWriteGate {
  let sealed = false;
  return {
    seal(): void {
      sealed = true;
    },

    assertWritable(operation): void {
      if (sealed) throw new TransactionClosedError();
      if (access.readOnly) {
        refuseReadOnlyTransactionWrite(
          operation,
          access.graphId,
          'Remove accessMode: "read_only" from the store.transaction options when the transaction must write.',
        );
      }
    },
  };
}

type WrappedMethod = (...args: unknown[]) => Promise<unknown>;

/**
 * The arguments a write's intent is counted from: a single write passes
 * none; a bulk write passes its input list as `captureBulkInput` read
 * it (after a constraint name, for `bulkGetOrCreateByConstraint`), so its
 * count is the length of the list its rows are written from.
 */
export type WriteIntentArguments = readonly (
  string | CapturedBulkInput<unknown>
)[];

type WriteIntentCounter = (args: WriteIntentArguments) => number;

function inputLength(value: string | CapturedBulkInput<unknown> | undefined) {
  return typeof value === "object" ? value.length : 0;
}

function countSingleWrite(): number {
  return 1;
}

function countBulkInputAt(index: number): WriteIntentCounter {
  return (args) => inputLength(args[index]);
}

// `satisfies Record<...MethodName, ...>` forces a per-method decision: a new
// write method fails to compile here until its intent count is chosen, so a
// future bulk method cannot silently fall back to counting 1 per call.
const NODE_WRITE_INTENT_COUNTERS = {
  create: countSingleWrite,
  createFromRecord: countSingleWrite,
  update: countSingleWrite,
  reparent: countSingleWrite,
  bulkReparent: countBulkInputAt(0),
  compareAndSet: countSingleWrite,
  updateWhere: countSingleWrite,
  delete: countSingleWrite,
  hardDelete: countSingleWrite,
  upsertById: countSingleWrite,
  upsertByIdFromRecord: countSingleWrite,
  bulkCreate: countBulkInputAt(0),
  bulkReplaceById: countBulkInputAt(0),
  bulkUpsertById: countBulkInputAt(0),
  bulkInsert: countBulkInputAt(0),
  bulkDelete: countBulkInputAt(0),
  bulkHardDelete: countBulkInputAt(0),
  getOrCreateByConstraint: countSingleWrite,
  bulkGetOrCreateByConstraint: countBulkInputAt(1),
} as const satisfies Record<NodeWriteMethodName, WriteIntentCounter>;

const EDGE_WRITE_INTENT_COUNTERS = {
  create: countSingleWrite,
  update: countSingleWrite,
  delete: countSingleWrite,
  hardDelete: countSingleWrite,
  bulkCreate: countBulkInputAt(0),
  bulkUpsertById: countBulkInputAt(0),
  bulkInsert: countBulkInputAt(0),
  bulkDelete: countBulkInputAt(0),
  bulkHardDelete: countBulkInputAt(0),
  getOrCreateByEndpoints: countSingleWrite,
  bulkGetOrCreateByEndpoints: countBulkInputAt(0),
} as const satisfies Record<EdgeWriteMethodName, WriteIntentCounter>;

// Null-prototype buckets: kind names are arbitrary identifiers, so
// `constructor`, `toString`, or `__proto__` are valid kinds. On a plain `{}`
// they would read inherited Object.prototype members (corrupting the count)
// or trigger the `__proto__` setter (dropping it).
function createCountBucket(): Record<string, number> {
  return Object.create(null) as Record<string, number>;
}

function increment(
  counts: Record<string, number>,
  kind: string,
  count: number,
): void {
  if (count === 0) return;
  counts[kind] = (counts[kind] ?? 0) + count;
}

/** Puts a count bucket back to `saved`, its contents at a checkpoint. */
function restoreCounts(
  counts: Record<string, number>,
  saved: Readonly<Record<string, number>>,
): void {
  for (const kind of Object.keys(counts)) {
    if (!Object.hasOwn(saved, kind)) Reflect.deleteProperty(counts, kind);
  }
  for (const [kind, count] of Object.entries(saved)) counts[kind] = count;
}

/**
 * One receipt's running counts. Each recorder owns exactly one: the outer
 * transaction's receipt, or the sub-receipt of one `tx.measure` scope. Scope
 * attribution is structural — a scope is a *second* recorder wrapping the outer
 * collections again (see `attachMeasure` in store.ts) — so no recorder ever
 * needs to know about another's scopes.
 */
interface WriteCounters {
  readonly nodes: Record<string, number>;
  readonly edges: Record<string, number>;
  readonly identity: { -readonly [K in keyof IdentityWriteSummary]: number };
  clears: number;
  total: number;
  /** Appended in delete order; each entry is one cascade's leaf-first closure. */
  readonly cascadedParts: CompositionCascadedPart[];
}

export function createTransactionReceiptRecorder(
  access: TransactionWriteAccess = READ_WRITE_ACCESS,
): TransactionReceiptRecorder {
  const counters: WriteCounters = {
    nodes: createCountBucket(),
    edges: createCountBucket(),
    identity: {
      sameAssertions: 0,
      differentAssertions: 0,
      retractions: 0,
      transitions: 0,
      total: 0,
    },
    clears: 0,
    total: 0,
    cascadedParts: [],
  };
  return {
    ...createTransactionWriteGate(access),
    recordNode(kind, count): void {
      increment(counters.nodes, kind, count);
      counters.total += count;
    },

    recordEdge(kind, count): void {
      increment(counters.edges, kind, count);
      counters.total += count;
    },

    recordIdentity(kind, count): void {
      counters.identity[kind] += count;
      counters.identity.total += count;
      counters.total += count;
    },

    recordClear(): void {
      counters.clears += 1;
      counters.total += 1;
    },

    recordIdentityTransitions(count): void {
      if (count === 0) return;
      counters.identity.transitions += count;
    },

    recordCascadedParts(parts): void {
      counters.cascadedParts.push(...parts);
    },

    checkpoint(): () => void {
      const nodes = { ...counters.nodes };
      const edges = { ...counters.edges };
      const identity = { ...counters.identity };
      const { clears, total } = counters;
      const cascadedPartCount = counters.cascadedParts.length;
      return () => {
        restoreCounts(counters.nodes, nodes);
        restoreCounts(counters.edges, edges);
        Object.assign(counters.identity, identity);
        counters.clears = clears;
        counters.total = total;
        counters.cascadedParts.length = cascadedPartCount;
      };
    },

    snapshot(recorded): ResolvedTransactionReceipt {
      // Spread, not `Object.assign` onto a fresh null-prototype bucket. Both
      // keep a prototype-colliding kind name readable, but the receipt is
      // RETURNED to the caller, and a spread is the boundary copy that also
      // restores `Object.prototype` (see `createDataKeyedBag`'s "Spread it at
      // the boundary"): it copies own properties with CreateDataProperty rather
      // than Set, so a `__proto__` kind survives as an own key while
      // `receipt.writes.nodes instanceof Object` still answers `true` — as
      // `identity` on the next line always did.
      return Object.freeze({
        writes: Object.freeze({
          nodes: Object.freeze({ ...counters.nodes }),
          edges: Object.freeze({ ...counters.edges }),
          identity: Object.freeze({ ...counters.identity }),
          clears: counters.clears,
          total: counters.total,
        }),
        cascadedParts: Object.freeze([...counters.cascadedParts]),
        ...(recorded === undefined ? {} : { recorded }),
      });
    },
  };
}

export function wrapTransactionIdentity<G extends GraphDef>(
  identity: IdentityFacade<G>,
  recorder: Pick<TransactionReceiptRecorder, "assertWritable">,
): IdentityFacade<G> {
  // The write gate only: each write counts itself into the surface's receipt
  // chain inside its own call (`createIdentityFacade`'s `recordWrite`).
  return {
    classes: (options) => identity.classes(options),
    representativeOf: (ref) => identity.representativeOf(ref),
    membersOf: (ref) => identity.membersOf(ref),
    nodesOf: (ref) => identity.nodesOf(ref),
    areSame: (a, b) => identity.areSame(a, b),
    areDifferent: (a, b) => identity.areDifferent(a, b),
    assertionsOf: (ref) => identity.assertionsOf(ref),
    explainSame: (a, b) => identity.explainSame(a, b),
    transitionsOf: (ref, options) => identity.transitionsOf(ref, options),
    replay: (ref, options) => identity.replay(ref, options),
    async assertSame(a, b, window) {
      recorder.assertWritable("tx.identity.assertSame()");
      return identity.assertSame(a, b, window);
    },
    async assertDifferent(a, b, window) {
      recorder.assertWritable("tx.identity.assertDifferent()");
      return identity.assertDifferent(a, b, window);
    },
    async bulkAssertSame(pairs) {
      recorder.assertWritable("tx.identity.bulkAssertSame()");
      return identity.bulkAssertSame(pairs);
    },
    async bulkAssertDifferent(pairs) {
      recorder.assertWritable("tx.identity.bulkAssertDifferent()");
      return identity.bulkAssertDifferent(pairs);
    },
    async retractAssertion(id) {
      recorder.assertWritable("tx.identity.retractAssertion()");
      return identity.retractAssertion(id);
    },
    async retractSameAssertion(a, b) {
      recorder.assertWritable("tx.identity.retractSameAssertion()");
      return identity.retractSameAssertion(a, b);
    },
    async retractDifferentAssertion(a, b) {
      recorder.assertWritable("tx.identity.retractDifferentAssertion()");
      return identity.retractDifferentAssertion(a, b);
    },
    async bulkRetractAssertions(ids) {
      recorder.assertWritable("tx.identity.bulkRetractAssertions()");
      return identity.bulkRetractAssertions(ids);
    },
  };
}

/**
 * What a transaction surface's identity facade records its writes through
 * (`createIdentityFacade`'s `recordWrite`): every recorder of the surface's
 * receipt chain, or nothing outside a receipt-tracked transaction.
 */
export function identityWriteRecorder(
  recorders: readonly TransactionReceiptRecorder[],
): ((counter: IdentityWriteCounterName, count: number) => void) | undefined {
  if (recorders.length === 0) return undefined;
  return (counter, count) => {
    for (const recorder of recorders) recorder.recordIdentity(counter, count);
  };
}

function isWrappedMethod(value: unknown): value is WrappedMethod {
  return typeof value === "function";
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && Boolean(value);
}

/**
 * Which methods on a node/edge collection are writes the recorder's gate
 * stands in front of, bundled with the context key refusals name, one value
 * per entity kind (below). How each write counts its intent is
 * {@link pinNodeWriteIntent} / {@link pinEdgeWriteIntent}'s table.
 */
type WriteIntentSurface<M extends string> = Readonly<{
  /** The transaction context's key for these collections, as refusals name it. */
  entity: "nodes" | "edges";
  methodNames: ReadonlySet<M | string>;
}>;

const NODE_WRITE_SURFACE: WriteIntentSurface<NodeWriteMethodName> = {
  entity: "nodes",
  methodNames: new Set(NODE_WRITE_NAMES),
};

const EDGE_WRITE_SURFACE: WriteIntentSurface<EdgeWriteMethodName> = {
  entity: "edges",
  methodNames: new Set(EDGE_WRITE_NAMES),
};

/**
 * Proxies `target`, memoizing the wrapped value for each string-keyed
 * property after first access. `shouldWrap` gates which properties run
 * through `wrap`; everything else (including symbol keys) passes through
 * via `Reflect.get` untouched. Shared by `wrapWriteCollection` (wraps write
 * methods on one collection) and `wrapCollections` (wraps every collection
 * in a kind-keyed map) — both are "lazily transform and cache one property
 * of an object" with a different `shouldWrap`/`wrap` pair.
 */
function memoizedProxyGet<T extends object>(
  target: T,
  shouldWrap: (property: string) => boolean,
  wrap: (value: unknown, property: string) => unknown,
): T {
  const cache = new Map<string, unknown>();

  return new Proxy(target, {
    get(proxyTarget, property, receiver) {
      if (typeof property !== "string" || !shouldWrap(property)) {
        return Reflect.get(proxyTarget, property, receiver);
      }

      const cached = cache.get(property);
      if (cached !== undefined) return cached;

      const value = Reflect.get(proxyTarget, property, receiver);
      const wrapped = wrap(value, property);
      cache.set(property, wrapped);
      return wrapped;
    },
  });
}

/**
 * Wraps one node/edge collection so every write method on it (per
 * `surface.methodNames`) passes the recorder's write gate first. The write
 * counts its own intent, inside its call ({@link pinNodeWriteIntent},
 * {@link pinEdgeWriteIntent}).
 */
function wrapWriteCollection<T extends object, M extends string>(
  collection: T,
  kind: string,
  surface: WriteIntentSurface<M>,
  assertWritable: (operation: string) => void,
): T {
  return memoizedProxyGet(
    collection,
    (property) => surface.methodNames.has(property),
    (value, property) => {
      if (!isWrappedMethod(value)) return value;

      const wrapped: WrappedMethod = async (...args) => {
        // Reject before the live write: a context retained past its callback
        // must not persist a row the already-snapshotted receipt cannot count.
        assertWritable(`tx.${surface.entity}.${kind}.${property}()`);
        return Reflect.apply(value, collection, args);
      };
      return wrapped;
    },
  );
}

/** What records a pinned write intent once its write has succeeded. */
export type RecordWriteIntent = () => void;

function recordNothing(): void {
  // A write outside a receipt-tracked transaction counts into no receipt.
}

/**
 * Pins the intent of one node write, `method` called with `args`, at call
 * time, and returns what records it into every recorder of `recorders` (a
 * surface's receipt chain) once the write has succeeded, while a rejected
 * write counts 0. A bulk write's count is the length of the captured list
 * (`captureBulkInput`) its rows are written from, so a caller that
 * changes its own array during the call changes neither.
 *
 * The collection records inside the write's own call, before the call is
 * released: a savepoint unit another call opens on the session can then
 * never checkpoint the receipt between a write and its count, and its
 * rollback can never erase the count of a row that survives it.
 */
export function pinNodeWriteIntent(
  recorders: readonly TransactionReceiptRecorder[],
  kind: string,
  method: NodeWriteMethodName,
  args: WriteIntentArguments,
): RecordWriteIntent {
  if (recorders.length === 0) return recordNothing;
  const count = NODE_WRITE_INTENT_COUNTERS[method](args);
  return () => {
    for (const recorder of recorders) recorder.recordNode(kind, count);
  };
}

/** {@link pinNodeWriteIntent} for an edge write. */
export function pinEdgeWriteIntent(
  recorders: readonly TransactionReceiptRecorder[],
  kind: string,
  method: EdgeWriteMethodName,
  args: WriteIntentArguments,
): RecordWriteIntent {
  if (recorders.length === 0) return recordNothing;
  const count = EDGE_WRITE_INTENT_COUNTERS[method](args);
  return () => {
    for (const recorder of recorders) recorder.recordEdge(kind, count);
  };
}

/**
 * Wraps a kind-keyed collection map (`GraphNodeCollections<G>` /
 * `GraphEdgeCollections<G>`), lazily wrapping each collection with
 * `wrapOne` on first access.
 */
function wrapCollections<T extends object>(
  collections: T,
  wrapOne: (collection: object, kind: string) => unknown,
): T {
  return memoizedProxyGet(
    collections,
    () => true,
    (collection, kind) =>
      isObject(collection) ? wrapOne(collection, kind) : collection,
  );
}

/** Puts `recorder`'s write gate in front of every node collection write. */
export function wrapTransactionNodes<G extends GraphDef>(
  nodes: GraphNodeCollections<G>,
  recorder: Pick<TransactionReceiptRecorder, "assertWritable">,
): GraphNodeCollections<G> {
  return wrapCollections(nodes, (collection, kind) =>
    wrapWriteCollection(
      collection,
      kind,
      NODE_WRITE_SURFACE,
      recorder.assertWritable,
    ),
  );
}

/** {@link wrapTransactionNodes} for edge collections. */
export function wrapTransactionEdges<G extends GraphDef>(
  edges: GraphEdgeCollections<G>,
  recorder: Pick<TransactionReceiptRecorder, "assertWritable">,
): GraphEdgeCollections<G> {
  return wrapCollections(edges, (collection, kind) =>
    wrapWriteCollection(
      collection,
      kind,
      EDGE_WRITE_SURFACE,
      recorder.assertWritable,
    ),
  );
}

export function wrapTransactionCollections<G extends GraphDef>(
  nodes: GraphNodeCollections<G>,
  edges: GraphEdgeCollections<G>,
  recorder: Pick<TransactionReceiptRecorder, "assertWritable">,
): Readonly<{
  nodes: GraphNodeCollections<G>;
  edges: GraphEdgeCollections<G>;
}> {
  return {
    nodes: wrapTransactionNodes(nodes, recorder),
    edges: wrapTransactionEdges(edges, recorder),
  };
}
