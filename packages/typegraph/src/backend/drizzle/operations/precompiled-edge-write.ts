import type { StatementCompiler } from "./bound-statement";
import {
  buildLockEdgeClaimGuarded,
  claimPredicateShapeKey,
  edgeClaimValues,
} from "./edge-claims";
import {
  buildDeleteEdge,
  buildHardDeleteEdge,
  buildInsertEdge,
  buildInsertEdgeIfEndpointsLive,
  buildInsertEdgeIfEndpointsLiveWithSchemaFence,
  buildUpdateEdge,
  edgeInsertStoredValues,
  edgeUpdateShape,
  edgeUpdateValues,
  liveEndpointLockOrder,
} from "./edges";
import type { RowLockClause, Tables } from "./shared";
import {
  createStatementTemplates,
  staticSchemaLockText,
} from "./statement-templates";
import type { CommonOperationStrategy } from "./strategy";

/** Bounds each strategy's templates. An application uses a handful of shapes. */
const MAX_EDGE_WRITE_TEMPLATES = 128;

type PrecompiledEdgeWriteBuilders = Pick<
  CommonOperationStrategy,
  | "buildInsertEdge"
  | "buildInsertEdgeIfEndpointsLive"
  | "buildInsertEdgeIfEndpointsLiveWithSchemaFence"
  | "buildUpdateEdge"
  | "buildDeleteEdge"
  | "buildHardDeleteEdge"
  | "buildLockEdgeClaimGuarded"
>;

/**
 * The bundled single-edge writes, each rendered once per statement shape
 * instead of once per call (see {@link createStatementTemplates}).
 *
 * `endpointLock` is the strategy's own endpoint lock, whose text depends only
 * on the order the endpoints are locked in, so that order is the lock's whole
 * part of the shape. A caller that passes another lock gets the statement
 * built for that call.
 */
export function createPrecompiledEdgeWrites(
  tables: Tables,
  compile: StatementCompiler,
  endpointLock: RowLockClause,
): PrecompiledEdgeWriteBuilders {
  const { bindFields } = createStatementTemplates(
    compile,
    MAX_EDGE_WRITE_TEMPLATES,
  );

  return {
    buildInsertEdge(params, timestamp) {
      return bindFields(
        "insert",
        edgeInsertStoredValues(params, timestamp),
        (values) => buildInsertEdge(tables, values),
      );
    },

    buildInsertEdgeIfEndpointsLive(params, timestamp, callLock) {
      const stored = edgeInsertStoredValues(params, timestamp);
      const lockOrder = liveEndpointLockOrder(params);
      if (callLock !== endpointLock)
        return buildInsertEdgeIfEndpointsLive(
          tables,
          stored,
          callLock(lockOrder),
        );
      return bindFields(`insertLive:${lockOrder.join(">")}`, stored, (values) =>
        buildInsertEdgeIfEndpointsLive(tables, values, endpointLock(lockOrder)),
      );
    },

    buildInsertEdgeIfEndpointsLiveWithSchemaFence(
      params,
      timestamp,
      schemaFence,
      schemaLockClause,
      callLock,
    ) {
      const stored = edgeInsertStoredValues(params, timestamp);
      const lockOrder = liveEndpointLockOrder(params);
      const schemaLock = staticSchemaLockText(schemaLockClause);
      if (callLock !== endpointLock || schemaLock === undefined)
        return buildInsertEdgeIfEndpointsLiveWithSchemaFence(
          tables,
          stored,
          schemaFence,
          schemaLockClause,
          callLock(lockOrder),
        );
      return bindFields(
        `insertLiveFenced:${schemaLock}:${lockOrder.join(">")}`,
        {
          ...stored,
          schemaGraphId: schemaFence.graphId,
          schemaVersion: schemaFence.expectedVersion,
        },
        ({ schemaGraphId, schemaVersion, ...values }) =>
          buildInsertEdgeIfEndpointsLiveWithSchemaFence(
            tables,
            values,
            { graphId: schemaGraphId, expectedVersion: schemaVersion },
            schemaLockClause,
            endpointLock(lockOrder),
          ),
        () => staticSchemaLockText(schemaLockClause) === schemaLock,
      );
    },

    buildUpdateEdge(params, timestamp) {
      const shape = edgeUpdateShape(params);
      return bindFields(
        `update:${Object.values(shape).join(":")}`,
        edgeUpdateValues(params, timestamp),
        (values) => buildUpdateEdge(tables, values, shape),
      );
    },

    buildDeleteEdge({ graphId, id, kind }, timestamp) {
      return bindFields(
        "delete",
        { graphId, id, kind, timestamp },
        ({ timestamp: deletedAt, ...params }) =>
          buildDeleteEdge(tables, params, deletedAt),
      );
    },

    buildHardDeleteEdge({ graphId, id, kind }) {
      return bindFields("hardDelete", { graphId, id, kind }, (params) =>
        buildHardDeleteEdge(tables, params),
      );
    },

    buildLockEdgeClaimGuarded(params, timestamp) {
      const stored = edgeClaimValues(params, timestamp);
      // A composition claim also binds its holders' edge kinds.
      if (params.scope !== undefined)
        return buildLockEdgeClaimGuarded(tables, params, stored);
      return bindFields(
        `claim:${claimPredicateShapeKey(params)}`,
        stored,
        (values) => buildLockEdgeClaimGuarded(tables, params, values),
      );
    },
  };
}
