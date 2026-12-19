import {
  type EdgeRow,
  type InsertEdgeParams,
  type InsertNodeParams,
  type NodeRow,
} from "../backend/types";
import { requireDefined } from "../utils/presence";
import type { StatementBackend } from "./operation-scope";

export type InsertDispatch<Params, Row> = Readonly<{
  one: (params: Params) => Promise<Row>;
  ifAbsent?: ((params: Params) => Promise<Row | undefined>) | undefined;
  oneNoReturn?: ((params: Params) => Promise<void>) | undefined;
  batch?: ((params: readonly Params[]) => Promise<void>) | undefined;
  batchReturning?:
    ((params: readonly Params[]) => Promise<readonly Row[]>) | undefined;
}>;

type InsertBackend = StatementBackend;

// The transaction gate owns statement outcomes. Capture the backend's
// members once and call them detached, including on custom backends.
export function nodeInsertDispatch(
  backend: InsertBackend,
  scope: "single" | "batch" = "batch",
): InsertDispatch<InsertNodeParams, NodeRow> {
  const { insertNode, insertNodeNoReturn, insertNodeIfAbsent } = backend;
  const insertNodesBatch =
    scope === "batch" ? backend.insertNodesBatch : undefined;
  const insertNodesBatchReturning =
    scope === "batch" ? backend.insertNodesBatchReturning : undefined;
  return {
    one: (params) => insertNode(params),
    ifAbsent:
      insertNodeIfAbsent === undefined ? undefined : (
        (params) => insertNodeIfAbsent(params)
      ),
    oneNoReturn:
      insertNodeNoReturn === undefined ? undefined : (
        (params) => insertNodeNoReturn(params)
      ),
    batch:
      insertNodesBatch === undefined ? undefined : (
        (params) => insertNodesBatch(params)
      ),
    batchReturning:
      insertNodesBatchReturning === undefined ? undefined : (
        (params) => insertNodesBatchReturning(params)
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
