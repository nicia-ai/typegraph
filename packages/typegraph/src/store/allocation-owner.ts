import { runRetriedUnit } from "../backend/capabilities/retried-unit";
import {
  sessionIsolationExpression,
  sessionReadsShareOneSnapshot,
} from "../backend/graph-storage";
import { type StatementSource } from "../backend/statements";
import {
  type GraphBackend,
  type OptionalTransactionExecution,
} from "../backend/types";
import {
  assertGraphAllocationOwner,
  type GraphAllocationOwner,
} from "../core/allocation-owner";
import { recordedAnchorsTable, type SqlSchema } from "../query/compiler/schema";
import { sql } from "../query/sql-fragment";
import { generateId } from "../utils/id";
import { withDirectSession } from "./kernel-binding";
import {
  type StatementBackend,
  type StoreTransactionBackend,
} from "./operation-scope";
import { lockSchemaVersionForStoreWrite } from "./operations/write-transaction";
import { recordedAnchorOwner } from "./recorded-anchor-origin";
import {
  lockRecordedGraphWrite,
  withRecordedRelationsPrecondition,
} from "./recorded-capture";
import {
  readRevisionOriginFrom,
  readRevisionOriginState,
} from "./recorded-capture/clock";
import { executeStatement } from "./recorded-capture/guards";

export type GraphAllocationOwnerRead = Readonly<{
  owner: GraphAllocationOwner | undefined;
  sharesSnapshot: boolean;
}>;

export async function readGraphAllocationOwnerSession(
  target: StatementBackend,
  schema: SqlSchema,
  graphId: string,
  execution: OptionalTransactionExecution,
): Promise<GraphAllocationOwnerRead> {
  const state = await readRevisionOriginState(
    target,
    schema,
    graphId,
    sessionIsolationExpression(target, execution),
  );
  return {
    owner: await allocationOwnerFromOrigin(schema, state.origin),
    sharesSnapshot: sessionReadsShareOneSnapshot(
      target,
      execution,
      state.isolation,
    ),
  };
}

async function allocationOwnerFromOrigin(
  schema: SqlSchema,
  origin: string | undefined,
): Promise<GraphAllocationOwner | undefined> {
  return origin === undefined ? undefined : recordedAnchorOwner(schema, origin);
}

export async function readGraphAllocationOwner(
  target: StatementSource,
  schema: SqlSchema,
  graphId: string,
): Promise<GraphAllocationOwner | undefined> {
  const origin = await readRevisionOriginFrom(target, schema, graphId);
  return allocationOwnerFromOrigin(schema, origin);
}

/** Explicit fork lifecycle operation. It preserves data, clock, and captured history. */
export async function rotateGraphAllocationOwner(
  backend: GraphBackend,
  schema: SqlSchema,
  graphId: string,
  schemaVersion: number | undefined,
  expectedOwner: GraphAllocationOwner,
): Promise<GraphAllocationOwner> {
  return withRecordedRelationsPrecondition(
    runRetriedUnit(
      { target: backend, operation: "rotateGraphAllocationOwner", attempts: 3 },
      () =>
        backend.transaction(async (transaction: StoreTransactionBackend) => {
          // This unit opened the transaction: its session opens here, and
          // the unit runs as one operation of it.
          return withDirectSession(transaction, async (operation) => {
            const target = operation.backend;
            await lockSchemaVersionForStoreWrite(
              { graphId, schemaVersion },
              operation,
            );
            // The session this unit opened itself: no capture scope is bound to
            // it, so it has no memo.
            await lockRecordedGraphWrite(target, graphId, undefined);
            const previous = await readGraphAllocationOwner(
              target,
              schema,
              graphId,
            );
            assertGraphAllocationOwner(expectedOwner, previous, { graphId });
            const origin = generateId();
            await executeStatement(
              operation,
              sql`UPDATE ${schema.revisionOriginsTable} SET origin=${origin} WHERE graph_id=${graphId} AND origin=${expectedOwner.origin}`,
            );
            const owner = await recordedAnchorOwner(schema, origin);
            assertGraphAllocationOwner(
              owner,
              await readGraphAllocationOwner(target, schema, graphId),
              { graphId },
            );
            if (backend.capabilities.recordedAnchorLookup === true)
              await executeStatement(
                operation,
                sql`UPDATE ${recordedAnchorsTable(schema)} SET origin=${origin} WHERE graph_id=${graphId} AND origin=${expectedOwner.origin}`,
              );
            // Durable operation evidence is deliberately not rebound: a fork cannot replay its parent's caller keys.
            return owner;
          });
        }),
    ),
    { dialect: backend.dialect, surface: "rotate-allocation-owner" },
  );
}
