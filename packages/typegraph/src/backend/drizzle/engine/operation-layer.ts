/**
 * The shared operation-layer assembly both dialects build their
 * {@link InternalOperationBackend} through.
 *
 * `buildCommonOperationOptions` is the options-object half: each dialect's
 * operation groups call it to produce the value they pass to
 * `createCommonOperationFamilies` (`../operation-backend-core`), rather than
 * each building that object literal inline. Every field either comes
 * straight from a named dependency or is one of the three projection-
 * evidence callbacks below — byte-identical between dialects once
 * `getContributionMaterializer` is threaded through as a dependency instead of
 * a closed-over binding.
 *
 * `createEngineInlineMembers` is the other half: the members every dialect's
 * operation backend carries by value rather than from a member group.
 *
 * `createCoreFamilyGroups` turns those families into lazy member groups, one
 * per family, so a transaction backend builds only the families it reads.
 */
import type { FulltextStrategy } from "../../../query/dialect/fulltext-strategy";
import type { SqlDialect } from "../../../query/dialect/types";
import type { VectorStrategy } from "../../../query/dialect/vector-strategy";
import type { SqlFragment } from "../../../query/sql-fragment";
import type { Assert, Equal } from "../../../utils/type-assert";
import type { AtomicSqlProgramExecutor } from "../../capabilities/atomic-sql-program";
import type { FenceSql } from "../../capabilities/write-fence";
import type { LazyMemberGroup } from "../../lazy-backend";
import type {
  BackendCapabilities,
  InsertNodeParams,
  ManagedNodeCreatePlan,
} from "../../types";
import type { ContributionMaterializer } from "../contribution-materializations";
import type { CompiledSqlQuery, ExecutableSql } from "../execution/types";
import {
  type CommonOperationFamilies,
  type CommonOperationFamily,
  type CommonOperationFamilyName,
  type createCommonOperationFamilies,
  type InternalOperationBackend,
} from "../operation-backend-core";
import { resolveAtomicNodeProjectionRequirements } from "../operations/node-projections";
import type { TableExistenceCacheOptions } from "../operations/strategy";
import type { EngineTableNames } from "./profile";

/**
 * The options `createCommonOperationFamilies` accepts, recovered through its
 * own signature rather than re-declared here: that type is intentionally
 * module-private in `../operation-backend-core`, and re-declaring its shape
 * by hand is exactly the kind of second copy that drifts.
 */
type CommonOperationOptions = Parameters<
  typeof createCommonOperationFamilies
>[0];

/**
 * The operation-layer fusion knobs `buildCommonOperationOptions` reads to
 * assemble one `createCommonOperationFamilies` options object for either
 * dialect. `atomicProgramsAtTransactionScope` is the one fact both dialects
 * report: whether the atomic SQL program executor is threaded into a
 * transaction-scoped operation backend at all (PostgreSQL always does;
 * SQLite's transaction-scoped backend excludes it — a real capability gap,
 * not drift). Every other member is PostgreSQL-only and optional for that
 * reason: SQLite's dialect factory builds a value with only
 * `atomicProgramsAtTransactionScope` set, and PostgreSQL's builds one with
 * every member present except the three transaction-scope-only keys
 * (`schemaGraphWriteLockNamespace`, `edgeCardinalityInsertFusion`,
 * `nodeClaimInsertFusion`), which its dialect factory itself omits outside a
 * transaction-scoped operation backend. `buildCommonOperationOptions` spreads
 * each optional member into the assembled options only when the dialect
 * supplied it, so the presence-or-absence decision stays where the
 * asymmetry actually lives — in what each dialect factory constructs — and
 * the shared assembly never branches on which dialect it was called for.
 */
type OperationFusionHooks = Readonly<{
  atomicProgramsAtTransactionScope: boolean;
  /** Always `true` when present; a bundled projection-aware backend fuses managed-node projections into its INSERT. */
  nodeProjectionInsertFusion?: true;
  /** Read-only prerequisite gate run before a fused projection statement. */
  beforeNodeProjectionInsert?: (
    params: InsertNodeParams,
    plan: ManagedNodeCreatePlan,
  ) => Promise<void>;
  /** Error-path projection storage classifier; must rethrow or return never. */
  refuseNodeProjectionError?: (
    params: InsertNodeParams,
    plan: ManagedNodeCreatePlan,
    error: unknown,
  ) => Promise<never>;
  /** Present only for a transaction-scoped operation backend. */
  schemaGraphWriteLockNamespace?: string;
  /**
   * The resolved fence target's own lock-statement spelling — present
   * whenever the profile declares one, root or transaction-scoped alike; see
   * `CreateCommonOperationBackendOptions.fenceSql` (`../operation-backend-
   * core`) for what it gates.
   */
  fenceSql?: FenceSql | undefined;
  /** Present only for a transaction-scoped operation backend. */
  edgeCardinalityInsertFusion?: true;
  /** Present only for a transaction-scoped operation backend; claim plans require a caller-owned transaction to roll back refusals. */
  nodeClaimInsertFusion?: true;
  /** Whether a convergent edge create's dynamic (non-durable) match may inspect JSON match fields. */
  dynamicEdgeConvergence?: true;
  tableExistenceCache?: TableExistenceCacheOptions;
}>;

/**
 * What a dialect factory supplies to build its `createCommonOperationFamilies`
 * options: every shared argument by name, plus `fusion` for the PostgreSQL-
 * only knobs (see {@link OperationFusionHooks}) and `getContributionMaterializer`
 * for the three projection-evidence callbacks this assembly builds itself.
 */
export type CommonOperationOptionsDeps = Readonly<{
  batchConfig: CommonOperationOptions["batchConfig"];
  commandSession: CommonOperationOptions["commandSession"];
  observeEdgeInsertAbort?: CommonOperationOptions["observeEdgeInsertAbort"];
  execution: CommonOperationOptions["execution"];
  /** Absent on a connection with no atomic-program support at all. */
  atomicSqlProgramExecutor: AtomicSqlProgramExecutor | undefined;
  nowIso: CommonOperationOptions["nowIso"];
  maxBindParameters: CommonOperationOptions["maxBindParameters"];
  operationStrategy: CommonOperationOptions["operationStrategy"];
  rowMappers: CommonOperationOptions["rowMappers"];
  schemaFenceLockClause: CommonOperationOptions["schemaFenceLockClause"];
  nodeRowLocks: CommonOperationOptions["nodeRowLocks"];
  /** Use a method so a fresh accessor descriptor never retains the binding. */
  getContributionMaterializer: () => ContributionMaterializer;
  fusion: OperationFusionHooks;
}>;

/**
 * Assembles one `createCommonOperationFamilies` options object from named
 * dependencies, identically for either dialect.
 *
 * The `atomicSqlProgramExecutor` spread is the one genuinely load-bearing
 * conditional: `exactOptionalPropertyTypes` gives that option no `|
 * undefined` (unlike every other optional member here), so the key must be
 * absent rather than present-with-undefined whenever the executor does not
 * apply. It does not apply when this is a transaction-scoped operation
 * backend on a dialect whose transaction scope excludes the executor
 * (`!fusion.atomicProgramsAtTransactionScope`) — SQLite today — or when no
 * executor was supplied at all. Every other PostgreSQL-only key
 * (`nodeProjectionInsertFusion`, `beforeNodeProjectionInsert`,
 * `refuseNodeProjectionError`, `schemaGraphWriteLockNamespace`,
 * `edgeCardinalityInsertFusion`, `nodeClaimInsertFusion`,
 * `tableExistenceCache`) is spread the same way — present only when
 * `fusion` supplies it — even though `createCommonOperationFamilies`
 * happens to type those as `| undefined`: a dialect factory that never sets
 * one of these fields on `fusion` should never plant an explicit-`undefined`
 * key where today there is no key at all.
 */
export function buildCommonOperationOptions(
  deps: CommonOperationOptionsDeps,
): CommonOperationOptions {
  const { fusion } = deps;
  const transactionScoped = deps.commandSession === "transaction";
  const atomicSqlProgramExecutorExcludedAtScope =
    transactionScoped && !fusion.atomicProgramsAtTransactionScope;

  return {
    batchConfig: deps.batchConfig,
    commandSession: deps.commandSession,
    observeEdgeInsertAbort: deps.observeEdgeInsertAbort,
    execution: deps.execution,
    ...((
      atomicSqlProgramExecutorExcludedAtScope ||
      deps.atomicSqlProgramExecutor === undefined
    ) ?
      {}
    : { atomicSqlProgramExecutor: deps.atomicSqlProgramExecutor }),
    nowIso: deps.nowIso,
    maxBindParameters: deps.maxBindParameters,
    operationStrategy: deps.operationStrategy,
    rowMappers: deps.rowMappers,
    schemaFenceLockClause: deps.schemaFenceLockClause,
    nodeRowLocks: deps.nodeRowLocks,
    async resolveAtomicNodeProjectionEvidence(creates, updates) {
      const requirements = resolveAtomicNodeProjectionRequirements(
        creates,
        updates,
      );
      if (requirements === undefined) return [];
      return deps
        .getContributionMaterializer()
        .resolveNodeProjectionEvidence(requirements.graphId, requirements);
    },
    async diagnoseAtomicNodeProjectionEvidence(
      creates,
      updates,
    ): Promise<void> {
      const requirements = resolveAtomicNodeProjectionRequirements(
        creates,
        updates,
      );
      if (requirements === undefined) return;
      await deps
        .getContributionMaterializer()
        .diagnoseNodeProjectionEvidence(requirements.graphId, requirements);
    },
    async refuseAtomicNodeProjectionError(
      creates,
      updates,
      error,
    ): Promise<never> {
      const requirements = resolveAtomicNodeProjectionRequirements(
        creates,
        updates,
      );
      if (requirements === undefined) throw error;
      return deps
        .getContributionMaterializer()
        .refuseUnavailableNodeInsertProjections(
          requirements.graphId,
          requirements,
          error,
        );
    },
    ...(fusion.nodeProjectionInsertFusion === undefined ?
      {}
    : { nodeProjectionInsertFusion: fusion.nodeProjectionInsertFusion }),
    ...(fusion.beforeNodeProjectionInsert === undefined ?
      {}
    : { beforeNodeProjectionInsert: fusion.beforeNodeProjectionInsert }),
    ...(fusion.refuseNodeProjectionError === undefined ?
      {}
    : { refuseNodeProjectionError: fusion.refuseNodeProjectionError }),
    ...(fusion.schemaGraphWriteLockNamespace === undefined ?
      {}
    : {
        schemaGraphWriteLockNamespace: fusion.schemaGraphWriteLockNamespace,
      }),
    ...(fusion.fenceSql === undefined ? {} : { fenceSql: fusion.fenceSql }),
    ...(fusion.edgeCardinalityInsertFusion === undefined ?
      {}
    : { edgeCardinalityInsertFusion: fusion.edgeCardinalityInsertFusion }),
    ...(fusion.nodeClaimInsertFusion === undefined ?
      {}
    : { nodeClaimInsertFusion: fusion.nodeClaimInsertFusion }),
    ...(fusion.dynamicEdgeConvergence === undefined ?
      {}
    : { dynamicEdgeConvergence: fusion.dynamicEdgeConvergence }),
    ...(fusion.tableExistenceCache === undefined ?
      {}
    : { tableExistenceCache: fusion.tableExistenceCache }),
  };
}

/** What {@link createEngineInlineMembers} assembles: the dependencies that are members by value, plus the two closures. */
export type EngineInlineMembersDeps = Readonly<{
  /**
   * The write-fence-holding half of a managed write: PostgreSQL's asserts
   * and holds a `FOR SHARE` row lock (or refuses, per the resolved fence
   * plan); SQLite's re-reads the active version under the writer slot its
   * own transaction framing already holds.
   */
  lockSchemaVersionForWrite: NonNullable<
    InternalOperationBackend["lockSchemaVersionForWrite"]
  >;
  /** The dialect's execution adapter's own `compile` — byte-identical wiring on both sides. */
  compile: (query: ExecutableSql) => CompiledSqlQuery;
  capabilities: BackendCapabilities;
  dialect: SqlDialect;
  tableNames: EngineTableNames;
  /** Absent when this backend has no fulltext support (`fulltext: false`). */
  fulltextStrategy: FulltextStrategy | undefined;
  /** Absent when this connection has no vector extension loaded. */
  vectorStrategy?: VectorStrategy;
  /**
   * The profile's declared lock-statement spelling — see
   * `GraphBackend.fenceSql`. Absent on a dialect that serializes writers
   * instead of taking a lock (SQLite).
   */
  fenceSql?: FenceSql | undefined;
}>;

/** The members every dialect's operation backend carries inline rather than from a member group. */
export type EngineInlineMembers = Pick<
  InternalOperationBackend,
  | "capabilities"
  | "dialect"
  | "tableNames"
  | "fulltextStrategy"
  | "vectorStrategy"
  | "fenceSql"
  | "lockSchemaVersionForWrite"
  | "compileSql"
>;

/**
 * The single owner of the operation backend's inline members, for a root
 * backend and a transaction-scoped one alike.
 */
export function createEngineInlineMembers(
  deps: EngineInlineMembersDeps,
): EngineInlineMembers {
  const {
    lockSchemaVersionForWrite,
    compile,
    capabilities,
    dialect,
    tableNames,
    fulltextStrategy,
    vectorStrategy,
    fenceSql,
  } = deps;
  return {
    capabilities,
    dialect,
    tableNames,
    ...(fulltextStrategy === undefined ? {} : { fulltextStrategy }),
    ...(vectorStrategy === undefined ? {} : { vectorStrategy }),
    ...(fenceSql === undefined ? {} : { fenceSql }),
    lockSchemaVersionForWrite,
    compileSql(
      query: SqlFragment,
    ): Readonly<{ sql: string; params: readonly unknown[] }> {
      return compile(query);
    },
  };
}

/** Every family but `hardDelete`, which each dialect builds with the fulltext members its gate wraps. */
type CoreFamilyGroupName = Exclude<CommonOperationFamilyName, "hardDelete">;

const CORE_FAMILY_GROUP_NAMES = [
  // Keep the public key order. Adoption snapshots commands before installing
  // the gate, so it must not materialize table probes or statement methods.
  "tableProbe",
  "commands",
  "statements",
  "atomic",
  "nodeInsert",
  "edgeInsert",
  "nodeMutation",
  "edgeMutation",
  "read",
  "uniques",
  "schema",
] as const satisfies readonly CoreFamilyGroupName[];

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _coreFamilyGroupsCoverFamilies = Assert<
  Equal<(typeof CORE_FAMILY_GROUP_NAMES)[number], CoreFamilyGroupName>
>;

/** One family's members; a union, so a backend's member type is every family's members together. */
type CoreFamilyMembers = {
  [Name in CoreFamilyGroupName]: CommonOperationFamily<Name>;
}[CoreFamilyGroupName];

type CoreFamilyGroup<Context> = LazyMemberGroup<Context> &
  Readonly<{ build: (context: Context) => CoreFamilyMembers }>;

/**
 * One lazy member group per core family, each building its family from the
 * one set of families `familiesOf` keeps per object. `eagerFamilies` names the
 * families whose key set varies by context.
 */
export function createCoreFamilyGroups<Context>(
  familiesOf: (context: Context) => CommonOperationFamilies,
  eagerFamilies: ReadonlySet<CoreFamilyGroupName>,
): readonly CoreFamilyGroup<Context>[] {
  return CORE_FAMILY_GROUP_NAMES.map((name) => ({
    name,
    factoryOwned: true as const,
    ...(eagerFamilies.has(name) ? { eager: true as const } : {}),
    build: (context: Context) => familiesOf(context)[name](),
  }));
}
