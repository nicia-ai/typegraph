import { type GraphDef } from "../core/define-graph";
import { type TemporalMode } from "../core/types";
import { type UpsertDirtyCheck } from "./collections/coalesce";
import {
  type EdgeCreateBatchOptions,
  type EdgeUpdateInput,
  type EdgeUpsertUpdateBatchEntry,
} from "./collections/edge-collection";
import { type OperationEntry, type StatementBackend } from "./operation-scope";
import {
  type EdgeOperationContext,
  edgeUpsertDirtyCheck,
  executeEdgeBulkGetOrCreateByEndpoints,
  executeEdgeCreate,
  executeEdgeCreateBatch,
  executeEdgeCreateNoReturnBatch,
  executeEdgeDelete,
  executeEdgeDeleteBatch,
  executeEdgeFindByEndpoints,
  executeEdgeGetOrCreateByEndpoints,
  executeEdgeHardDelete,
  executeEdgeHardDeleteBatch,
  executeEdgeResolvedMutationSet,
  executeEdgeUpdate,
  executeEdgeUpsertUpdateBatch,
} from "./operations";
import {
  runBeforeWrite,
  type TransactionWriteHook,
} from "./operations/write-executor";
import { type ResolvedMutationSetAttempt } from "./resolved-mutation-set";
import { type EdgeRow } from "./row-mappers";
import {
  type CreateEdgeInput,
  type Edge,
  type GetOrCreateAction,
  type QueryOptions,
} from "./types";

type EdgeOperationPortOptions = Readonly<{
  defaultTemporalMode: TemporalMode;
  temporalRowMatcher: (options?: QueryOptions) => (row: EdgeRow) => boolean;
  maybeRefreshStatisticsAfterBulk?: (
    kind: string,
    rowCount: number,
  ) => Promise<void>;
  beforeWrite?: TransactionWriteHook;
}>;

/** Shared edge operation adapters with the context and callbacks of one surface. */
export class EdgeOperationPort<G extends GraphDef = GraphDef> {
  readonly #context: EdgeOperationContext<G>;
  readonly #beforeWrite: TransactionWriteHook | undefined;
  readonly defaultTemporalMode: TemporalMode;
  readonly temporalRowMatcher: EdgeOperationPortOptions["temporalRowMatcher"];
  readonly maybeRefreshStatisticsAfterBulk: EdgeOperationPortOptions["maybeRefreshStatisticsAfterBulk"];
  readonly coalesceUnchangedUpsertsEnabled: boolean;

  constructor(
    context: EdgeOperationContext<G>,
    options: EdgeOperationPortOptions,
  ) {
    this.#context = context;
    this.#beforeWrite = options.beforeWrite;
    this.defaultTemporalMode = options.defaultTemporalMode;
    this.temporalRowMatcher = options.temporalRowMatcher;
    this.maybeRefreshStatisticsAfterBulk =
      options.maybeRefreshStatisticsAfterBulk;
    this.coalesceUnchangedUpsertsEnabled =
      context.coalesceUnchangedUpsertsEnabled;
  }

  /** What a write member of `kind` rejects with when it failed with `error`. */
  explainWriteFailure(kind: string, error: unknown): unknown {
    return this.#context.explainWriteFailure(error, { edge: [kind] });
  }

  upsertDirtyCheck(
    kind: string,
    id: string,
    existingProps: Record<string, unknown>,
    inputProps: Record<string, unknown>,
  ): UpsertDirtyCheck {
    return edgeUpsertDirtyCheck(
      this.#context,
      kind,
      id,
      existingProps,
      inputProps,
    );
  }

  executeCreate(input: CreateEdgeInput, entry: OperationEntry): Promise<Edge> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeCreate(this.#context, input, entry),
    );
  }

  executeCreateBatch(
    inputs: readonly CreateEdgeInput[],
    entry: OperationEntry,
    options?: EdgeCreateBatchOptions,
  ): Promise<readonly Edge[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeCreateBatch(this.#context, inputs, entry, options),
    );
  }

  executeCreateNoReturnBatch(
    inputs: readonly CreateEdgeInput[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeCreateNoReturnBatch(this.#context, inputs, entry),
    );
  }

  executeUpdate(input: EdgeUpdateInput, entry: OperationEntry): Promise<Edge> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeUpdate(this.#context, input, entry),
    );
  }

  executeUpsertUpdateBatch(
    entries: readonly EdgeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ): Promise<readonly Edge[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeUpsertUpdateBatch(this.#context, entries, entry),
    );
  }

  executeResolvedMutationSet(
    creates: readonly CreateEdgeInput[],
    updates: readonly EdgeUpsertUpdateBatchEntry[],
    entry: OperationEntry,
  ): Promise<
    ResolvedMutationSetAttempt<
      Readonly<{ created: readonly Edge[]; updated: readonly Edge[] }>
    >
  > {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeResolvedMutationSet(this.#context, creates, updates, entry),
    );
  }

  executeDelete(
    kind: string,
    id: string,
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeDelete(this.#context, kind, id, entry),
    );
  }

  executeDeleteBatch(
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeDeleteBatch(this.#context, kind, ids, entry),
    );
  }

  executeHardDelete(
    kind: string,
    id: string,
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeHardDelete(this.#context, kind, id, entry),
    );
  }

  executeHardDeleteBatch(
    kind: string,
    ids: readonly string[],
    entry: OperationEntry,
  ): Promise<void> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeHardDeleteBatch(this.#context, kind, ids, entry),
    );
  }

  executeGetOrCreateByEndpoints(
    kind: string,
    fromKind: string,
    fromId: string,
    toKind: string,
    toId: string,
    props: Record<string, unknown>,
    entry: OperationEntry,
    options?: Parameters<typeof executeEdgeGetOrCreateByEndpoints<G>>[8],
  ): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeGetOrCreateByEndpoints(
        this.#context,
        kind,
        fromKind,
        fromId,
        toKind,
        toId,
        props,
        entry,
        options,
      ),
    );
  }

  executeBulkGetOrCreateByEndpoints(
    kind: string,
    items: Parameters<typeof executeEdgeBulkGetOrCreateByEndpoints<G>>[2],
    entry: OperationEntry,
    options?: Parameters<typeof executeEdgeBulkGetOrCreateByEndpoints<G>>[4],
  ): Promise<Readonly<{ edge: Edge; action: GetOrCreateAction }>[]> {
    return runBeforeWrite(this.#beforeWrite, entry, () =>
      executeEdgeBulkGetOrCreateByEndpoints(
        this.#context,
        kind,
        items,
        entry,
        options,
      ),
    );
  }

  executeFindByEndpoints(
    kind: string,
    fromKind: string,
    fromId: string,
    toKind: string,
    toId: string,
    backend: StatementBackend,
    options?: Parameters<typeof executeEdgeFindByEndpoints<G>>[7],
  ): Promise<Edge | undefined> {
    return executeEdgeFindByEndpoints(
      this.#context,
      kind,
      fromKind,
      fromId,
      toKind,
      toId,
      backend,
      options,
    );
  }
}
