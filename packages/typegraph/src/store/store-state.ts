import { type GraphWriteBackend, type RawBackend } from "../backend/branded";
import type {
  ENDPOINT_SET_READ,
  RECORDED_REVISION_ORIGINS,
  STATEMENT_EXECUTION,
  UNIQUE_SIDECAR_BATCH,
} from "../backend/capabilities/bundle-registry";
import type {
  BATCH_POINT_READ,
  CONTRIBUTION_HEALTH,
} from "../backend/capabilities/bundle-registry";
import { type RecordedTimeOwnership } from "../backend/capabilities/recorded-time-ownership";
import {
  type BundleVerdictOf,
  type ClaimsVerdictThunk,
} from "../backend/capabilities/resolve";
import { type AdapterBackend, type SchemaVersionRow } from "../backend/types";
import { type GraphDef } from "../core/define-graph";
import { type IdentityTarget } from "../identity/sql-target";
import type { TraversalExpansion } from "../query/ast";
import { type DefaultAliasExpansionAxis } from "../query/builder/alias-expansion";
import { type RecordedReadBinding } from "../query/compiler/schema";
import { type KindRegistry } from "../registry";
import { type SerializedSchema } from "../schema/types";
import { type ResolvedGraphAlgorithms } from "./algorithms";
import { type OperationEntry } from "./operation-scope";
import type { RecordedCaptureOverrides } from "./recorded-capture/write-touch";
import { type RecordedReadService } from "./recorded-read-service";
import { type StoreRuntime } from "./runtime-port";
import type { StoreSearch } from "./search-facade";
import type { StoreImplementation } from "./store";
import type { StoreSchemaMetadata } from "./store-types";
import {
  type GraphEdgeCollections,
  type GraphNodeCollections,
  type StoreHooks,
  type StoreOptions,
} from "./types";

export interface StoreState<G extends GraphDef, TNativeTransaction = unknown> {
  store: StoreImplementation<G, TNativeTransaction>;
  runtime: StoreRuntime<G>;
  graph: G;
  evolutionPlanningSnapshot:
    | Readonly<{
        activeRow: SchemaVersionRow;
        storedSchema: SerializedSchema;
        baseline: G;
      }>
    | undefined;
  baseBackend: RawBackend;
  backend: GraphWriteBackend;
  captureInstall: RecordedCaptureOverrides | undefined;
  claimsVerdict: ClaimsVerdictThunk;
  batchPointRead: BundleVerdictOf<typeof BATCH_POINT_READ>;
  endpointSetRead: BundleVerdictOf<typeof ENDPOINT_SET_READ>;
  uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>;
  statementExecution: BundleVerdictOf<typeof STATEMENT_EXECUTION>;
  contributionHealth: BundleVerdictOf<typeof CONTRIBUTION_HEALTH>;
  recordedRevisionOrigins: BundleVerdictOf<typeof RECORDED_REVISION_ORIGINS>;
  adapterBackend: AdapterBackend<TNativeTransaction> | undefined;
  recordedTimeOwnership: RecordedTimeOwnership;
  requestedHistory: boolean;
  captureEnabled: boolean;
  engineNativeHistory: boolean;
  revisionTrackingEnabled: boolean;
  recordedReadBinding: RecordedReadBinding | undefined;
  registry: KindRegistry;
  hooks: StoreHooks;
  schema: StoreOptions["schema"];
  recordedReads: RecordedReadService;
  schemaMetadata: StoreSchemaMetadata;
  runtimeKindOwner: Readonly<Record<string, never>>;
  defaultTraversalExpansion: TraversalExpansion;
  defaultExpansion: DefaultAliasExpansionAxis;
  options: StoreOptions | undefined;
  nodeCollections: GraphNodeCollections<G> | undefined;
  edgeCollections: GraphEdgeCollections<G> | undefined;
  algorithms: ResolvedGraphAlgorithms<G> | undefined;
  search: StoreSearch<G> | undefined;
  requireValidityEndCompatible: (
    frame: OperationEntry,
    target: IdentityTarget,
    ref: Readonly<{ kind: string; id: string }>,
    validTo: string | undefined,
  ) => Promise<void>;
}
