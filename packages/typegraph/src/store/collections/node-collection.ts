/**
 * NodeCollection implementation.
 *
 * Provides an ergonomic API for CRUD operations on a specific node type.
 */
import { bindExtraIfReachable } from "../../backend/capabilities/bind";
import { BATCH_POINT_READ } from "../../backend/capabilities/bundle-registry";
import { type BundleVerdictOf } from "../../backend/capabilities/resolve";
import { backendDerivationRoot } from "../../backend/derive-backend";
import {
  type NodeRow as BackendNodeRow,
  rowPropsToObject,
} from "../../backend/types";
import { type GraphDef } from "../../core/define-graph";
import {
  type AnyNodeType,
  type NodeId,
  type TemporalMode,
} from "../../core/types";
import {
  ConfigurationError,
  ENTITY_ALREADY_EXISTS_CODE,
  NodeNotFoundError,
  ValidationError,
} from "../../errors";
import type { DynamicNodeAccessor, NodeAccessor } from "../../query/builder";
import { type QueryBuilder } from "../../query/builder";
import { type Predicate } from "../../query/predicates";
import { sql, type SqlFragment } from "../../query/sql-fragment";
import {
  asCompiledSelectSql,
  type CompiledSelectSql,
} from "../../query/sql-intent";
import type { CompositionViaRef } from "../../registry/composition-relation";
import { nowIso } from "../../utils/date";
import { requireDefined } from "../../utils/presence";
import { settleAll } from "../../utils/settle-all";
import { getNodeRowsByIds } from "../node-fetch";
import {
  enterCall,
  enterOperation,
  enterReadCall,
  type EntryScope,
  exitCall,
  exitReadCall,
  failReadCall,
  failWriteCall,
  type Operation,
  type OperationEntry,
  operationEntryBackend,
  type StatementBackend,
} from "../operation-scope";
import {
  readNodeDeleteOptions,
  refuseNodeDeleteArguments,
} from "../operations/node-delete-expectation";
import { lockNodeRowsById } from "../operations/node-row-locks";
import {
  runInWriteEntryTransaction,
  runOwnedMutationSetTransaction,
} from "../operations/write-transaction";
import {
  type ResolvedMutationSetAttempt,
  runResolvedMutationSetConverging,
} from "../resolved-mutation-set";
import { type NodeRow } from "../row-mappers";
import {
  type NodeWriteMethodName,
  pinNodeWriteIntent,
  type TransactionReceiptRecorder,
  type WriteIntentArguments,
} from "../transaction-receipt";
import {
  type CreateNodeInput,
  type GetOrCreateAction,
  type Node,
  type NodeBulkFindByIndexOptions,
  type NodeBulkGetOrCreateByConstraintItem,
  type NodeBulkGetOrCreateByConstraintOptions,
  type NodeCollection,
  type NodeCreateOptions,
  type NodeDeleteOptions,
  type NodeDeletePlan,
  type NodeGetOrCreateByConstraintOptions,
  type NodeGetOrCreateByConstraintResult,
  type NodeReparentOptions,
  type NodeReparentResult,
  type PartialPropsInput,
  type PropsInput,
  type QueryOptions,
  type UpdateNodeInput,
  type ValidityEndMutation,
} from "../types";
import {
  assertClearValidToSupported,
  assertValidityEndMutation,
} from "../validity-end";
import { captureBulkInput } from "./bulk-input";
import {
  findRepeatedUpsertIds,
  shouldCoalesceUpsert,
  type UpsertDirtyCheck,
  type UpsertDirtyCheckFunction,
  type UpsertWindow,
  upsertWindowChanges,
  windowAfterUpsertCreate,
  windowAfterUpsertUpdate,
} from "./coalesce";
import {
  resolveTemporalReadParams,
  type TemporalReadParams,
} from "./temporal-read-params";

function isNodeReplacementPartitionMovement(error: unknown): boolean {
  return (
    error instanceof NodeNotFoundError ||
    (error instanceof ValidationError &&
      error.details.issues.some(
        (issue) => issue.code === ENTITY_ALREADY_EXISTS_CODE,
      ))
  );
}

type OnImmutableLowerBound = "preserve" | "refuse";

type NodeUpsertOptions = Readonly<{
  validFrom?: string | null;
  onImmutableLowerBound?: OnImmutableLowerBound;
}> &
  ValidityEndMutation;

export type NodeSetUpdateRequest =
  | Readonly<{ operation: "updateWhere" }>
  | Readonly<{
      operation: "compareAndSet";
      expected: Record<string, unknown>;
    }>;

/**
 * Narrows unparameterized Node to Node<N>.
 * Safe: props are validated by Zod at creation/update boundaries.
 */
function narrowNode<N extends AnyNodeType>(node: Node): Node<N> {
  return node as Node<N>;
}

/**
 * Narrows a readonly Node array to Node<N>[].
 */
function narrowNodes<N extends AnyNodeType>(nodes: readonly Node[]): Node<N>[] {
  return nodes as Node<N>[];
}

/** Adapts a schema-shaped typed callback to the runtime dynamic accessor. */
type NodeCollectionPredicateAccessor<N extends AnyNodeType> =
  string extends N["kind"] ? DynamicNodeAccessor : NodeAccessor<N>;

/** Supports both dynamic `.field(name)` and a typed property named `field`. */
function createFieldMember(
  accessor: DynamicNodeAccessor,
): DynamicNodeAccessor["field"] {
  const selectField = (name: string) => accessor.field(name);
  return new Proxy(selectField, {
    get(target, property, receiver) {
      if (Reflect.has(target, property)) {
        const ownProperty: unknown = Reflect.get(target, property, receiver);
        return ownProperty;
      }
      return (
        accessor.field("field") as unknown as Readonly<
          Record<PropertyKey, unknown>
        >
      )[property];
    },
  });
}

function evaluateNodePredicate<N extends AnyNodeType>(
  accessor: DynamicNodeAccessor,
  predicate: (accessor: NodeCollectionPredicateAccessor<N>) => Predicate,
): Predicate {
  const collectionAccessor = new Proxy(
    {} as NodeCollectionPredicateAccessor<N>,
    {
      get(_target, property) {
        if (typeof property === "symbol") return;
        // No interop exemption for `then` / `toJSON`. This accessor's contract
        // is that EVERY name is a field — the typed signature offers the
        // schema's fields, including ones legally named after a protocol hook,
        // and refusing those names made a declared field unaddressable. The
        // exemption is also unnecessary here: a field builder is an object,
        // never a function, so `await` sees a non-callable `then` and
        // `JSON.stringify` a non-callable `toJSON`, and neither is invoked.
        if (
          property === "id" ||
          property === "kind" ||
          property === "$fulltext" ||
          property === "$meta"
        ) {
          return accessor[property];
        }
        if (property === "field") return createFieldMember(accessor);
        return accessor.field(property);
      },
    },
  );
  return predicate(collectionAccessor);
}

/**
 * Update input for the internal upsert path, which owns the WHOLE validity
 * window: a resurrecting upsert rewrites both endpoints, so it must be able to
 * carry `validFrom` as well as `validTo`. Dropping `validFrom` here would leave
 * a stated lower bound unreachable by the only node write that stores one: a
 * resurrection rewrites `valid_from` whether or not the caller named it, so the
 * caller's bound would be replaced by the instant that write stamps rather than
 * honored. It would no longer INVERT the window — a resurrection stating only a
 * historical `validTo` stores no lower bound at all — which is why the sibling
 * note on `UpsertUpdateEdgeInput` still reads in terms of inversion and this one
 * does not: an edge resurrection RETAINS its stored bound.
 *
 * The public `update()` API cannot reach this member: its options type exposes
 * `validTo` only, and it builds its input through {@link buildUpdateInput}. Only
 * `upsertById` / `bulkUpsertById`, which accept `validFrom` by contract, route
 * through {@link buildUpsertUpdateInput}.
 */
export type UpsertUpdateNodeInput = UpdateNodeInput &
  Readonly<{
    validFrom?: string | null;
    onImmutableLowerBound?: OnImmutableLowerBound;
  }>;

export type NodeUpsertUpdateBatchEntry = Readonly<{
  input: UpsertUpdateNodeInput;
  clearDeleted: boolean;
  existing?: BackendNodeRow;
  /** Complete props already validated by the replacement API owner. */
  replacementProps?: Record<string, unknown>;
}>;

/**
 * What a batch create states beyond its own rows.
 */
export type NodeCreateBatchOptions = Readonly<{
  /** Every input's `props` is already the output of its kind's schema. */
  propsPreValidated?: true;
  /**
   * The updates the caller writes right after this batch, inside the same
   * transaction. Every one of them is decided before this batch's first
   * write, against the state the creates leave — merged props, the window
   * verdict, uniqueness counting this batch's keys, the composition and
   * identity verdicts of a restore — so a refusal any of them reaches
   * precedes every write of the combined set, instead of surfacing after
   * this batch's rows are stored.
   */
  pairedUpdates?: readonly NodeUpsertUpdateBatchEntry[];
  /**
   * Every paired update's `existing` row was read through the held read
   * (`lockNodeRowsById` with `"update"`) inside this batch's transaction,
   * after its fences. Without it the batch holds those rows itself before
   * its first claim and plans the paired updates from the rows it holds.
   */
  pairedUpdatesHeld?: true;
}>;

/**
 * Config for creating a NodeCollection.
 */
export type NodeCollectionConfig = Readonly<{
  graphId: string;
  kind: string;
  /** What the collection's reads go through. */
  backend: StatementBackend;
  /**
   * Where its calls enter: the root backend, or the session of the
   * transaction `backend` belongs to. Each write member enters its own
   * operation from it, and each read member is admitted on it as a read
   * call (`enterReadCall`) before its statements go through `backend`.
   */
  writes: EntryScope;
  /**
   * The operation of the call that composes this collection's calls, when
   * the collection is a child surface of that call (merge apply's): each
   * write and read enters as its child. Absent for a transaction's own
   * collections, whose calls are root calls.
   */
  parent?: Operation;
  /**
   * The receipt chain the collection's writes count into: every recorder of
   * the transaction surface it was built for. Each write records its intent
   * into every one of them once it has written, inside its own call, before
   * the call is released. Empty outside a receipt-tracked transaction.
   */
  receiptRecorders?: readonly TransactionReceiptRecorder[];
  /** Threaded `batchPointRead` verdict — never re-resolved here. */
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  defaultTemporalMode: TemporalMode;
  rowToNode: (row: NodeRow) => Node;
  /** See NodeOperations.maybeRefreshStatisticsAfterBulk. */
  maybeRefreshStatisticsAfterBulk?:
    ((rowCount: number) => Promise<void>) | undefined;
  executeCreate: (
    input: CreateNodeInput,
    entry: OperationEntry,
  ) => Promise<Node>;
  executeCreateNoReturnBatch: (
    inputs: readonly CreateNodeInput[],
    entry: OperationEntry,
  ) => Promise<void>;
  executeCreateBatch: (
    inputs: readonly CreateNodeInput[],
    entry: OperationEntry,
    options?: NodeCreateBatchOptions,
  ) => Promise<readonly Node[]>;
  executeUpdate: (
    input: UpsertUpdateNodeInput,
    entry: OperationEntry,
    options?: Readonly<{ clearDeleted?: boolean }>,
  ) => Promise<Node>;
  executeNodeSetUpdate: (
    kind: string,
    patch: Record<string, unknown>,
    candidateIds: CompiledSelectSql,
    candidateIdColumn: string,
    entry: OperationEntry,
    request: NodeSetUpdateRequest,
  ) => Promise<Readonly<{ affectedCount: number }>>;
  executeUpsertUpdateBatch: (
    entries: readonly NodeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ) => Promise<readonly Node[]>;
  executeResolvedMutationSet: (
    creates: readonly CreateNodeInput[],
    updates: readonly NodeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ) => Promise<
    ResolvedMutationSetAttempt<
      Readonly<{ created: readonly Node[]; updated: readonly Node[] }>
    >
  >;
  /** See `NodeOperations.assertUpdateSupported`. */
  assertUpdateSupported: (kind: string, backend: StatementBackend) => void;
  /** See `NodeOperations.runReplacementPartition`. */
  runReplacementPartition: <T>(
    kind: string,
    entry: OperationEntry,
    rowWork: (frame: OperationEntry) => Promise<T>,
  ) => Promise<T>;
  prepareReplacement: (
    kind: string,
    props: Record<string, unknown>,
  ) => Record<string, unknown>;
  executeReplacementBatch: (
    kind: string,
    items: readonly Readonly<{
      id: string;
      props: Record<string, unknown>;
    }>[],
    entry: OperationEntry,
  ) => Promise<ResolvedMutationSetAttempt<readonly Node[]>>;
  /** See NodeOperations.upsertDirtyCheck. */
  upsertDirtyCheck?: UpsertDirtyCheckFunction;
  executeReparent: (
    kind: string,
    id: string,
    options: NodeReparentOptions,
    entry: OperationEntry,
  ) => Promise<NodeReparentResult>;
  executeReparentBatch: (
    kind: string,
    items: readonly Readonly<{ id: string; options: NodeReparentOptions }>[],
    entry: OperationEntry,
  ) => Promise<readonly NodeReparentResult[]>;
  executeDelete: (
    kind: string,
    id: string,
    entry: OperationEntry,
    expect: NodeDeletePlan | undefined,
  ) => Promise<void>;
  executeDeleteBatch: (
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ) => Promise<void>;
  executeHardDelete: (
    kind: string,
    id: string,
    entry: OperationEntry,
  ) => Promise<void>;
  executeHardDeleteBatch: (
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ) => Promise<void>;
  executeDeletePlan: (
    kind: string,
    id: string,
    entry: OperationEntry,
  ) => Promise<NodeDeletePlan | undefined>;
  temporalRowMatcher: (options?: QueryOptions) => (row: NodeRow) => boolean;
  createQuery?: () => QueryBuilder<GraphDef>;
  executeGetOrCreateByConstraint: (
    kind: string,
    constraintName: string,
    props: Record<string, unknown>,
    entry: OperationEntry,
    options?: NodeGetOrCreateByConstraintOptions,
  ) => Promise<Readonly<{ node: Node; action: GetOrCreateAction }>>;
  executeBulkGetOrCreateByConstraint: (
    kind: string,
    constraintName: string,
    items: readonly NodeBulkGetOrCreateByConstraintItem<
      Record<string, unknown>
    >[],
    entry: OperationEntry,
    options?: NodeBulkGetOrCreateByConstraintOptions,
  ) => Promise<Readonly<{ node: Node; action: GetOrCreateAction }>[]>;
  executeFindByConstraint: (
    kind: string,
    constraintName: string,
    props: Record<string, unknown>,
    backend: StatementBackend,
  ) => Promise<Node | undefined>;
  executeBulkFindByConstraint: (
    kind: string,
    constraintName: string,
    items: readonly Readonly<{ props: Record<string, unknown> }>[],
    backend: StatementBackend,
  ) => Promise<(Node | undefined)[]>;
  executeBulkFindByIndex: (
    kind: string,
    indexName: string,
    items: readonly Readonly<{ props: Record<string, unknown> }>[],
    backend: StatementBackend,
    options?: NodeBulkFindByIndexOptions,
  ) => Promise<Node[][]>;
}>;

function buildCreateInput(
  kind: string,
  props: Record<string, unknown>,
  options?: NodeCreateOptions,
): CreateNodeInput {
  return {
    kind,
    props,
    ...(options?.id !== undefined && { id: options.id }),
    ...(options?.validFrom !== undefined && { validFrom: options.validFrom }),
    ...(options?.validTo !== undefined && { validTo: options.validTo }),
    ...(options?.partOf !== undefined && { partOf: options.partOf }),
  };
}

function buildUpdateInput(
  kind: string,
  id: string,
  props: Record<string, unknown>,
  options?: ValidityEndMutation,
): UpdateNodeInput {
  const input: {
    kind: string;
    id: string;
    props: Partial<Record<string, unknown>>;
    validTo?: string;
    clearValidTo?: true;
  } = { kind, id, props };
  if (options?.validTo !== undefined) input.validTo = options.validTo;
  if (options?.clearValidTo === true) input.clearValidTo = true;
  return input as UpdateNodeInput;
}

/** Builds an {@link UpsertUpdateNodeInput} — see that type for why upsert alone carries `validFrom`. */
function buildUpsertUpdateInput(
  kind: string,
  id: string,
  props: Record<string, unknown>,
  options?: Readonly<{
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: OnImmutableLowerBound;
  }>,
): UpsertUpdateNodeInput {
  const input: {
    kind: string;
    id: string;
    props: Partial<Record<string, unknown>>;
    validFrom?: string | null;
    validTo?: string;
    clearValidTo?: true;
    onImmutableLowerBound?: OnImmutableLowerBound;
  } = { kind, id, props };
  if (options?.validFrom !== undefined) input.validFrom = options.validFrom;
  if (options?.validTo !== undefined) input.validTo = options.validTo;
  if (options?.clearValidTo === true) input.clearValidTo = true;
  if (options?.onImmutableLowerBound !== undefined) {
    input.onImmutableLowerBound = options.onImmutableLowerBound;
  }
  return input as UpsertUpdateNodeInput;
}

function mapBulkNodeInputs(
  kind: string,
  items: readonly (Readonly<{ props: Record<string, unknown> }> &
    NodeCreateOptions)[],
): CreateNodeInput[] {
  return items.map((item) => buildCreateInput(kind, item.props, item));
}

/**
 * Creates a NodeCollection for a specific node type.
 */
export function createNodeCollection<
  G extends GraphDef,
  K extends keyof G["nodes"] & string,
>(config: NodeCollectionConfig): NodeCollection<G["nodes"][K]["type"]> {
  type N = G["nodes"][K]["type"];

  const {
    graphId,
    kind,
    backend: heldBackend,
    writes,
    parent,
    receiptRecorders = [],
    batchPointRead,
    defaultTemporalMode,
    rowToNode,
    executeCreate: executeNodeCreate,
    executeCreateNoReturnBatch: executeNodeCreateNoReturnBatch,
    executeCreateBatch: executeNodeCreateBatch,
    executeUpdate: executeNodeUpdate,
    executeNodeSetUpdate,
    executeUpsertUpdateBatch: executeNodeUpsertUpdateBatch,
    executeResolvedMutationSet: executeNodeResolvedMutationSet,
    assertUpdateSupported,
    runReplacementPartition,
    prepareReplacement,
    executeReplacementBatch: executeNodeReplacementBatch,
    executeReparent: executeNodeReparent,
    executeReparentBatch: executeNodeReparentBatch,
    executeDelete: executeNodeDelete,
    executeDeleteBatch: executeNodeDeleteBatch,
    executeHardDelete: executeNodeHardDelete,
    executeHardDeleteBatch: executeNodeHardDeleteBatch,
    executeDeletePlan: executeNodeDeletePlan,
    temporalRowMatcher,
    createQuery,
    executeGetOrCreateByConstraint,
    executeBulkGetOrCreateByConstraint,
    executeFindByConstraint,
    executeBulkFindByConstraint,
    executeBulkFindByIndex,
  } = config;

  /**
   * One write member's call, `method` called with `args`: entered (and
   * counted as running on its session) before its first statement, with its
   * receipt intent pinned at call time, and recorded into the surface's
   * receipt chain once `run` has written, before the call is released. A
   * savepoint unit another call opens can therefore never checkpoint the
   * receipt between this write and its count.
   */
  async function runWrite<T>(
    method: NodeWriteMethodName,
    args: WriteIntentArguments,
    run: (call: OperationEntry) => Promise<T>,
  ): Promise<T> {
    const record = pinNodeWriteIntent(receiptRecorders, kind, method, args);
    const call = enterCall(enterOperation(writes, parent));
    try {
      const result = await run(call);
      record();
      return result;
    } catch (error) {
      failWriteCall(call, error);
      throw error;
    } finally {
      exitCall(call);
    }
  }

  return {
    async create(
      props: PropsInput<N["schema"]>,
      options?: NodeCreateOptions,
    ): Promise<Node<N>> {
      return this.createFromRecord(props, options);
    },

    async createFromRecord(
      data: Record<string, unknown>,
      options?: NodeCreateOptions,
    ): Promise<Node<N>> {
      return runWrite("createFromRecord", [], async (call) => {
        const result = await executeNodeCreate(
          buildCreateInput(kind, data, options),
          call,
        );
        return narrowNode<N>(result);
      });
    },

    async getById(
      id: NodeId<N>,
      options?: QueryOptions,
    ): Promise<Node<N> | undefined> {
      // A read is a call: admitted before its statement, in flight until it
      // settles.
      const readBackend = enterReadCall(writes, parent);
      try {
        const row = await readBackend.getNode(graphId, kind, id);
        if (!row) return undefined;
        if (!temporalRowMatcher(options)(row)) return undefined;
        return narrowNode<N>(rowToNode(row));
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async getByIds(
      ids: readonly NodeId<N>[],
      options?: QueryOptions,
    ): Promise<readonly (Node<N> | undefined)[]> {
      if (ids.length === 0) return [];

      const readBackend = enterReadCall(writes, parent);
      try {
        const rowsById = await getNodeRowsByIds(
          readBackend,
          batchPointRead,
          graphId,
          kind,
          ids,
        );
        // Resolve the coordinate once so the whole batch observes one instant.
        const matches = temporalRowMatcher(options);
        return ids.map((id) => {
          const row = rowsById.get(id);
          if (!row) return;
          if (!matches(row)) return;
          return narrowNode<N>(rowToNode(row));
        });
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async update(
      id: NodeId<N>,
      props: PartialPropsInput<N["schema"]>,
      options?: ValidityEndMutation,
    ): Promise<Node<N>> {
      return runWrite("update", [], async (call) => {
        const result = await executeNodeUpdate(
          buildUpdateInput(kind, id, props, options),
          call,
        );
        return narrowNode<N>(result);
      });
    },

    async compareAndSet(id, params): Promise<boolean> {
      if (createQuery === undefined) {
        throw new ConfigurationError(
          `store.nodes.${kind}.compareAndSet() requires a query-capable store`,
          { kind, operation: "compareAndSet" },
        );
      }
      const rootAlias = "compare_and_set_candidate";
      const candidateIdColumn = `${rootAlias}_id`;
      // Root pins to exact kind (here and in updateWhere) are redundant with
      // `executeNodeSetUpdate`'s `WHERE nodes.kind = <kind>` filter, which
      // re-filters whatever these candidate subqueries widen to.
      const candidateIds = createQuery()
        .fromDynamic(kind, rootAlias, { expansion: "exact" })
        .whereNode(rootAlias, (accessor) => accessor.id.eq(id))
        .select((ctx: Record<string, { id: unknown }>) => ctx[rootAlias]?.id)
        .compile();
      return runWrite("compareAndSet", [], async (call) => {
        const result = await executeNodeSetUpdate(
          kind,
          params.patch,
          candidateIds,
          candidateIdColumn,
          call,
          { operation: "compareAndSet", expected: params.expected },
        );
        return result.affectedCount === 1;
      });
    },

    async updateWhere(params): Promise<Readonly<{ affectedCount: number }>> {
      if (createQuery === undefined) {
        throw new ConfigurationError(
          `store.nodes.${kind}.updateWhere() requires a query-capable store`,
          { kind, operation: "updateWhere" },
        );
      }
      const exists = params.exists ?? [];
      if (
        params.where === undefined &&
        exists.length === 0 &&
        params.candidates === undefined &&
        !params.all
      ) {
        throw new ConfigurationError(
          `store.nodes.${kind}.updateWhere() requires candidates, where, exists, or explicit all: true`,
          { kind, operation: "updateWhere" },
        );
      }

      const rootAlias = "update_candidate";
      const readInstant = nowIso();
      const candidateIdColumn = `${rootAlias}_id`;
      const compiledBranches: CompiledSelectSql[] = [];

      const candidateQuery = params.candidates;
      if (candidateQuery !== undefined) {
        const selection = candidateQuery.toNodeCandidateSelection();
        const expectedTarget = backendDerivationRoot(heldBackend);
        if (selection.graphId !== graphId) {
          throw new ConfigurationError(
            "updateWhere() candidates must belong to the same graph as the collection.",
            {
              kind,
              operation: "updateWhere",
              expectedGraphId: graphId,
              receivedGraphId: selection.graphId,
            },
          );
        }
        if (
          selection.executionTarget === undefined ||
          selection.executionTarget !== expectedTarget
        ) {
          throw new ConfigurationError(
            "updateWhere() candidates must be created by this Store or transaction.",
            { kind, operation: "updateWhere" },
          );
        }
        if (selection.kind !== kind) {
          throw new ConfigurationError(
            "updateWhere() candidates must select the collection's node kind.",
            {
              kind,
              operation: "updateWhere",
              candidateKind: selection.kind,
            },
          );
        }
        if (
          selection.temporalMode !== "current" ||
          selection.recordedAsOf !== undefined
        ) {
          throw new ConfigurationError(
            "updateWhere() candidates must use the current temporal coordinate.",
            { kind, operation: "updateWhere" },
          );
        }
        const compiledCandidateQuery =
          candidateQuery.compileNodeCandidateIds(readInstant);
        compiledBranches.push(
          asCompiledSelectSql(
            sql`SELECT ${sql.identifier(selection.idColumn)} AS ${sql.identifier(candidateIdColumn)} FROM (${compiledCandidateQuery}) AS ${sql.identifier("update_selected_candidates")}`,
          ),
        );
      }

      let base = createQuery()
        .fromDynamic(kind, rootAlias, { expansion: "exact" })
        .temporal("asOf", readInstant);
      const where = params.where;
      if (where !== undefined) {
        base = base.whereNode(rootAlias, (accessor) =>
          evaluateNodePredicate<N>(accessor, where),
        );
      }
      for (const [index, relation] of exists.entries()) {
        const edgeAlias = `update_edge_${index}`;
        const relatedAlias = `update_related_${index}`;
        const relationRoot = createQuery()
          .fromDynamic(kind, rootAlias, { expansion: "exact" })
          .temporal("asOf", readInstant);
        let traversal = relationRoot.traverseDynamic(
          relation.edgeKind,
          edgeAlias,
          {
            direction: relation.direction,
            expand: "none",
          },
        );
        if (relation.whereEdge !== undefined) {
          traversal = traversal.whereEdge(edgeAlias, relation.whereEdge);
        }
        // Pinned exact-kind, load-bearing (unlike the root pins): this alias's kind gates whether the `exists` predicate is
        // satisfied at all, and only `rootAlias`'s id is projected — the
        // outer `WHERE nodes.kind = <kind>` fence never sees `relatedAlias`,
        // so widening it here would let a subclass-only related row
        // satisfy an `exists` check the caller declared against the exact
        // parent kind.
        let related = traversal.toDynamic(relation.relatedKind, relatedAlias, {
          expansion: "exact",
        });
        if (relation.whereRelated !== undefined) {
          related = related.whereNode(relatedAlias, relation.whereRelated);
        }
        compiledBranches.push(
          related
            .select(
              (ctx: Record<string, { id: unknown }>) => ctx[rootAlias]?.id,
            )
            .compile(),
        );
      }
      // A candidate selection is already constrained to this collection's
      // kind and the current temporal coordinate (validated above). When it is
      // the only selection predicate, adding the unfiltered kind scan and
      // intersecting it back in is redundant. The candidate branch remains the
      // first branch so relation predicates still intersect with it below.
      if (candidateQuery === undefined || where !== undefined) {
        compiledBranches.unshift(
          base
            .select(
              (ctx: Record<string, { id: unknown }>) => ctx[rootAlias]?.id,
            )
            .compile(),
        );
      }
      const projectCandidateId = (
        branch: CompiledSelectSql,
        index: number,
      ): SqlFragment => sql`
        SELECT ${sql.identifier(candidateIdColumn)}
        FROM (${branch}) AS ${sql.identifier(`update_branch_${index}`)}
      `;
      let combinedCandidates = projectCandidateId(
        requireDefined(compiledBranches[0]),
        0,
      );
      for (let index = 1; index < compiledBranches.length; index++) {
        combinedCandidates = sql`${combinedCandidates} INTERSECT ${projectCandidateId(
          requireDefined(compiledBranches[index]),
          index,
        )}`;
      }
      const compiledCandidates = asCompiledSelectSql(combinedCandidates);

      return runWrite("updateWhere", [], async (call) => {
        const result = await executeNodeSetUpdate(
          kind,
          params.patch,
          compiledCandidates,
          candidateIdColumn,
          call,
          { operation: "updateWhere" },
        );
        await config.maybeRefreshStatisticsAfterBulk?.(result.affectedCount);
        return result;
      });
    },

    async reparent<
      const Via extends CompositionViaRef | undefined =
        CompositionViaRef | undefined,
    >(
      id: NodeId<N>,
      options: NodeReparentOptions<Via>,
    ): Promise<NodeReparentResult<Via>> {
      return runWrite("reparent", [], async (call) => {
        return (await executeNodeReparent(
          kind,
          id,
          options,
          call,
        )) as NodeReparentResult<Via>;
      });
    },

    async bulkReparent<
      const Via extends CompositionViaRef | undefined =
        CompositionViaRef | undefined,
    >(
      input: readonly Readonly<{
        id: NodeId<N>;
        options: NodeReparentOptions<Via>;
      }>[],
    ): Promise<readonly NodeReparentResult<Via>[]> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      return runWrite("bulkReparent", [items], async (call) => {
        return (await executeNodeReparentBatch(
          kind,
          items,
          call,
        )) as readonly NodeReparentResult<Via>[];
      });
    },

    async delete(id: NodeId<N>, options?: NodeDeleteOptions): Promise<void> {
      const expect = readNodeDeleteOptions(options, { kind, id });
      return runWrite("delete", [], async (call) => {
        await executeNodeDelete(kind, id, call, expect);
      });
    },

    async hardDelete(
      id: NodeId<N>,
      ...extraArguments: readonly unknown[]
    ): Promise<void> {
      refuseNodeDeleteArguments(extraArguments, { kind, id }, "hardDelete");
      return runWrite("hardDelete", [], async (call) => {
        await executeNodeHardDelete(kind, id, call);
      });
    },

    async planDelete(id: NodeId<N>): Promise<NodeDeletePlan | undefined> {
      const call = enterCall(enterOperation(writes, parent));
      try {
        return await executeNodeDeletePlan(kind, id, call);
      } finally {
        exitCall(call);
      }
    },

    async find(
      filter?: Readonly<{
        where?: (accessor: never) => unknown;
        limit?: number;
        offset?: number;
      }>,
      temporal?: QueryOptions,
    ): Promise<Node<N>[]> {
      if (filter?.where !== undefined && createQuery === undefined) {
        throw new ConfigurationError(
          `store.nodes.${kind}.find({ where }) requires a query-capable store`,
          { kind, operation: "find" },
        );
      }
      if (filter?.where !== undefined && createQuery !== undefined) {
        // Resolve the coordinate through the same helper as the non-where
        // branch and count(), so find({ where }) and find(filter) observe
        // identical rows. `current` / `asOf` both resolve to a concrete instant
        // the backend find path compares against; pin the query to that same
        // instant — `current` would otherwise compile against the DB clock and
        // ignore the resolved asOf. includeEnded / includeTombstones carry no
        // instant. Routing through resolveTemporalReadParams also makes a
        // missing asOf in asOf mode throw here, matching the non-where branch.
        const { temporalMode, asOf } = resolveTemporalReadParams(
          temporal,
          defaultTemporalMode,
        );
        // Pinned exact-kind: the no-`where` branch just below goes straight
        // to the backend find path, which is exact-kind by construction —
        // this branch must return the identical row set (see the comment
        // there), not a polymorphic-by-default one.
        let query = createQuery()
          .from(kind, "_n", { expansion: "exact" })
          .temporal(asOf === undefined ? temporalMode : "asOf", asOf)
          .whereNode("_n", filter.where as never)
          .select((ctx: Record<string, unknown>) => ctx["_n"]);
        if (filter.limit !== undefined) query = query.limit(filter.limit);
        if (filter.offset !== undefined) query = query.offset(filter.offset);
        // The query's execution is the read call: admitted there.
        const results = await query.execute();
        return results as Node<N>[];
      }

      const params: {
        graphId: string;
        kind: string;
        limit?: number;
        offset?: number;
      } & TemporalReadParams = {
        graphId,
        kind,
        ...resolveTemporalReadParams(temporal, defaultTemporalMode),
      };
      if (filter?.limit !== undefined) params.limit = filter.limit;
      if (filter?.offset !== undefined) params.offset = filter.offset;

      const readBackend = enterReadCall(writes, parent);
      try {
        const rows = await readBackend.findNodesByKind(params);
        return rows.map((row) => narrowNode<N>(rowToNode(row)));
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async count(temporal?: QueryOptions): Promise<number> {
      const params: {
        graphId: string;
        kind: string;
      } & TemporalReadParams = {
        graphId,
        kind,
        ...resolveTemporalReadParams(temporal, defaultTemporalMode),
      };
      const readBackend = enterReadCall(writes, parent);
      try {
        return await readBackend.countNodesByKind(params);
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async upsertById(
      id: string,
      props: PropsInput<N["schema"]>,
      options?: NodeUpsertOptions,
    ): Promise<Node<N>> {
      return this.upsertByIdFromRecord(id, props, options);
    },

    async upsertByIdFromRecord(
      id: string,
      data: Record<string, unknown>,
      options?: NodeUpsertOptions,
    ): Promise<Node<N>> {
      assertValidityEndMutation(options ?? {}, {
        entityType: "node",
        kind,
        id,
      });
      if (options?.clearValidTo === true) {
        assertClearValidToSupported(heldBackend, "node");
      }
      // Admitted before its first statement, the pre-read included: a call
      // that starts inside another call's savepoint unit is refused before it
      // reads, and a unit cannot open while this read is in flight.
      return runWrite("upsertByIdFromRecord", [], async (call) => {
        const existing = await operationEntryBackend(call).getNode(
          graphId,
          kind,
          id,
        );

        // Coalesce a value-identical replay: skip the write entirely (no
        // updateNode, no recorded capture, no revision advance, no hooks) and
        // resolve with the existing node. See
        // BaseStoreOptions.coalesceUnchangedUpserts.
        const coalesces = (row: NonNullable<typeof existing>): boolean => {
          const runDirtyCheck =
            config.upsertDirtyCheck &&
            (() =>
              requireDefined(config.upsertDirtyCheck)(
                kind,
                id,
                rowPropsToObject(row.props),
                data,
              ));
          return shouldCoalesceUpsert(row, options, runDirtyCheck);
        };

        // INVARIANT: a coalescing upsert's decision to SKIP is both taken and
        // executed inside one transaction. The read that justifies the skip and
        // the skip itself are the same transaction; the skip IS that
        // transaction's empty commit, and nothing after the commit writes, so
        // there is no window between deciding and acting for a competitor to
        // occupy.
        //
        // Coalescing must be an optimization, never a semantic: with the flag
        // off, `executeNodeUpdate` opens a transaction, re-reads, and merges the
        // caller's props over whatever it finds, so a writer that commits between
        // the autocommit read above and the write still has the caller's props
        // applied on top. Deciding "skip" from that earlier read gave a DIFFERENT
        // answer — the caller was told its props were stored while the store held
        // the other writer's — so the flag changed the outcome instead of the
        // cost. Deciding inside the transaction restores the equivalence: a
        // "write" verdict falls through to the ordinary path, whose own
        // in-transaction re-read merges over the current row.
        //
        // Note the shape difference from a plain re-read: the verdict is computed
        // where `target` is live, not after the transaction closed. Committing
        // and THEN deciding would narrow the window rather than close it, which
        // is what the bulk paths avoid by deciding inside `upsertAll`.
        //
        // Only a coalescing store that is ABOUT to skip pays the second read; a
        // store without the flag, or one whose props differ, keeps the single
        // read and the single write it always had. On SQLite the transaction is
        // `BEGIN IMMEDIATE`, which excludes every other writer for its duration;
        // on a backend without transactions there is nothing to open and the
        // decision is as fenced as that backend's writes are — which is to say
        // not at all, matching the atomicity it already cannot offer.
        type UpsertVerdict =
          | Readonly<{ verdict: "skip"; row: NodeRow }>
          | Readonly<{ verdict: "write"; row: NodeRow | undefined }>;

        const decision: UpsertVerdict =
          existing !== undefined && coalesces(existing) ?
            await runInWriteEntryTransaction(
              call,
              async (frame): Promise<UpsertVerdict> => {
                const confirmed = await operationEntryBackend(frame).getNode(
                  graphId,
                  kind,
                  id,
                );
                return confirmed !== undefined && coalesces(confirmed) ?
                    { verdict: "skip", row: confirmed }
                  : { verdict: "write", row: confirmed };
              },
            )
          : { verdict: "write", row: existing };

        if (decision.verdict === "skip") {
          return narrowNode<N>(rowToNode(decision.row));
        }

        if (decision.row !== undefined) {
          const result = await executeNodeUpdate(
            buildUpsertUpdateInput(kind, id, data, options),
            call,
            { clearDeleted: decision.row.deleted_at !== undefined },
          );
          return narrowNode<N>(result);
        }

        const result = await executeNodeCreate(
          buildCreateInput(kind, data, { ...options, id }),
          call,
        );
        return narrowNode<N>(result);
      });
    },

    async bulkCreate(
      input: readonly (Readonly<{ props: PropsInput<N["schema"]> }> &
        NodeCreateOptions)[],
    ): Promise<Node<N>[]> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      const batchInputs = mapBulkNodeInputs(kind, items);
      return runWrite("bulkCreate", [items], async (call) => {
        const results = await executeNodeCreateBatch(batchInputs, call);
        await config.maybeRefreshStatisticsAfterBulk?.(results.length);
        return narrowNodes<N>(results);
      });
    },

    async bulkReplaceById(
      input: readonly Readonly<{
        id: string;
        props: PropsInput<N["schema"]>;
      }>[],
    ): Promise<Node<N>[]> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      if (items.length === 0) return [];
      const seenIds = new Set<string>();
      for (const item of items) {
        if (seenIds.has(item.id)) {
          throw new ValidationError(
            `bulkReplaceById requires distinct node ids; received "${item.id}" more than once.`,
            {
              entityType: "node",
              kind,
              operation: "update",
              id: item.id,
              issues: [],
            },
          );
        }
        seenIds.add(item.id);
      }
      const prepared = items.map((item) => ({
        id: item.id,
        props: prepareReplacement(kind, item.props),
      }));
      return runWrite("bulkReplaceById", [items], async (entry) => {
        const attempt = await executeNodeReplacementBatch(
          kind,
          prepared,
          entry,
        );
        if (attempt.outcome === "applied") {
          await config.maybeRefreshStatisticsAfterBulk?.(attempt.value.length);
          return narrowNodes<N>(attempt.value);
        }
        // The portable path plans its updates from the rows its partition
        // reads: refused before any statement of it where that read cannot be
        // held for a claimed kind (`assertUpdateSupported`).
        assertUpdateSupported(kind, operationEntryBackend(entry));
        const results = await runResolvedMutationSetConverging(
          "node",
          heldBackend,
          () =>
            runOwnedMutationSetTransaction(entry, (unit) =>
              runReplacementPartition(kind, unit, async (frame) => {
                // The partition read decides each item's leg and the row its
                // update is planned from, so it is the update's planning read:
                // locked until this transaction ends (`lockNodeRowsById`), and
                // taken only after this frame's schema and graph write fences,
                // in the one lock order every write takes
                // (`runNodeReplacementPartitionFrame`).
                const target = operationEntryBackend(frame);
                const ids = prepared.map((item) => item.id);
                const rows = await lockNodeRowsById(
                  target,
                  graphId,
                  kind,
                  ids,
                  "update",
                  () =>
                    getNodeRowsByIds(
                      target,
                      batchPointRead,
                      graphId,
                      kind,
                      ids,
                    ),
                  batchPointRead,
                );
                const results = new Map<string, Node<N>>();
                const creates = prepared.filter((item) => !rows.has(item.id));
                const updateEntries = prepared
                  .filter((item) => rows.has(item.id))
                  .map((item) => {
                    const existing = requireDefined(rows.get(item.id));
                    return {
                      input: buildUpsertUpdateInput(kind, item.id, item.props),
                      clearDeleted: existing.deleted_at !== undefined,
                      existing,
                      replacementProps: item.props,
                    };
                  });
                if (creates.length > 0) {
                  const created = await executeNodeCreateBatch(
                    creates.map((item) =>
                      buildCreateInput(kind, item.props, { id: item.id }),
                    ),
                    frame,
                    {
                      propsPreValidated: true,
                      pairedUpdates: updateEntries,
                      pairedUpdatesHeld: true,
                    },
                  );
                  for (const row of created)
                    results.set(row.id, narrowNode<N>(row));
                }
                if (updateEntries.length > 0) {
                  const updated = await executeNodeUpsertUpdateBatch(
                    updateEntries,
                    frame,
                  );
                  for (const row of updated)
                    results.set(row.id, narrowNode<N>(row));
                }
                return prepared.map((item) =>
                  requireDefined(results.get(item.id)),
                );
              }),
            ),
          { isMovement: isNodeReplacementPartitionMovement },
        );
        await config.maybeRefreshStatisticsAfterBulk?.(results.length);
        return results;
      });
    },

    async bulkUpsertById(
      input: readonly Readonly<{
        id: string;
        props: PropsInput<N["schema"]>;
        validFrom?: string | null;
        validTo?: string;
        clearValidTo?: true;
        onImmutableLowerBound?: OnImmutableLowerBound;
      }>[],
    ): Promise<Node<N>[]> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      if (items.length === 0) return [];

      for (const item of items) {
        assertValidityEndMutation(item, {
          entityType: "node",
          kind,
          id: item.id,
        });
        if (item.clearValidTo === true) {
          assertClearValidToSupported(heldBackend, "node");
        }
      }

      const upsertAll = async (
        frame: OperationEntry,
      ): Promise<{ results: Node<N>[]; mutations: number }> => {
        const target = operationEntryBackend(frame);
        const ids = items.map((item) => item.id);
        // Full existing rows: the coalesce dirty-check needs their stored
        // props, not just deleted_at.
        const existingMap = new Map<string, BackendNodeRow>();

        const boundGetNodes = bindExtraIfReachable(
          target,
          batchPointRead.extras.getNodes,
          BATCH_POINT_READ.id,
        );
        if (boundGetNodes === undefined) {
          const rows = await settleAll(
            ids.map((id) => () => target.getNode(graphId, kind, id)),
          );
          for (const row of rows) {
            if (row !== undefined) existingMap.set(row.id, row);
          }
        } else {
          const rows = await boundGetNodes.getNodes(graphId, kind, ids);
          for (const row of rows) {
            existingMap.set(row.id, row);
          }
        }

        // Coalesced items are written straight to results (the existing or
        // last-written node) and skipped from the write batch; see the
        // single-upsert path and BaseStoreOptions.coalesceUnchangedUpserts.
        const results: Node<N>[] = Array.from({ length: items.length });

        // Bucket items into creates and updates
        const toCreate: { index: number; input: CreateNodeInput }[] = [];
        const toUpdate: {
          index: number;
          input: UpsertUpdateNodeInput;
          clearDeleted: boolean;
          existing?: BackendNodeRow;
        }[] = [];

        // Batch-local running state per id: the props AND validity window the
        // row would hold after the writes queued so far, and the item index that
        // queued that write. A later same-id item coalesces against this running
        // value, not the once-prefetched row — otherwise [{x:B},{x:A}] on a row
        // holding A would coalesce the second item against the stale prefetched
        // A and drop the first item's write, breaking last-write-wins. The same
        // staleness applies to the window: a copy re-stating the bound the
        // prefetched row held, after an earlier copy already moved it, must
        // write it back rather than coalesce.
        //
        // A QUEUED CREATE is registered here too. Leaving it out queued a SECOND
        // create for a repeated id whose row does not exist yet, and the create
        // batch rejected it as "already exists". Registered, the later copy
        // takes the update path against the queued create — creates run before
        // updates, so the row is there by then — producing exactly the row that
        // sequential `upsertById` calls produce.
        //
        // `props` is the running value the dirty check compares against. It is
        // undefined when no value could be computed (coalescing off, or the
        // check rejected the input): presence of the ENTRY is what routes a
        // later copy away from a second create, while the props only decide
        // coalescing, and an unknown running value simply never coalesces.
        // `window` is always computed — unlike the props it costs no Zod parse.
        const pending = new Map<
          string,
          {
            props: Record<string, unknown> | undefined;
            window: UpsertWindow;
            sourceIndex: number;
          }
        >();
        // A coalesced item that matched an in-batch write resolves to that
        // write's result (filled once the writes run), not a fabricated row.
        const deferred: { index: number; sourceIndex: number }[] = [];

        // A running value exists only to be dirty-checked, so a store without
        // coalescing never needs to know which ids repeat.
        const repeatedIds =
          config.upsertDirtyCheck === undefined ?
            new Set<string>()
          : findRepeatedUpsertIds(items);

        /**
         * The dirty check for one item, or undefined when coalescing is off or
         * the check rejected the input — a validation error must surface from
         * the hooked write path, which re-validates and rejects the batch
         * (matching flag-off), not from here.
         */
        function runDirtyCheck(
          id: string,
          currentProps: Record<string, unknown>,
          inputProps: Record<string, unknown>,
        ): UpsertDirtyCheck | undefined {
          if (config.upsertDirtyCheck === undefined) return undefined;
          try {
            return config.upsertDirtyCheck(kind, id, currentProps, inputProps);
          } catch {
            return undefined;
          }
        }

        let itemIndex = 0;
        for (const item of items) {
          const pendingEntry = pending.get(item.id);
          const original = existingMap.get(item.id);

          if (pendingEntry === undefined && original === undefined) {
            toCreate.push({
              index: itemIndex,
              input: buildCreateInput(kind, item.props, item),
            });
            // A create merges over nothing, so the dirty check run against an
            // EMPTY base is exactly the validated props the insert will store —
            // the running value a later copy of this id compares against, and
            // needed only when there IS a later copy.
            pending.set(item.id, {
              props:
                repeatedIds.has(item.id) ?
                  runDirtyCheck(item.id, {}, item.props)?.validatedProps
                : undefined,
              window: windowAfterUpsertCreate(item),
              sourceIndex: itemIndex,
            });
            itemIndex++;
            continue;
          }

          // A prior in-batch write left the row live; only the prefetched row
          // (no prior write) can be soft-deleted and trigger a resurrection.
          const deletedAt =
            pendingEntry === undefined ?
              requireDefined(original).deleted_at
            : undefined;

          const currentProps =
            pendingEntry === undefined ?
              rowPropsToObject(requireDefined(original).props)
            : pendingEntry.props;
          const dirty =
            currentProps === undefined ? undefined : (
              runDirtyCheck(item.id, currentProps, item.props)
            );

          // The window the row holds going into this item: the prefetched row's,
          // or the one the batch's last queued write for this id leaves behind.
          const currentWindow: UpsertWindow =
            pendingEntry === undefined ?
              {
                valid_from: requireDefined(original).valid_from,
                valid_to: requireDefined(original).valid_to,
              }
            : pendingEntry.window;

          // An explicit window blocks coalescing ONLY when it would change the
          // window already held — the same rule, through the same comparison,
          // that shouldCoalesceUpsert applies to a single upsert. Blocking on the
          // mere PRESENCE of a bound (what this path used to do) rewrote version,
          // history, and revision state for every re-stated row a caller happened
          // to hand its own current window.
          const coalesce =
            dirty?.unchanged === true &&
            deletedAt === undefined &&
            !upsertWindowChanges(item, currentWindow);

          if (coalesce) {
            if (pendingEntry === undefined) {
              results[itemIndex] = narrowNode<N>(
                rowToNode(requireDefined(original)),
              );
            } else {
              deferred.push({
                index: itemIndex,
                sourceIndex: pendingEntry.sourceIndex,
              });
            }
          } else {
            toUpdate.push({
              index: itemIndex,
              input: buildUpsertUpdateInput(kind, item.id, item.props, item),
              clearDeleted: deletedAt !== undefined,
              ...(pendingEntry === undefined && original !== undefined ?
                { existing: original }
              : {}),
            });
            pending.set(item.id, {
              props: dirty?.validatedProps,
              // A resurrecting update rewrites BOTH bounds (buildUpdateNode's
              // clearDeleted leg stamps `valid_from` and reopens `valid_to`);
              // a live-row update moves only `valid_to`.
              window:
                deletedAt === undefined ?
                  windowAfterUpsertUpdate(currentWindow, item)
                : windowAfterUpsertCreate(item),
              sourceIndex: itemIndex,
            });
          }
          itemIndex++;
        }

        const createInputs = toCreate.map((entry) => entry.input);
        const updateEntries = toUpdate.map((entry) => ({
          input: entry.input,
          clearDeleted: entry.clearDeleted,
          ...(entry.existing === undefined ? {} : { existing: entry.existing }),
        }));
        // The update partition is refused before the create partition writes
        // on a backend that cannot bind a node update to the row it read, or
        // cannot hold that read for a claimed kind, so a caller that catches
        // the refusal commits no half of the batch.
        if (updateEntries.length > 0) {
          assertUpdateSupported(kind, operationEntryBackend(frame));
        }
        const mutationAttempt = await executeNodeResolvedMutationSet(
          createInputs,
          updateEntries,
          frame,
        );
        if (mutationAttempt.outcome === "unsupported") {
          if (toCreate.length > 0) {
            const created = await executeNodeCreateBatch(createInputs, frame, {
              pairedUpdates: updateEntries,
            });
            for (const [index, entry] of toCreate.entries()) {
              results[entry.index] = narrowNode<N>(
                requireDefined(created[index]),
              );
            }
          }

          if (toUpdate.length > 0) {
            const updated = await executeNodeUpsertUpdateBatch(
              updateEntries,
              frame,
            );
            for (const [updateIndex, entry] of toUpdate.entries()) {
              const result = requireDefined(updated[updateIndex]);
              results[entry.index] = narrowNode<N>(result);
            }
          }
        } else {
          const mutationSet = mutationAttempt.value;
          for (const [index, entry] of toCreate.entries()) {
            results[entry.index] = narrowNode<N>(
              requireDefined(mutationSet.created[index]),
            );
          }
          for (const [index, entry] of toUpdate.entries()) {
            results[entry.index] = narrowNode<N>(
              requireDefined(mutationSet.updated[index]),
            );
          }
        }

        // Items that coalesced against an in-batch write take that write's
        // result (now filled). Its sourceIndex is always a write slot — a
        // queued create or a queued update, both filled above.
        for (const { index, sourceIndex } of deferred) {
          results[index] = requireDefined(results[sourceIndex]);
        }

        return { results, mutations: toCreate.length + toUpdate.length };
      };

      return runWrite("bulkUpsertById", [items], async (call) => {
        const { results, mutations } = await runResolvedMutationSetConverging(
          "node",
          heldBackend,
          () =>
            runOwnedMutationSetTransaction(call, (frame) => upsertAll(frame)),
        );
        // Match bulkCreate/bulkInsert: refresh planner statistics after a large
        // autocommit bulk write. Coalesced items wrote nothing, so only real
        // mutations count toward the threshold. A no-op inside a caller
        // transaction (the hook is intentionally undefined there).
        await config.maybeRefreshStatisticsAfterBulk?.(mutations);
        return results;
      });
    },

    async bulkInsert(
      input: readonly Readonly<{
        props: PropsInput<N["schema"]>;
        id?: string;
        validFrom?: string | null;
        validTo?: string;
      }>[],
    ): Promise<void> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      const batchInputs = mapBulkNodeInputs(kind, items);

      return runWrite("bulkInsert", [items], async (call) => {
        await executeNodeCreateNoReturnBatch(batchInputs, call);
        await config.maybeRefreshStatisticsAfterBulk?.(batchInputs.length);
      });
    },

    async bulkDelete(
      idList: readonly NodeId<N>[],
      ...extraArguments: readonly unknown[]
    ): Promise<void> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const ids = captureBulkInput(idList);
      refuseNodeDeleteArguments(extraArguments, { kind }, "bulkDelete");
      if (ids.length === 0) return;
      return runWrite("bulkDelete", [ids], async (call) => {
        await executeNodeDeleteBatch(kind, ids, call);
      });
    },

    async bulkHardDelete(
      idList: readonly NodeId<N>[],
      ...extraArguments: readonly unknown[]
    ): Promise<void> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const ids = captureBulkInput(idList);
      refuseNodeDeleteArguments(extraArguments, { kind }, "bulkHardDelete");
      if (ids.length === 0) return;
      return runWrite("bulkHardDelete", [ids], async (call) => {
        await executeNodeHardDeleteBatch(kind, ids, call);
      });
    },

    async findByConstraint(
      constraintName: string,
      props: PropsInput<N["schema"]>,
    ): Promise<Node<N> | undefined> {
      const readBackend = enterReadCall(writes, parent);
      try {
        const result = await executeFindByConstraint(
          kind,
          constraintName,
          props,
          readBackend,
        );
        return result === undefined ? undefined : narrowNode<N>(result);
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async bulkFindByConstraint(
      constraintName: string,
      items: readonly Readonly<{
        props: PropsInput<N["schema"]>;
      }>[],
    ): Promise<(Node<N> | undefined)[]> {
      if (items.length === 0) return [];

      const mappedItems = items.map((item) => ({
        props: item.props,
      }));

      const readBackend = enterReadCall(writes, parent);
      try {
        const results = await executeBulkFindByConstraint(
          kind,
          constraintName,
          mappedItems,
          readBackend,
        );
        return results.map((result) =>
          result === undefined ? undefined : narrowNode<N>(result),
        );
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async bulkFindByIndex(
      indexName: string,
      items: readonly Readonly<{
        props: PartialPropsInput<N["schema"]>;
      }>[],
      options?: NodeBulkFindByIndexOptions,
    ): Promise<readonly Node<N>[][]> {
      if (items.length === 0) return [];

      const mappedItems = items.map((item) => ({
        props: item.props,
      }));

      const readBackend = enterReadCall(writes, parent);
      try {
        const results = await executeBulkFindByIndex(
          kind,
          indexName,
          mappedItems,
          readBackend,
          options,
        );
        return results.map((bucket) => narrowNodes<N>(bucket));
      } catch (error) {
        failReadCall(writes, parent, readBackend, error);
        throw error;
      } finally {
        exitReadCall(writes, parent, readBackend);
      }
    },

    async getOrCreateByConstraint(
      constraintName: string,
      props: PropsInput<N["schema"]>,
      options?: NodeGetOrCreateByConstraintOptions,
    ): Promise<NodeGetOrCreateByConstraintResult<N>> {
      // No enclosing transaction: the found path is a pure read and must not
      // pay for one, and each write leg (create / upsert) opens its own
      // hooked transaction — nesting them here would fire their hooks before
      // this wrapper's COMMIT. Race convergence lives in
      // executeGetOrCreateByConstraint (re-probe on a create collision).
      return runWrite("getOrCreateByConstraint", [], async (call) => {
        const result = await executeGetOrCreateByConstraint(
          kind,
          constraintName,
          props,
          call,
          options,
        );
        return result as NodeGetOrCreateByConstraintResult<N>;
      });
    },

    async bulkGetOrCreateByConstraint(
      constraintName: string,
      input: readonly NodeBulkGetOrCreateByConstraintItem<
        PropsInput<N["schema"]>
      >[],
      options?: NodeBulkGetOrCreateByConstraintOptions,
    ): Promise<NodeGetOrCreateByConstraintResult<N>[]> {
      // One read of the input: its refusals, rows and receipt count all
      // come from this capture (see `captureBulkInput`).
      const items = captureBulkInput(input);
      if (items.length === 0) return [];

      const mappedItems = items.map((item) => ({
        props: item.props,
        ...(item.partOf === undefined ? {} : { partOf: item.partOf }),
      }));

      // The operation owns its transaction boundary, which its convergence
      // retry reads: see `executeNodeBulkGetOrCreateByConstraint`.
      return runWrite(
        "bulkGetOrCreateByConstraint",
        [constraintName, items],
        async (call) => {
          const results = await executeBulkGetOrCreateByConstraint(
            kind,
            constraintName,
            mappedItems,
            call,
            options,
          );
          return results as NodeGetOrCreateByConstraintResult<N>[];
        },
      );
    },
  };
}
