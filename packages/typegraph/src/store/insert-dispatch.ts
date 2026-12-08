import {
  dispatch,
  hasStatement,
  type KeyedSource,
} from "../backend/statements";
import {
  type EdgeRow,
  type InsertEdgeParams,
  type InsertNodeParams,
  type NodeRow,
} from "../backend/types";

type NodeInsertSource = KeyedSource<
  | "insertNode"
  | "insertNodeIfAbsent"
  | "insertNodeNoReturn"
  | "insertNodesBatch"
  | "insertNodesBatchReturning"
>;

type EdgeInsertSource = KeyedSource<
  | "insertEdge"
  | "insertEdgeNoReturn"
  | "insertEdgesBatch"
  | "insertEdgesBatchReturning"
>;

export type InsertDispatch<Params, Row> = Readonly<{
  one: (params: Params) => Promise<Row>;
  ifAbsent?: ((params: Params) => Promise<Row | undefined>) | undefined;
  oneNoReturn?: ((params: Params) => Promise<void>) | undefined;
  batch?: ((params: readonly Params[]) => Promise<void>) | undefined;
  batchReturning?:
    ((params: readonly Params[]) => Promise<readonly Row[]>) | undefined;
}>;

export function nodeInsertDispatch(
  source: NodeInsertSource,
): InsertDispatch<InsertNodeParams, NodeRow> {
  return {
    one: (params) => dispatch(source, "insertNode", params),
    ifAbsent:
      hasStatement(source, "insertNodeIfAbsent") ?
        (params) => dispatch(source, "insertNodeIfAbsent", params)
      : undefined,
    oneNoReturn:
      hasStatement(source, "insertNodeNoReturn") ?
        (params) => dispatch(source, "insertNodeNoReturn", params)
      : undefined,
    batch:
      hasStatement(source, "insertNodesBatch") ?
        (params) => dispatch(source, "insertNodesBatch", params)
      : undefined,
    batchReturning:
      hasStatement(source, "insertNodesBatchReturning") ?
        (params) => dispatch(source, "insertNodesBatchReturning", params)
      : undefined,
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
  source: EdgeInsertSource,
): InsertDispatch<InsertEdgeParams, EdgeRow> {
  return {
    one: (params) => dispatch(source, "insertEdge", params),
    oneNoReturn:
      hasStatement(source, "insertEdgeNoReturn") ?
        (params) => dispatch(source, "insertEdgeNoReturn", params)
      : undefined,
    batch:
      hasStatement(source, "insertEdgesBatch") ?
        (params) => dispatch(source, "insertEdgesBatch", params)
      : undefined,
    batchReturning:
      hasStatement(source, "insertEdgesBatchReturning") ?
        (params) => dispatch(source, "insertEdgesBatchReturning", params)
      : undefined,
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
