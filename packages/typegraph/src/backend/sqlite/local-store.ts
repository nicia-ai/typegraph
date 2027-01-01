/**
 * Batteries-included local SQLite Store for strict TypeScript consumers.
 *
 * This entrypoint owns the connection and intentionally exposes the portable
 * TypeGraph Store surface rather than the adapter-native Drizzle handle.
 */
import { type GraphDef } from "../../core/define-graph";
import { TypeGraphError } from "../../errors";
import { importGraph, summarizeImportErrors } from "../../interchange/import";
import { parseInterchangeOptions } from "../../interchange/options";
import {
  ConflictStrategySchema,
  GraphDataSchema,
  type ImportOptions,
  ImportOptionsSchema,
} from "../../interchange/types";
import { type SchemaManagerOptions } from "../../schema/manager";
import {
  type HistoryStore,
  type RecordedReadStore,
  type Store,
} from "../../store/store";
import {
  type HistoryStoreOptions,
  type LiveStoreOptions,
  type RecordedReadStoreOptions,
  type StoreOptions,
  type UnboundLiveStoreOptions,
} from "../../store/types";
import { loadDrizzleBackedModule } from "../missing-peer-ledger";
import {
  type BundledBackendCapabilityOverrides,
  closeAfterFailure,
} from "../types";
export type { BundledBackendCapabilityOverrides } from "../types";
import { type FulltextStrategy } from "../../query/dialect/fulltext-strategy";
import {
  type LocalSqliteOpenMode,
  type LocalSqlitePragmaOptions,
} from "./local-options";

export type { GraphIdentityConfig } from "../../core/define-graph";
export type {
  IdentityAssertion,
  IdentityAssertionId,
  IdentityAssertionResult,
  IdentityFacade,
  IdentityNode,
  IdentityNodeRefInput,
  IdentityPair,
  IdentityReadFacade,
  IdentityRelation,
  IdentityWriteSummary,
} from "../../identity";
export type {
  ContributionDiagnostic,
  ContributionDiagnosticState,
  ContributionRepairEntry,
  ContributionRepairResult,
} from "../types";
export {
  DEFAULT_LOCAL_SQLITE_PRAGMAS,
  type LocalSqliteJournalMode,
  type LocalSqliteOpenMode,
  type LocalSqlitePragmaOptions,
  type LocalSqliteSynchronousMode,
} from "./local-options";

export type LocalSqliteStoreOptions<
  TStoreOptions extends StoreOptions = StoreOptions,
> = Readonly<{
  /** SQLite file path. Defaults to an in-memory database. */
  path?: string;
  /**
   * Defaults to `"create"`. Use `"existing"` to require an existing database
   * file, or `"read-only"` to read one without writing to it. Read-only mode
   * verifies the schema instead of migrating it, so it refuses
   * `schemaManagement`, and the `journalMode`, `synchronous` and
   * `walAutocheckpointPages` pragmas.
   */
  openMode?: LocalSqliteOpenMode;
  /** Connection pragmas applied when the owned database is opened. */
  pragmas?: LocalSqlitePragmaOptions | false;
  /** Optional backend capability overrides, primarily for controlled hosts. */
  capabilities?: BundledBackendCapabilityOverrides;
  /**
   * Override the fulltext strategy. Defaults to `fts5Strategy` (SQLite's
   * built-in FTS5 virtual table). Pass `false` to disable fulltext support
   * entirely — the backend then advertises no `capabilities.fulltext` and
   * omits the fulltext CRUD/search methods, and the managed installation
   * never creates the fulltext table. Forwarded to both the installation
   * DDL and `createSqliteBackend`.
   */
  fulltext?: FulltextStrategy | false;
  /** Store behavior, including hooks, history, and custom table names. */
  store?: TStoreOptions;
  /**
   * Schema initialization and migration policy. `schema` is excluded here:
   * the effective SqlSchema has exactly one source — `store.schema` — which
   * this constructor also uses to provision the physical tables, so a
   * second schema could name tables that were never created.
   */
  schemaManagement?: Omit<SchemaManagerOptions, "schema">;
}>;

/** Creates, provisions, and returns a full typed local SQLite Store. */
export function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options?: LocalSqliteStoreOptions<UnboundLiveStoreOptions>,
): Promise<Store<G>>;
export function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions<HistoryStoreOptions> &
    Readonly<{ store: HistoryStoreOptions }>,
): Promise<HistoryStore<G>>;
export function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions<RecordedReadStoreOptions> &
    Readonly<{ store: RecordedReadStoreOptions }>,
): Promise<RecordedReadStore<G>>;
export function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions<LiveStoreOptions>,
): Promise<Store<G> | RecordedReadStore<G>>;
export function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions,
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>>;
export async function createLocalSqliteStore<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions = {},
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>> {
  const impl = await loadDrizzleBackedModule(
    "./sqlite/local",
    () => import("./local-store-impl"),
  );
  return impl.createLocalSqliteStoreImpl(graph, options);
}

/** Import options for a complete snapshot. */
export type LocalSqliteInterchangeOptions = Partial<
  Omit<ImportOptions, "onStreamChunkError">
>;

const LOCAL_SQLITE_INTERCHANGE_OPTIONS_SCHEMA = ImportOptionsSchema.omit({
  onStreamChunkError: true,
}).extend({ onConflict: ConflictStrategySchema.default("error") });

/**
 * Validates decoded interchange data and imports it into a fresh in-memory
 * SQLite store. The caller owns the returned store and must call `close()`.
 *
 * Defaults to `onConflict: "error"`. Any reported row errors reject with a
 * {@link TypeGraphError} whose code is `LOCAL_SQLITE_INTERCHANGE_IMPORT_FAILED`
 * and whose `details.errors` holds the import diagnostics. Any import failure
 * closes the store before the rejection reaches the caller.
 */
export async function openLocalSqliteStoreFromInterchange<G extends GraphDef>(
  graph: G,
  data: unknown,
  options?: LocalSqliteInterchangeOptions,
): Promise<Store<G>> {
  const validated = GraphDataSchema.parse(data);
  const importOptions = parseInterchangeOptions(
    "openLocalSqliteStoreFromInterchange",
    LOCAL_SQLITE_INTERCHANGE_OPTIONS_SCHEMA,
    options ?? {},
  );
  const store = await createLocalSqliteStore(graph);
  try {
    const result = await importGraph(store, validated, importOptions);
    if (!result.success) {
      throw new TypeGraphError(
        `Could not load the graph snapshot. ${summarizeImportErrors(result.errors)}`,
        "LOCAL_SQLITE_INTERCHANGE_IMPORT_FAILED",
        { category: "user", details: { errors: result.errors } },
      );
    }
    return store;
  } catch (error) {
    return closeAfterFailure(store, error);
  }
}
