import { type GraphDef } from "../core/define-graph";
import { type TemporalMode } from "../core/types";
import { type CandidateQueryInputs, type QueryBuilder } from "../query/builder";
import { type CompiledSelectSql } from "../query/sql-intent";
import { type UpsertDirtyCheck } from "./collections/coalesce";
import {
  type NodeCreateBatchOptions,
  type NodeSetUpdateRequest,
  type NodeUpsertUpdateBatchEntry,
  type UpsertUpdateNodeInput,
} from "./collections/node-collection";
import { type OperationEntry, type StatementBackend } from "./operation-scope";
import {
  assertNodeKindUpdateSupported,
  executeNodeBulkFindByConstraint,
  executeNodeBulkFindByIndex,
  executeNodeBulkGetOrCreateByConstraint,
  executeNodeCreate,
  executeNodeCreateBatch,
  executeNodeCreateNoReturnBatch,
  executeNodeDelete,
  executeNodeDeleteBatch,
  executeNodeDeletePlan,
  executeNodeFindByConstraint,
  executeNodeGetOrCreateByConstraint,
  executeNodeHardDelete,
  executeNodeHardDeleteBatch,
  executeNodeReparent,
  executeNodeReparentBatch,
  executeNodeReplacementBatch,
  executeNodeResolvedMutationSet,
  executeNodeSetUpdate,
  executeNodeUpdate,
  executeNodeUpsertUpdateBatch,
  type NodeOperationContext,
  nodeUpsertDirtyCheck,
  prepareNodeReplacement,
  runNodeReplacementPartitionFrame,
} from "./operations";
import {
  runBeforeWrite,
  type TransactionWriteHook,
} from "./operations/write-executor";
import { type ResolvedMutationSetAttempt } from "./resolved-mutation-set";
import { type NodeRow } from "./row-mappers";
import {
  type CreateNodeInput,
  type GetOrCreateAction,
  type Node,
  type NodeBulkFindByIndexOptions,
  type NodeBulkGetOrCreateByConstraintItem,
  type NodeBulkGetOrCreateByConstraintOptions,
  type NodeDeletePlan,
  type NodeGetOrCreateByConstraintOptions,
  type NodeReparentOptions,
  type NodeReparentResult,
  type QueryOptions,
} from "./types";

type NodeOperationPortOptions = Readonly<{
  defaultTemporalMode: TemporalMode;
  temporalRowMatcher: (options?: QueryOptions) => (row: NodeRow) => boolean;
  createQuery?: (candidate?: CandidateQueryInputs) => QueryBuilder<GraphDef>;
  maybeRefreshStatisticsAfterBulk?: (
    kind: string,
    rowCount: number,
  ) => Promise<void>;
  beforeWrite?: TransactionWriteHook;
}>;

/** Shared node operation adapters with the context and callbacks of one surface. */
export class NodeOperationPort<G extends GraphDef = GraphDef> {
  readonly #context: NodeOperationContext<G>;
  readonly #beforeWrite: TransactionWriteHook | undefined;
  readonly defaultTemporalMode: TemporalMode;
  readonly temporalRowMatcher: NodeOperationPortOptions["temporalRowMatcher"];
  readonly createQuery: NodeOperationPortOptions["createQuery"];
  readonly maybeRefreshStatisticsAfterBulk: NodeOperationPortOptions["maybeRefreshStatisticsAfterBulk"];
  readonly coalesceUnchangedUpsertsEnabled: boolean;

  constructor(
    context: NodeOperationContext<G>,
    options: NodeOperationPortOptions,
  ) {
    this.#context = context;
    this.#beforeWrite = options.beforeWrite;
    this.defaultTemporalMode = options.defaultTemporalMode;
    this.temporalRowMatcher = options.temporalRowMatcher;
    this.createQuery = options.createQuery;
    this.maybeRefreshStatisticsAfterBulk =
      options.maybeRefreshStatisticsAfterBulk;
    this.coalesceUnchangedUpsertsEnabled =
      context.coalesceUnchangedUpsertsEnabled;
  }

  /** What a write member of `kind` rejects with when it failed with `error`. */
  explainWriteFailure(kind: string, error: unknown): unknown {
    return this.#context.explainWriteFailure(error, { node: [kind] });
  }

  upsertDirtyCheck(
    kind: string,
    id: string,
    existingProps: Record<string, unknown>,
    inputProps: Record<string, unknown>,
  ): UpsertDirtyCheck {
    return nodeUpsertDirtyCheck(
      this.#context,
      kind,
      id,
      existingProps,
      inputProps,
    );
  }

  executeCreate(input: CreateNodeInput, entry: OperationEntry): Promise<Node> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeCreate(this.#context, input, entry),
    );
  }

  executeCreateBatch(
    inputs: readonly CreateNodeInput[],
    entry: OperationEntry,
    options?: NodeCreateBatchOptions,
  ): Promise<readonly Node[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeCreateBatch(this.#context, inputs, entry, options),
    );
  }

  executeCreateNoReturnBatch(
    inputs: readonly CreateNodeInput[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeCreateNoReturnBatch(this.#context, inputs, entry),
    );
  }

  executeUpdate(
    input: UpsertUpdateNodeInput,
    entry: OperationEntry,
    options?: Readonly<{ clearDeleted?: boolean }>,
  ): Promise<Node> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeUpdate(
        this.#context,
        { ...input, id: input.id },
        entry,
        options,
      ),
    );
  }

  executeNodeSetUpdate(
    kind: string,
    patch: Record<string, unknown>,
    candidateIds: CompiledSelectSql,
    candidateIdColumn: string,
    entry: OperationEntry,
    options: NodeSetUpdateRequest,
  ): Promise<Readonly<{ affectedCount: number }>> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeSetUpdate(
        this.#context,
        kind,
        patch,
        candidateIds,
        candidateIdColumn,
        entry,
        options,
      ),
    );
  }

  executeUpsertUpdateBatch(
    entries: readonly NodeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ): Promise<readonly Node[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeUpsertUpdateBatch(this.#context, entries, entry),
    );
  }

  executeResolvedMutationSet(
    creates: readonly CreateNodeInput[],
    updates: readonly NodeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ): Promise<
    ResolvedMutationSetAttempt<
      Readonly<{ created: readonly Node[]; updated: readonly Node[] }>
    >
  > {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeResolvedMutationSet(this.#context, creates, updates, entry),
    );
  }

  assertUpdateSupported(kind: string, backend: StatementBackend): void {
    assertNodeKindUpdateSupported(this.#context, kind, backend);
  }

  prepareReplacement(
    kind: string,
    props: Record<string, unknown>,
  ): Record<string, unknown> {
    return prepareNodeReplacement(this.#context, kind, props);
  }

  executeReplacementBatch(
    kind: string,
    items: readonly Readonly<{
      id: string;
      props: Record<string, unknown>;
    }>[],
    entry: OperationEntry,
  ): Promise<ResolvedMutationSetAttempt<readonly Node[]>> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeReplacementBatch(this.#context, kind, items, entry),
    );
  }

  runReplacementPartition<T>(
    kind: string,
    entry: OperationEntry,
    rowWork: (frame: OperationEntry) => Promise<T>,
  ): Promise<T> {
    return runNodeReplacementPartitionFrame(
      this.#context,
      kind,
      entry,
      rowWork,
    );
  }

  // Explicit reparenting replaces incumbents. Get-or-create keeps its refusal policy.
  executeReparent(
    kind: string,
    id: string,
    options: NodeReparentOptions,
    entry: OperationEntry,
  ): Promise<NodeReparentResult> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeReparent(this.#context, kind, id, options, entry, {
        onIncumbent: "replace",
      }),
    );
  }

  executeReparentBatch(
    kind: string,
    items: readonly Readonly<{ id: string; options: NodeReparentOptions }>[],
    entry: OperationEntry,
  ): Promise<readonly NodeReparentResult[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeReparentBatch(this.#context, kind, items, entry, {
        onIncumbent: "replace",
      }),
    );
  }

  executeDelete(
    kind: string,
    id: string,
    entry: OperationEntry,
    expect: NodeDeletePlan | undefined,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeDelete(this.#context, kind, id, entry, { expect }),
    );
  }

  executeDeleteBatch(
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeDeleteBatch(this.#context, kind, ids, entry),
    );
  }

  executeHardDelete(
    kind: string,
    id: string,
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeHardDelete(this.#context, kind, id, entry),
    );
  }

  executeHardDeleteBatch(
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeHardDeleteBatch(this.#context, kind, ids, entry),
    );
  }

  executeDeletePlan(
    kind: string,
    id: string,
    entry: OperationEntry,
  ): Promise<NodeDeletePlan | undefined> {
    return executeNodeDeletePlan(this.#context, kind, id, entry);
  }

  executeGetOrCreateByConstraint(
    kind: string,
    constraintName: string,
    props: Record<string, unknown>,
    entry: OperationEntry,
    options?: NodeGetOrCreateByConstraintOptions,
  ): Promise<Readonly<{ node: Node; action: GetOrCreateAction }>> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeGetOrCreateByConstraint(
        this.#context,
        kind,
        constraintName,
        props,
        entry,
        options,
      ),
    );
  }

  executeBulkGetOrCreateByConstraint(
    kind: string,
    constraintName: string,
    items: readonly NodeBulkGetOrCreateByConstraintItem<
      Record<string, unknown>
    >[],
    entry: OperationEntry,
    options?: NodeBulkGetOrCreateByConstraintOptions,
  ): Promise<Readonly<{ node: Node; action: GetOrCreateAction }>[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeNodeBulkGetOrCreateByConstraint(
        this.#context,
        kind,
        constraintName,
        items,
        entry,
        options,
      ),
    );
  }

  executeFindByConstraint(
    kind: string,
    constraintName: string,
    props: Record<string, unknown>,
    backend: StatementBackend,
  ): Promise<Node | undefined> {
    return executeNodeFindByConstraint(
      this.#context,
      kind,
      constraintName,
      props,
      backend,
    );
  }

  executeBulkFindByConstraint(
    kind: string,
    constraintName: string,
    items: readonly Readonly<{ props: Record<string, unknown> }>[],
    backend: StatementBackend,
  ): Promise<(Node | undefined)[]> {
    return executeNodeBulkFindByConstraint(
      this.#context,
      kind,
      constraintName,
      items,
      backend,
    );
  }

  executeBulkFindByIndex(
    kind: string,
    indexName: string,
    items: readonly Readonly<{ props: Record<string, unknown> }>[],
    backend: StatementBackend,
    options?: NodeBulkFindByIndexOptions,
  ): Promise<Node[][]> {
    return executeNodeBulkFindByIndex(
      this.#context,
      kind,
      indexName,
      items,
      backend,
      options,
    );
  }
}
