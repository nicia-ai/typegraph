import { takeNoChangeReceipt } from "../backend/no-change-receipt";
import {
  type EdgeRow,
  type InsertEdgeParams,
  type InsertNodeParams,
  type NodeRow,
} from "../backend/types";
import { requireDefined } from "../utils/presence";
import {
  observeOperationEffectDispatch,
  type OperationEntry,
  type StatementBackend,
} from "./operation-scope";

export type InsertDispatch<Params, Row> = Readonly<{
  one: (params: Params) => Promise<Row>;
  ifAbsent?: ((params: Params) => Promise<Row | undefined>) | undefined;
  oneNoReturn?: ((params: Params) => Promise<void>) | undefined;
  batch?: ((params: readonly Params[]) => Promise<void>) | undefined;
  batchReturning?:
    ((params: readonly Params[]) => Promise<readonly Row[]>) | undefined;
}>;

type InsertBackend = StatementBackend;

/**
 * A successful insert can be followed by a failing claim, projection, or
 * revision write. A lost reply can have the same effects. A classified
 * SQLite duplicate proves the refused statement left no row. A batch member
 * may already have written earlier chunks that still owe other writes.
 */
export async function observeNodeInsert<T>(
  operation: OperationEntry | undefined,
  submitted: readonly InsertNodeParams[],
  member: object,
  insert: () => Promise<T>,
  options?: Readonly<{
    didWrite?: (result: T) => boolean;
    completeEarlierRows?: boolean;
    trackSuccessfulWrite?: boolean;
  }>,
): Promise<T> {
  if (operation === undefined) return insert();
  try {
    const result = await insert();
    if (
      options?.trackSuccessfulWrite !== false &&
      (options?.didWrite?.(result) ?? true)
    )
      observeOperationEffectDispatch(operation);
    return result;
  } catch (error) {
    const receipt = takeNoChangeReceipt(error, submitted, member);
    const refusal =
      receipt?.branch === "node-insert.duplicate-key" ?
        receipt.scope
      : undefined;
    if (
      refusal === undefined ||
      (refusal === "failed-chunk" && options?.completeEarlierRows === false)
    )
      observeOperationEffectDispatch(operation);
    throw error;
  }
}

export function nodeInsertDispatch(
  backend: InsertBackend,
  operation?: OperationEntry,
  trackSuccessfulWrite = true,
): InsertDispatch<InsertNodeParams, NodeRow> {
  const {
    insertNode,
    insertNodeNoReturn,
    insertNodeIfAbsent,
    insertNodesBatch,
    insertNodesBatchReturning,
  } = backend;
  function observeOne<T>(
    params: InsertNodeParams,
    member: (params: InsertNodeParams) => Promise<T>,
  ): Promise<T> {
    return observeNodeInsert(
      operation,
      [params],
      member,
      () => member(params),
      { trackSuccessfulWrite },
    );
  }
  function observeBatch<T>(
    params: readonly InsertNodeParams[],
    member: (params: readonly InsertNodeParams[]) => Promise<T>,
  ): Promise<T> {
    return observeNodeInsert(operation, params, member, () => member(params), {
      completeEarlierRows: !trackSuccessfulWrite,
      trackSuccessfulWrite,
    });
  }
  return {
    one: (params) => observeOne(params, insertNode),
    ifAbsent:
      insertNodeIfAbsent === undefined ? undefined : (
        (params) =>
          observeNodeInsert(
            operation,
            [params],
            insertNodeIfAbsent,
            () => insertNodeIfAbsent(params),
            { didWrite: (row) => row !== undefined, trackSuccessfulWrite },
          )
      ),
    oneNoReturn:
      insertNodeNoReturn === undefined ? undefined : (
        (params) => observeOne(params, insertNodeNoReturn)
      ),
    batch:
      insertNodesBatch === undefined ? undefined : (
        (params) => observeBatch(params, insertNodesBatch)
      ),
    batchReturning:
      insertNodesBatchReturning === undefined ? undefined : (
        (params) => observeBatch(params, insertNodesBatchReturning)
      ),
  };
}

export async function runInsertIfAbsent<Params, Row>(
  dispatch: InsertDispatch<Params, Row>,
  params: Params,
): Promise<Row | undefined> {
  if (dispatch.ifAbsent === undefined) return undefined;
  return dispatch.ifAbsent(params);
}

export function edgeInsertDispatch(
  backend: InsertBackend,
): InsertDispatch<InsertEdgeParams, EdgeRow> {
  return {
    one: (params) => backend.insertEdge(params),
    oneNoReturn:
      backend.insertEdgeNoReturn === undefined ?
        undefined
      : (params) => requireDefined(backend.insertEdgeNoReturn)(params),
    batch:
      backend.insertEdgesBatch === undefined ?
        undefined
      : (params) => requireDefined(backend.insertEdgesBatch)(params),
    batchReturning:
      backend.insertEdgesBatchReturning === undefined ?
        undefined
      : (params) => requireDefined(backend.insertEdgesBatchReturning)(params),
  };
}

export async function runInsertNoReturn<Params, Row>(
  dispatch: InsertDispatch<Params, Row>,
  params: Params,
): Promise<void> {
  if (dispatch.oneNoReturn !== undefined) {
    await dispatch.oneNoReturn(params);
    return;
  }
  await dispatch.one(params);
}

export async function runInsertBatch<Params, Row>(
  dispatch: InsertDispatch<Params, Row>,
  params: readonly Params[],
): Promise<void> {
  if (params.length === 0) return;
  if (dispatch.batch !== undefined) {
    await dispatch.batch(params);
    return;
  }
  for (const insertParams of params) {
    await runInsertNoReturn(dispatch, insertParams);
  }
}

export async function runInsertBatchReturning<Params, Row>(
  dispatch: InsertDispatch<Params, Row>,
  params: readonly Params[],
): Promise<readonly Row[]> {
  if (params.length === 0) return [];
  if (dispatch.batchReturning !== undefined) {
    return dispatch.batchReturning(params);
  }
  const rows: Row[] = [];
  for (const insertParams of params) {
    rows.push(await dispatch.one(insertParams));
  }
  return rows;
}
