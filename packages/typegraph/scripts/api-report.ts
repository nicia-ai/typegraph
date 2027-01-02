import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  Extractor,
  ExtractorConfig,
  ExtractorLogLevel,
  ExtractorMessageId,
} from "@microsoft/api-extractor";

import { reportNameForExport } from "./api-report-names";

type PackageExport = Readonly<{ types: string }>;
type PackageManifest = Readonly<{
  exports: Readonly<Record<string, PackageExport>>;
}>;

const PACKAGE_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const PACKAGE_JSON_PATH = path.join(PACKAGE_FOLDER, "package.json");
const EXTRACTOR_CONFIG_PATH = path.join(PACKAGE_FOLDER, "api-extractor.json");
const REPORT_FOLDER = path.join(PACKAGE_FOLDER, "etc");
const VERIFY_REPORT_FOLDER = path.join(
  PACKAGE_FOLDER,
  "node_modules/.cache/typegraph-api-report/verify",
);
const DIAGNOSTIC_APPENDIX_MARKER =
  "\n// Warnings were encountered during analysis:\n";

type ForgottenExportDebt = Readonly<{ count: number; sha256: string }>;

const EMPTY_FORGOTTEN_EXPORT_DEBT: ForgottenExportDebt = {
  count: 0,
  sha256: createHash("sha256").update("").digest("hex"),
};

/**
 * Exact fingerprints of forgotten-export debt. The backend authoring
 * entrypoint holds near-zero debt and a new entrypoint defaults to zero; the
 * five root-export-diet entrypoints (`./store`, `./query`, `./errors`,
 * `./identity`, `./maintenance`) are registered at their measured debt
 * instead. A changed symbol set fails verification even when its count is
 * unchanged, while API report diffs continue to show the declaration change.
 *
 * `recursiveTraversal` batch (WS5 B1): the six member-bearing entrypoints
 * that never named `RecursiveTraversalVerdict` / `RecursiveTraversalCapability`
 * directly (`./graph-merge`, `./interchange`, `./profiler`, `./provenance`,
 * `./sqlite/local`, `./postgres/pglite`) each gained exactly those two as
 * forgotten exports (+2 apiece) — the `RECURSIVE_TRAVERSAL_VERDICT` brand
 * itself does NOT register as a forgotten export, matching the
 * `RECORDED_INSTANT_BRAND` precedent in `etc/typegraph-backend.api.md`
 * (present there, pre-existing, contributing zero debt): a `unique symbol`
 * used only as a computed brand key never triggers API Extractor's
 * ae-forgotten-export diagnostic. `.` gained nothing (both types are
 * directly exported there). `./schema` and the five `./adapters/drizzle/*`
 * entrypoints each gained exactly `RecursiveTraversalCapability` (+1 — they
 * never see the verdict type). `./backend` is the one entry that moved for a
 * DIFFERENT reason than the capability types: `recursiveTraversalUnsupportedError`
 * declares `ConfigurationError` as its return type, which `./backend` does not
 * otherwise export, so `ConfigurationError` and its own shape
 * (`TypeGraphError`, `TypeGraphErrorOptions`, `ErrorCategory`) all became
 * newly forgotten there (+4) — a real, unpredicted category, reported as a
 * spec-vs-measurement conflict in the batch's implementation notes rather
 * than silently exported around, since doing so would be exactly the
 * "export machinery invented to avoid it" this ledger's discipline forbids.
 *
 * Capability bundle pilot batch (WS5 B6): `./backend` moved again, +4
 * (6 → 10). `src/backend/index.ts` re-exports the pilot registry, resolver
 * and accessor barrel (`src/backend/capabilities/index.ts`). Three of the
 * four are unexported HELPER type aliases in `capabilities/bind.ts`
 * (`UniqueSidecarBatchExtraMember`, `BatchPointReadExtraMember`,
 * `ContributionHealthExtraMember`) that name a graduated bundle's extra
 * members for its bundle-wide accessor's parameter/return types
 * (`uniqueSidecarBatchMembers`, `batchPointReadMembers`,
 * `contributionHealthMembers`) — deliberately private, since exporting them
 * would publish a per-bundle type with no cross-bundle meaning for a shape
 * every consumer already reaches through `ExtraMember<typeof BUNDLE, …>`.
 * The fourth, `CapabilityBundleCommon`, is `bundle-registry.ts`'s
 * intersection member shared by `GatedBundleDefinition` and
 * `GraduatedBundleDefinition` — named in the design's own sketch without an
 * `export` keyword, so its debt is the design's intent, not an oversight.
 * No other entrypoint moved: the barrel's other exports (`resolveBundle`,
 * `bindCore`, `bindExtra`, the six registry constants, the six verdict/
 * member accessors) are either concrete values or types every caller needs
 * named directly, so API Extractor never needed to invent a name for them.
 *
 * Pilot rewiring batch (WS5 B8): seven entrypoints moved, +20 apiece
 * (`.`, `./interchange`, `./profiler`, `./graph-merge`, `./provenance`,
 * `./sqlite/local`, `./postgres/pglite`) — every entrypoint whose public type
 * graph reaches `Store`/`HistoryStore`'s `[STORE_RUNTIME]` property. B8 adds
 * `StoreRuntime.uniqueSidecarBatch: BundleVerdictOf<typeof UNIQUE_SIDECAR_BATCH>`
 * (`store/runtime-port.ts`) so `provenance/index.ts`'s fact close/reopen path
 * can build a `NodeClaimContext` from the store's already-resolved verdict
 * instead of re-minting one — the same reason `StoreRuntime.backend` is
 * exposed there rather than reconstructed, and the T13(c) one-owner ratchet's
 * reason `provenance/index.ts` has no `uniqueSidecarBatchVerdict` minting
 * site of its own. The one new field's full type graph (`GraduatedBundleVerdict`,
 * `ExtraVerdicts`, `ExtraVerdict`, `SpecOf`, `CapabilityExtraSpec`, and the
 * `uniqueSidecarBatch` extra-member type helpers) becomes newly reachable —
 * and, being reachable through an `@internal`, non-enumerable symbol property
 * that was already present before B8 (`StoreRuntime.backend` etc.), this is
 * the established cost of that existing pattern, not a new one. `./backend`
 * is unaffected: `bindExtraIfReachable` and `missingRequiredExtras` are named
 * exports every caller reaches directly, so neither needed a forgotten name.
 *
 * Write-fence batch (WS5 B10, historical — `pessimisticLocks` and
 * `PessimisticLockCapabilities` were later deleted outright; see the removal
 * batch note after "Declared write-fence surface (#622)" below for the
 * current state): the same 14 entrypoints B1's
 * `recursiveTraversal` batch moved (every entrypoint rendering
 * `BackendCapabilities` unexported, plus `.` and `./backend`, which export it
 * directly) each move by exactly +1, but the ADDED SYMBOL is not the same
 * name everywhere — measured, not assumed:
 *
 * - 13 of the 14 (`.`, `./interchange`, `./profiler`, `./schema`,
 *   `./graph-merge`, `./provenance`, `./sqlite/local`, `./postgres/pglite`,
 *   and the five `./adapters/drizzle/*` entrypoints) gain
 *   `PessimisticLockCapabilities` (`src/backend/capabilities/write-fence.ts`)
 *   — the same shape `RecursiveTraversalCapability` took in B1, since
 *   `BackendCapabilities` is rendered unexported at all of them and none
 *   re-exports the write-fence functions that would make `WriteFenceTarget`
 *   reachable there too.
 * - `./backend` gains `WriteFenceTarget` instead, NOT
 *   `PessimisticLockCapabilities`: that type IS directly exported at
 *   `./backend` (this batch's barrel work), so it never needs a forgotten
 *   name there, but `resolveWriteFencePlan`'s parameter type
 *   (`WriteFenceTarget`, deliberately unexported per §6 of the batch spec —
 *   `resolveWriteFencePlan`'s own parameter type losing the design's
 *   `unique symbol` member is what keeps it structural) has no other name to
 *   go by.
 *
 * `WriteFencePlan` itself does NOT add to the debt anywhere: every one of its
 * 10 `resolveWriteFencePlan`/`requireWriteFence` call sites either reaches
 * `src/backend/index.ts`'s own barrel, which names the type directly
 * (mirroring `RecursiveTraversalVerdict`'s treatment at that same barrel), or
 * does not reach a rendered public signature at all. The first-party mark
 * (`markFirstPartyFactory`/`carryFirstPartyFactoryMark`), the two refusal
 * constructors, and `pessimisticLockDeclarationLine` (since deleted along
 * with the capability it printed, not merely left unexported) were
 * deliberately not exported anywhere, so none of them ever registered as a
 * forgotten export either. Delta table (old → new, all +1): `.` 352→353, `./backend` 10→11,
 * `./interchange` 604→605, `./profiler` 606→607, `./schema` 223→224,
 * `./graph-merge` 618→619, `./provenance` 612→613, `./sqlite/local` 608→609,
 * `./postgres/pglite` 608→609, `./adapters/drizzle/sqlite` 203→204,
 * `./adapters/drizzle/postgres` 202→203, `./adapters/drizzle/postgres/pglite`
 * 206→207, `./adapters/drizzle/sqlite/local` 206→207,
 * `./adapters/drizzle/sqlite/libsql` 206→207. Gate: every added symbol at
 * every entrypoint is `PessimisticLockCapabilities` OR (at `./backend` only)
 * `WriteFenceTarget`, nothing else, no entrypoint's debt DECREASED, and no
 * 15th entrypoint moved.
 *
 * Recorded-time DDL batch (#520): the 13 entrypoints that render
 * `GraphBackend` without directly exporting its newly referenced public types
 * each gain `RecordedRelationDdl` and `RecordedTableNames` (+2). `./backend`
 * exports both names directly, so its forgotten-export debt is unchanged.
 *
 * Durable graph templates (#532): the 14 entrypoints whose public type graph
 * reaches `GraphBackend` each gain `GraphTemplateRow` (+1). `./schema` gains
 * `ReconciledSchema` as well through the new template facade (+2 total).
 *
 * Fused schema-fence inserts (#533): the optional backend members add one
 * private parameter/result shape at `.` and `./backend`, and two at each of
 * the 12 entrypoints that render the full backend without those names (+1/+2
 * respectively). These are the measured API Extractor deltas from the
 * first-party fused insert contracts; no additional entrypoint moved.
 * #533 then widened the transaction schema-fence facet with the fused
 * schema-plus-graph lock member, adding one measured symbol to the 12
 * entrypoints which render that facet.
 *
 * Generated-node projection fusion (#533): replacing the two fulltext-only
 * members with the semantic `commands` port makes
 * `ManagedNodeCreateMode`, `ManagedNodeCreatePlan`, and `NodeInsertProjection` reachable
 * through the 12 entrypoints which render `GraphBackend` without exporting
 * those backend-authoring types directly (+3 each). `.` and `./backend`
 * export all three names, so their forgotten-export debt is unchanged.
 * Extending that plan with `NodeInsertClaim` adds that one name to the same
 * 12 rendering entrypoints (+1 each); `.` and `./backend` export it directly.
 * Making each claim's database verdict explicit adds
 * `NodeInsertClaimVerdict` to those same 12 entrypoints (+1 each); the root and
 * backend barrels export the name directly and therefore add no debt.
 *
 * Compiled edge creates: replacing the three specialized edge hooks with the
 * semantic `commands` port makes its command and result unions reachable
 * through the same backend-rendering entrypoints. The root and backend barrels
 * export those names directly. The final command contract keeps only session
 * and coordination evidence; removing the inert atomicity, authority, and
 * result-cache aliases reduces forgotten-export debt by three at each of the
 * 12 rendering entrypoints.
 * Carrying the effective transaction isolation in the command coordination
 * evidence adds `GraphCommandIsolation` to those same 12 rendering
 * entrypoints (+1 each). The root and backend barrels export it directly.
 *
 * Durable edge match identities: persisting the canonical identity pair on
 * `EdgeRow` and `InsertEdgeParams` makes `EdgeMatchIdentityStorage` reachable
 * through all 14 backend-rendering entrypoints (+1 each). The eight
 * store-facing entrypoints (`./interchange`, `./profiler`, `./schema`,
 * `./graph-merge`, `./provenance`, `./sqlite/local`, `./postgres/pglite`, and
 * the root store graph) also render the new durable branch of
 * `EdgeConvergenceMatch`; the root exports that name directly, while the
 * other seven gain it as forgotten-export debt (+1 each). The backend and
 * Drizzle adapter barrels already export `EdgeConvergenceMatch`, so their
 * only added forgotten name is `EdgeMatchIdentityStorage`.
 *
 * Durable edge batches and explicit schema row scopes: the root and backend
 * barrels export `DurableEdgeBatchMembers` directly. The other 12 entrypoints
 * that render `GraphBackend` gain that name plus the three schema-commit names
 * exposed by replacing the old inline probe/result shapes:
 * `SchemaKindEmptinessProbe`, `PopulatedSchemaKind`, and
 * `CommitSchemaVersionIfKindsEmptyResult` (+4 each).
 *
 * TypeGraph 0.54 clean-surface batch: schema annotations, store analysis,
 * runtime kind tokens, candidate-write planning, and the dedicated guarded
 * update port widen the type graph rendered by Store- and Backend-bearing
 * entrypoints. The entrypoint-specific counts and fingerprints below are the
 * measured API Extractor result after exporting the intended public contracts;
 * `./core` and the Drizzle indexes entrypoint are unchanged.
 *
 * `./adapters/drizzle/engine`: `SqlEngineProfile` and `EngineAssemblyContext`
 * name the internal backend vocabulary — command ports, row shapes,
 * capability records, the `Create*MembersDeps` shapes behind the six
 * `*Runtime` head types, `WriteFenceTarget`, `InternalOperationBackend` —
 * that this entrypoint deliberately does not republish, so nearly all of it
 * surfaces as forgotten-export debt rather than a direct export, in family
 * with the other adapter entrypoints.
 *
 * Fence-plan spelling: `GraphBackend` gaining an optional `fenceSql: FenceSql`
 * member makes `FenceSql` newly reachable through the same 14 entrypoints the
 * write-fence batch above already moved for `PessimisticLockCapabilities`
 * (a symbol later deleted outright — see the removal batch note after
 * "Declared write-fence surface (#622)" below; named here only to identify
 * which 14 entrypoints share this type graph)
 * (every entrypoint whose public type graph renders `GraphBackend` /
 * `BackendIdentity` without directly exporting it), each +1: `.`,
 * `./interchange`, `./profiler`, `./schema`, `./graph-merge`, `./provenance`,
 * `./sqlite/local`, `./postgres/pglite`, and the five `./adapters/drizzle/*`
 * entrypoints. `./backend` is unaffected: it exports `FenceSql` directly.
 *
 * Graph-template statement builder split: `CreateGraphTemplateMembersDeps`
 * drops its `dialect` field and gains `instantiateStatement`, a profile-owned
 * builder keyed on the params shape the two statement builders in
 * `graph-template-sql.ts` already took. That params type,
 * `InstantiateGraphTemplateSqlParams`, is newly reachable through
 * `./adapters/drizzle/engine`'s already-unexported `Create*MembersDeps`
 * family — the one entrypoint that renders this internal vocabulary at all
 * — for +1.
 *
 * Catalog probe bag: `GraphBackend` gaining an optional `catalog:
 * BackendCatalogProbes` member makes six names newly reachable —
 * `BackendCatalogProbes` itself, `CatalogBackend` (the facet `TransactionBackend`
 * composes it through), `CatalogColumn`, `CatalogIndexBehavior`, `IndexState`,
 * and `NormalizedColumnKind` — at every entrypoint whose public type graph
 * renders `GraphBackend`/`TransactionBackend` without directly exporting them:
 * `.`, `./interchange`, `./profiler`, `./schema`, `./graph-merge`,
 * `./provenance`, `./sqlite/local`, `./postgres/pglite`,
 * `./adapters/drizzle/engine`, and the four remaining `./adapters/drizzle/*`
 * entrypoints (+6 each). `./backend` directly exports all six names alongside
 * the rest of the backend-authoring vocabulary, so its debt is unchanged.
 *
 * The catalog bag's bulk table-existence member, `tablesExist`, adds a
 * seventh name — `TableState` — newly reachable at the same fourteen
 * entrypoints (+1 each, on top of the six above). `./backend` again exports
 * it directly, so its debt stays unchanged.
 *
 * Builder export batch: exporting `buildPostgresEngineProfile` and
 * `buildSqliteEngineProfile` from `./adapters/drizzle/engine` — previously
 * reachable only through `createPostgresBackend`/`createSqliteBackend` in
 * the released `./adapters/drizzle/postgres` / `./adapters/drizzle/sqlite`
 * entrypoints, which export each builder's own options and table types
 * directly — makes their full parameter and return type graph newly
 * reachable and unexported HERE: the two dialect-database aliases each
 * function's `db` parameter needs (`AnyPgDatabase`, `AnyPgTransaction`,
 * `AnySqliteDatabase`), each `options` parameter type
 * (`PostgresBackendOptions` / `SqliteBackendOptions`) and everything its
 * `tables` field reaches (`PostgresTables`/`SqliteTables`,
 * `CreatePostgresTablesOptions`/`CreateSqliteTablesOptions`,
 * `PostgresTableNames`/`SqliteTableNames`), plus
 * `BundledBackendCapabilityOverrides`, `SqliteTransactionMode`,
 * `SerializedResourceDeclaration`, `GraphIdentityConfig`, and the
 * contribution-diagnostic shapes each options type's `capabilities`/
 * `contributionRepair` fields reach. `PostgresTables`/`SqliteTables` are
 * inferred from the anonymous Drizzle table-builder return type of
 * `createPostgresTables`/`createSqliteTables` rather than a named export, so
 * API Extractor inlines the full column-builder shape for every column of
 * every bundled table — the bulk of this batch's line count. No other
 * entrypoint moved.
 *
 * `deriveEngineProfile` batch: exporting `deriveEngineProfile`,
 * `DerivableEngineProfileKey`, `DerivableEngineProfileOverrides`,
 * `DERIVABLE_ENGINE_PROFILE_KEYS`, and `BackendResourceAudit` from
 * `./adapters/drizzle/engine` reaches no vocabulary this entrypoint's type
 * graph did not already render as forgotten-export debt (`SqlEngineProfile`,
 * `FenceSql`, and `BackendResourceAudit` itself were already reachable
 * through the builders' own return types) — except `BackendResourceAudit`
 * moving from forgotten to directly exported, which reduces this
 * entrypoint's debt count by exactly the one name (−1). No other entrypoint
 * moved.
 *
 * Opaque assembly batch: replacing `SqlEngineProfile.buildOperations` /
 * `.lateMembers` with one opaque `assembly: EngineAssembly<TTx>` field
 * removes `EngineAssemblyContext`, `EngineOperationsContext`,
 * `EngineLateMembers`, and everything reachable only through them
 * (`InternalOperationBackend`, `ContributionMaterializer`, and one of the
 * two prior occurrences of `WriteFenceTarget`) from this entrypoint's type
 * graph. `WriteFenceTarget` itself does not disappear: `ContributionRuntime`
 * still reaches it through `CreateContributionMembersDeps.fenceTarget`, an
 * already-unexported field this batch does not touch. 347 → 320 (−27). No
 * other entrypoint moved.
 *
 * Canonical fence-statement spelling: `FenceSql` shrinks to its two
 * author-supplied expressions plus `lockTables`; the new `FenceStatements`
 * type (`FenceSql` intersected with the three derived standalone-statement
 * forms `resolveWriteFencePlan`'s `lock` arm now carries as `sql`, in place
 * of the bare `FenceSql` it carried before) is newly reachable only through
 * `WriteFencePlan`, which only `./backend` renders anywhere in its type
 * graph (+1: `FenceStatements`, 16 → 17). The 14 entrypoints the fence-plan
 * spelling batch above moved reach `FenceSql` through `GraphBackend
 * .fenceSql` instead, a field whose type is unchanged by this shrink, so
 * none of them render `WriteFencePlan`/`FenceStatements` and none move here.
 *
 * Declared write-fence surface (#622): `BackendCapabilities.writeFence?:
 * WriteFenceDeclaration` joins the capability bag as the mechanism/drain
 * declaration the deprecated `pessimisticLocks` maps onto.
 * `WriteFenceDeclaration` is exported directly from `./backend` (this
 * batch's barrel work), so that entrypoint's own debt is unchanged. Every
 * other entrypoint whose public type graph renders `BackendCapabilities`
 * without directly exporting `WriteFenceDeclaration` gains it as a forgotten
 * export (+1): the same 13 entrypoints the write-fence batch above moved for
 * `PessimisticLockCapabilities` (`.`, `./interchange`, `./profiler`,
 * `./schema`, `./graph-merge`, `./provenance`, `./sqlite/local`,
 * `./postgres/pglite`, and the five `./adapters/drizzle/*` sub-entrypoints
 * other than `./adapters/drizzle/engine`), plus `./adapters/drizzle/engine`
 * itself for the first time in this family — the builder-export batch above
 * made `SqlEngineProfile.declaredCapabilities: BackendCapabilities` reachable
 * there through the two builders it exported, so it now renders
 * `BackendCapabilities` unexported too. 14 entrypoints move, all +1, all for
 * the identical symbol; no entrypoint's debt decreases and no 15th
 * entrypoint moves.
 *
 * `pessimisticLocks` removal: `BackendCapabilities.pessimisticLocks`,
 * `PessimisticLockCapabilities`, `writeFenceFromLegacyLocks`, and
 * `pessimisticLockDeclarationLine` are deleted outright — `writeFence` is
 * now the only write-fence declaration. This is a debt DECREASE, the first
 * one this family has had: the 14 entrypoints that rendered
 * `PessimisticLockCapabilities` as a forgotten export (the 13 from the
 * write-fence batch above plus `./adapters/drizzle/engine`, which joined the
 * family in the `#622` batch just above) each lose exactly that one name
 * (−1): `.`, `./interchange`, `./profiler`, `./schema`, `./graph-merge`,
 * `./provenance`, `./sqlite/local`, `./postgres/pglite`, the five
 * `./adapters/drizzle/*` sub-entrypoints, and `./adapters/drizzle/engine`.
 * `./backend` loses a different name (−1): `UnfencedReason` — a forgotten
 * export there since the `WriteFencePlan`/`resolveWriteFencePlan` batch
 * above added the `unfenced` arm's `reason` field — is deleted along with
 * that field now that `undeclared` is the only way to reach `unfenced`.
 * `PessimisticLockCapabilities`, exported directly at `./backend`, also
 * disappears from that entrypoint's surface, but a direct export is not
 * forgotten-export debt, so it does not move this count. Delta table (old →
 * new, all −1): `.` 389→388, `./backend` 17→16, `./interchange` 702→701,
 * `./profiler` 704→703, `./schema` 272→271, `./graph-merge` 719→718,
 * `./provenance` 710→709, `./sqlite/local` 706→705, `./postgres/pglite`
 * 706→705, `./adapters/drizzle/sqlite` 248→247, `./adapters/drizzle/postgres`
 * 247→246, `./adapters/drizzle/postgres/pglite` 251→250,
 * `./adapters/drizzle/sqlite/local` 251→250,
 * `./adapters/drizzle/sqlite/libsql` 251→250, `./adapters/drizzle/engine`
 * 321→320. Gate: every entrypoint's debt DECREASED by exactly 1, the removed
 * symbol is `PessimisticLockCapabilities` everywhere except `./backend`
 * (`UnfencedReason`), and exactly 15 entrypoints moved.
 */
// Dynamic pinned edge lookup adds DynamicStoreViewEdgeCollection to the six
// non-root Store-bearing entrypoints. Removing that single name reproduces each
// previous fingerprint; the root exports the type directly and is unchanged.
// Generic traversal inference adds only ArrayNodeKinds and EdgeTargetKinds to
// the seven Store-bearing entrypoints. Removing those names reproduces each
// preceding fingerprint; these helpers are not new package entrypoint exports.
// `store.transaction`/`transactionWithReceipt` replacing their `options`
// parameter's type with the new `StoreTransactionOptions` adds exactly that
// one name (+1 apiece) to the six Store-bearing entrypoints that were not
// already at the root (`./graph-merge`, `./interchange`, `./postgres/pglite`,
// `./profiler`, `./provenance`, `./sqlite/local`); `.` exports the type
// directly, so its own debt is unchanged.
// `CreateGraphTemplateMembersDeps` gaining `fencePlan: WriteFencePlan` (the
// PostgreSQL binding's `instantiateStatement` reads it to decide whether the
// fused CTE's advisory lock is still sound) makes `WriteFencePlan` and its
// `sql: FenceStatements` member newly reachable at `./adapters/drizzle/engine`,
// the only entrypoint that names `CreateGraphTemplateMembersDeps` at all —
// exported directly there instead of booked as debt, so a profile author
// implementing `instantiateStatement` can name the dep's own type; no count
// changes anywhere.
//
// `Store.workingCopyOptions` batch: the new getter's return type,
// `WorkingCopyOptions` (`Omit<LiveStoreOptions, "history" | "revisionTracking">`),
// is exported directly at the root (`.`, unaffected) but is new debt
// everywhere else `Store`'s full member surface renders. Measured, not
// assumed — the added symbol set is not the same everywhere:
// - `./sqlite/local` and `./postgres/pglite` (705→706 apiece) gain only
//   `WorkingCopyOptions` itself: both already directly export `StoreHooks`
//   and its constituent hook-context types through their own backend
//   options, so nothing else it reaches needs a forgotten name.
// - `./graph-merge`, `./interchange`, `./profiler`, and `./provenance`
//   (718→726, 701→709, 703→711, 709→717 respectively, +8 apiece) gain
//   `WorkingCopyOptions` plus everything the `Omit` renders inline once
//   `LiveStoreOptions` is not itself directly exported there:
//   `LiveStoreOptions`, `BaseStoreOptions`, `StoreHooks`, `HookContext`,
//   `OperationHookContext`, `QueryHookContext`, and
//   `BulkOperationHookContext`. Gate: every added symbol at every moved
//   entrypoint is one of those eight names, no entrypoint's debt decreased,
//   and no other entrypoint moved.
//
// Ontology change classification batch: the fourth
// constraint-fence-audit family (`edgeEndpointAssignability`) adds
// `EdgeEndpointAllowance` and `MisassignedEdgeEndpointRow` to
// `src/backend/types.ts`'s `ReadConstraintFenceViolationsParams` /
// `ConstraintFenceViolationRows`, and the new `MigrationErrorDetails`
// `"ontology-tightening-violated"` member carries `changes: readonly
// OntologyChange[]` (whose own `probes?: readonly OntologyDataProbe[]` names
// the new `OntologyDataProbe` union and its `UniquenessComponentProbeGroup`
// member). `OntologyChange` itself was ALREADY forgotten-export debt
// everywhere it renders (pre-existing, via `SchemaDiff.ontology`) and so is
// NOT part of this batch's delta — only the four truly new names are.
// Measured, not assumed:
// - `./schema` (271→273, +2) and the six `./adapters/drizzle/*` sub-entrypoints
//   plus `./adapters/drizzle/engine` (each +2: `./adapters/drizzle/sqlite`
//   247→249, `./adapters/drizzle/postgres` 246→248,
//   `./adapters/drizzle/postgres/pglite` 250→252,
//   `./adapters/drizzle/sqlite/local` 250→252,
//   `./adapters/drizzle/sqlite/libsql` 250→252, `./adapters/drizzle/engine`
//   320→322) gain only `EdgeEndpointAllowance` and `MisassignedEdgeEndpointRow`:
//   `./schema` exports `OntologyChange` / `OntologyDataProbe` /
//   `UniquenessComponentProbeGroup` directly (`classifyOntologyChanges`,
//   `ontologyTighteningProbes`), so nothing else the new
//   `MigrationErrorDetails` member or the fourth audit family reaches needs a
//   forgotten name there or at the backend-adapter entrypoints, which never
//   name `OntologyChange` at all.
// - The six `Store`-bearing entrypoints that do not export
//   `classifyOntologyChanges` (`./interchange` 709→713, `./profiler`
//   711→715, `./graph-merge` 726→730, `./provenance` 717→721, `./sqlite/local`
//   706→710, `./postgres/pglite` 706→710) each gain all four:
//   `EdgeEndpointAllowance`, `MisassignedEdgeEndpointRow`, `OntologyDataProbe`,
//   and `UniquenessComponentProbeGroup` (+4 apiece). `./backend`,
//   `./adapters/drizzle/indexes`, `./core`, `./graph-extension`, and
//   `./indexes` are unaffected: `./backend` exports `EdgeEndpointAllowance`
//   and `MisassignedEdgeEndpointRow` directly, and the other four never reach
//   `MigrationErrorDetails`, `ReadConstraintFenceViolationsParams`, or
//   `ConstraintFenceViolationRows` at all.
// - `.` (the package root) is the one Store-bearing entrypoint that does NOT
//   gain any of the four: `src/index.ts` exports `EdgeEndpointAllowance` and
//   `MisassignedEdgeEndpointRow` directly (alongside `ConstraintFenceViolation`)
//   and `OntologyDataProbe` / `UniquenessComponentProbeGroup` directly
//   (alongside the schema-reads block), so a consumer of
//   `"@nicia-ai/typegraph"` alone can name every field of a narrowed
//   `ConstraintFenceViolation` or `MigrationErrorDetails` without a subpath
//   import. IN THIS BATCH's OWN commit, its debt therefore stayed at the
//   pre-batch baseline (388), not 388→392 — the edge acyclicity batch below moves `.` on top
//   of that baseline instead. Gate (this batch's own commit): every added symbol
//   at every OTHER moved entrypoint is one of the four names above (never
//   `OntologyChange` itself, which is pre-existing debt everywhere including
//   `.`), `.` is the one entrypoint this batch leaves unchanged, no OTHER
//   entrypoint's debt decreased, and exactly 13 entrypoints moved in this
//   commit (a later batch moves more — see below).
//
// Edge acyclicity batch: the store's
// `assertEdgeRelationsAcyclic` / `readEdgeAcyclicityViolations` add a fifth
// `ConstraintFenceViolation` member (`src/store/claims/verify.ts`),
// `EdgeAcyclicityViolation` (`src/store/acyclicity.ts`) — internal, exported
// by name at NO entrypoint, unlike the classification batch's `EdgeEndpointAllowance` /
// `MisassignedEdgeEndpointRow`. A consumer narrowing `ConstraintFenceViolation`
// to `{ family: "edgeAcyclicity" }` can therefore never import its shape by
// name from any subpath, including `.` itself. Measured, not assumed: every
// one of the classification batch's SEVEN `ConstraintFenceViolation`-reaching entrypoints gains
// exactly this one name, +1 apiece, on top of that batch's baseline —
// `.` (388→389), `./graph-merge` (730→731), `./interchange` (713→714),
// `./postgres/pglite` (710→711), `./profiler` (715→716), `./provenance`
// (721→722), and `./sqlite/local` (710→711). No other entrypoint moves:
// `./schema`, the six `./adapters/drizzle/*` sub-entrypoints, `./backend`,
// `./core`, `./graph-extension`, `./adapters/drizzle/indexes`, and
// `./indexes` never reach `ConstraintFenceViolation` at all. Gate: every
// moved entrypoint gains exactly one name (`EdgeAcyclicityViolation`), `.`
// is no longer exempt the way it was in the classification batch (a batch CAN
// move it — the exemption was about that batch's four names specifically, not a standing
// invariant), no entrypoint's debt decreased, and exactly 7 entrypoints
// moved in THIS commit.
//
// Target-side edge cardinality (issue #610): every entrypoint that reaches
// `GraphBackend`, `ManagedEdgeCreatePlan`, `CardinalityErrorDetails`,
// `MigrationErrorDetails`, or the serialized/introspected edge shapes picks
// up `EdgeCardinalityAxisRef`, `EdgeCardinalityDirection`,
// `ConstrainedCardinality`, `ConstrainedTargetCardinality`, and/or
// `CountEdgesAtEndpointParams` as forgotten exports (the renamed
// `countEdgesFrom` → `countEdgesAtEndpoint` member and its widened claim/audit
// param types). `./core`, `./indexes` and `./adapters/drizzle/indexes` reach
// none of those shapes and are unaffected.
//
// Target-side cardinality review fix: `.` (the package root) now exports
// `EdgeCardinalityAxisRef` and `EdgeCardinalityDirection` directly — the two
// types `EdgeCardinalityDeclaration` (already public from `.`) and
// `CardinalityErrorDetails.direction` (already public from `.`) are built
// from — so a consumer of `"@nicia-ai/typegraph"` alone can name either
// field's type without a subpath import. `.`'s debt therefore DROPS 391→389
// (two names move from forgotten to real exports); every OTHER entrypoint is
// unaffected, since none of them re-exports either name and both remain
// forgotten there exactly as the paragraph above describes.
//
// Transaction-scoped policy delete: `TransactionRuntime` and
// `StoreRuntime` both gain a `deleteNodeWithPolicy` member typed over
// `NodeDeletePolicy` (`store/operations/node-write-pipeline.ts`) so merge
// apply's node delete can bind to the SAME transaction's buffered hook
// runner and attempt instead of a freshly-built Store-scoped context. This
// is exactly the `[STORE_RUNTIME]`-reachable set (`.`, `./graph-merge`,
// `./interchange`, `./profiler`, `./provenance`, `./sqlite/local`,
// `./postgres/pglite`), each +1 for `NodeDeletePolicy` on top of the target-side cardinality baseline: `.` 389→390,
// `./graph-merge` 734→735, `./interchange` 717→718, `./postgres/pglite`
// 714→715, `./profiler` 719→720, `./provenance` 725→726, `./sqlite/local`
// 714→715. No other entrypoint renders `TransactionRuntime`/`StoreRuntime`,
// so no other entrypoint moved.
//
// Composition relation (partOf/hasPart via/partSide): every
// entrypoint that reaches `KindRegistry`, `ExtensionOntologyRelation`, or the
// registry closures picks up `CompositionPartSide` (a `@public` named export)
// and, where the entrypoint also surfaces `RegistryClosures` internals,
// `CompositionPair` / `CompositionRelation` as forgotten exports. `./indexes`
// and `./adapters/drizzle/indexes` never reach the registry and are
// unaffected.
//
// Typed subsumption batch: measured, not assumed — every
// added name below was confirmed against a merge-base build run through this
// same script (a temporary unconditional dump of each entrypoint's forgotten-
// export set, diffed line by line against this batch's set, then reverted).
//
// `.` gains exactly the 13 new declarations this batch introduces, all
// reachable only through `subClassOf`/`equivalentTo`/`sameAs`'s new generic
// signatures, none of them exported directly at the root: `TypedOntologyRelation`,
// `SubClassOfCheck`, `EquivalentToCheck`, `IncompatibleKeys`, `LiteralKeysOf`,
// `StructuralSubtypeMismatch`, `META_EDGE_SUB_CLASS_OF`,
// `META_EDGE_EQUIVALENT_TO`, `META_EDGE_SAME_AS`, `PolymorphicNodeType`,
// `AliasExpansionAxis`, `AliasNodeType`, `SubsumptionAffected` (388 → 401).
//
// The six Store-bearing entrypoints that render `QueryBuilder`/`Store`
// without naming the ontology relation functions themselves (`./interchange`,
// `./profiler`, `./graph-merge`, `./provenance`, `./sqlite/local`,
// `./postgres/pglite`) each gain only the four names reachable through the
// widened `from`/`to`/`fromDynamic`/`toDynamic` overloads and `QueryStart`'s
// new `expansion` field — `AliasExpansionAxis`, `AliasNodeType`,
// `PolymorphicNodeType`, `SubsumptionAffected` (+4 apiece) — never the
// `subClassOf`/`equivalentTo`/`sameAs`-only names above, since none of these
// six re-exports those functions. No other entrypoint moves: `./backend`,
// `./core`, `./schema`, `./graph-extension`, `./indexes`, and the five
// `./adapters/drizzle/*` entrypoints render neither the ontology relation
// functions nor a `QueryBuilder`, so none of this batch's new vocabulary
// becomes reachable there. `./schema` gains `isTypeLevelSubtype` and
// `projectTypeVisible` as DIRECT exports (visible in the api report diff, not
// this ledger), so its forgotten-export debt is unaffected.
//
// Typed subsumption follow-up: `SubsumptionAffected` gained a new private helper,
// `OntologyTypeErased` (whether `G["ontology"]` has lost its `const`-inferred
// tuple shape — see its docblock in `src/query/builder/types.ts`), reachable
// through the exact same seven entrypoints as `SubsumptionAffected` itself
// and no others, for the same reason: `.` (+1: 401 → 402) and the six
// Store-bearing entrypoints above (+1 apiece: `./interchange` 717 → 718,
// `./profiler` 719 → 720, `./graph-merge` 734 → 735, `./provenance`
// 725 → 726, `./sqlite/local` 714 → 715, `./postgres/pglite` 714 → 715).
//
// Identity transition log batch: `StoreRuntime.identityContext()` (added
// earlier in this feature, alongside the transition log's relations and
// `IdentityTableNames`/`SqlTableNames` gaining `identityTransitions` /
// `identityTransitionRetention`) was never reconciled against this ledger —
// `pnpm api-report:update` had not been run since. It returns
// `IdentityServiceContext<G>`, an internal (non-exported) type that itself
// names `PlainNodeRef`; neither is exported directly anywhere, including the
// root. Both become newly reachable, and so newly forgotten-exported, at
// every entrypoint whose full `StoreRuntime` member set renders: `.`
// (388→390), `./interchange` (709→711), `./profiler` (711→713),
// `./graph-merge` (726→728), `./provenance` (717→719), `./sqlite/local`
// (706→708), `./postgres/pglite` (706→708) — +2 apiece, `IdentityServiceContext`
// and `PlainNodeRef` exactly. The `identityTransitions`/`identityTransitionRetention`
// string fields introduce no new symbol names, so they move no entrypoint's
// debt on their own. Gate: every moved entrypoint's delta is exactly +2,
// both added names are `IdentityServiceContext`/`PlainNodeRef`, and no other
// entrypoint moved.
//
// This is internal-convenience debt, not a user-facing requirement:
// `identityContext()`'s two consumers, replay and prune, are plain functions
// over `IdentityServiceContext<G>`. The release batch below evaluates, and
// declines, both ways of retiring these seven +2 entries — see that batch's
// own comment for the reasoning; this one stays permanent, not staged.
//
// `ensureSchema`'s `historyEnabled` extra moved off the public
// `SchemaManagerOptions` onto an unexported `EnsureSchemaInternalOptions`
// that only `ensureSchemaInternal` (imported directly by `store.ts`, never
// re-exported) accepts, so it renders at no entrypoint at all — no ledger
// entry to update for that change.
// `IdentityDecisionProvenance` (+1 on `./interchange`, `./postgres/pglite`,
// `./profiler`, `./provenance` and `./sqlite/local`): the graph-merge identity
// apply threads the governing merge decision through
// `StoreRuntime.applyIdentityMergeAtTarget`, so the runtime port's declared
// parameter type renders at every entrypoint that projects `StoreRuntime`.
// Naming the type on the port is the point — a structurally-inlined copy of the
// decision shape would be a second spelling of "what a governing decision is".
// It is exported from the package barrel and from `src/graph-merge/index.ts`,
// which is what keeps `.` and `./graph-merge` off this list; the five above
// each carry their own narrow barrel that has no business re-exporting an
// identity type, so their entry is the honest cost of naming it on the port.
//
// `./graph-merge` exports the identity types its merge report and plan name
// (`IdentityUnresolvedConflict`, `IdentityDecisionProvenance`,
// `IdentityTransferAssertion`, `IdentityRelation`) deliberately from
// `src/graph-merge/index.ts` rather than leaving them as debt.
//
// Decision: the five `IdentityDecisionProvenance` entries above
// stay PERMANENT debt, not retired. The only retirement this ledger's own
// discipline allows is re-exporting the type from each of those five narrow
// barrels — `./interchange`, `./postgres/pglite`, `./profiler`,
// `./provenance`, `./sqlite/local` — purely to move a count, which is
// exactly the "export machinery invented to avoid debt" this file's header
// forbids and the identical `IdentityServiceContext` / `PlainNodeRef` decision
// two comments below already declined for the same reason. None of those
// five barrels has a type-surface reason of its own to name a merge
// decision's shape.
//
// Release batch, publishing replay and archival restore (this had not been
// run since the `identityContext()` batch above landed either, so `.`'s
// baseline already carried that batch's `IdentityServiceContext` /
// `PlainNodeRef`, unmentioned by name below because this batch changes
// neither count on `.`):
//
// `IdentityFacade` gains `replay` / `transitionsOf`
// (`IdentityReplay`, `IdentityReplayOptions`, `IdentityReplayStep`,
// `IdentityTransition`, `IdentityTransitionCause` in their signatures, all
// exported deliberately from the package barrel), and
// `StoreRuntime` gains the archival-restore port members
// `readIdentityTransitionPageAtTarget` / `importIdentityTransitionsAtTarget`
// (`IdentityTransitionCursor` / `IdentityTransitionTransfer`, internal
// wire-transfer shapes owned by `transition-log.ts`, exported nowhere).
// That is seven names, and every one of them renders at the six
// Store-bearing entrypoints exactly as `IdentityDecisionProvenance` already
// does two comments up — `./interchange`, `./profiler`, `./graph-merge`,
// `./provenance`, `./sqlite/local`, `./postgres/pglite`, +7 apiece — because
// none of those narrow barrels re-exports the five deliberately-public
// names, the same "has no business re-exporting an identity type" reasoning
// that already applies to `IdentityDecisionProvenance` there.
//
// `.` moves only +2: the five deliberately-exported names are exported AT
// `.` itself, so they are not forgotten there — only the two never-exported
// transfer types (`IdentityTransitionCursor`, `IdentityTransitionTransfer`)
// newly render, through the same `StoreRuntime` reachability
// `IdentityServiceContext` / `PlainNodeRef` already established.
//
// Narrowing `identityContext()`'s declared return (the retirement path this
// file's own comment above named as "expected") was evaluated and NOT
// taken: `identityContext()`'s sole consumer, `pruneIdentityTransitionsForContext`,
// hands the context straight to `runIdentityMutation` — the identity
// module's central mutation runner, called from every write site — so
// narrowing the return would cascade into re-typing `runIdentityMutation`
// across the whole module, exactly the kind of internal-semantics change
// this release is scoped not to make. Exporting `IdentityServiceContext` /
// `PlainNodeRef` publicly (this file's other named option) was also
// declined: `pruneIdentityTransitions`'s own public signature (`store:
// Store<G>`, an options bag) never mentions either type, so exporting two
// backend-shaped internal types would add public surface with no caller who
// needs it, purely to move a ledger number. That debt stays as documented,
// unretired.
//
// TransactionBackend gaining LineageBackend batch. `TransactionBackend`
// gained `LineageBackend` (a `Pick<GraphBackend, "lineage">`, mirroring the
// pre-existing `CatalogBackend`) so `tx.lineage` is type-accessible on a
// transaction handle the same way `tx.catalog` already was — the runtime fix
// this ships alongside threads a profile-supplied `lineage` onto a
// transaction-scoped backend in both dialects, which was previously silently
// dropped. `LineageBackend` is directly exported only from `./backend`, the
// module that defines it; every OTHER entrypoint that renders
// `TransactionBackend` at all (its type literal spells `LineageBackend` out
// as one of its intersection members) reaches `LineageBackend` only through
// that reachability, so the rule is simply: every entrypoint that renders
// `TransactionBackend` and does not itself export `LineageBackend` gains
// forgotten-export debt for it, by exactly +1. Fourteen entrypoints render
// `TransactionBackend` without exporting `LineageBackend` and so move: `.`,
// `./adapters/drizzle/engine`, `./adapters/drizzle/postgres`, `./adapters/
// drizzle/postgres/pglite`, `./adapters/drizzle/sqlite`, `./adapters/
// drizzle/sqlite/libsql`, `./adapters/drizzle/sqlite/local`,
// `./graph-merge`, `./interchange`, `./postgres/pglite`, `./profiler`,
// `./provenance`, `./schema`, and `./sqlite/local`. `LineageMembers`/
// `LineageDelta`/`EntityKey`/`EngineRevision` were already counted as
// forgotten exports at every one of those fourteen wherever
// `GraphBranch`/`GraphBackend.lineage` reached them (see the batch above),
// so `LineageBackend` is the only symbol this step adds to any of their
// counts. Gate: every moved entrypoint's debt increased by exactly 1, and
// no other entrypoint moved.
// Post-rebase batch. `feat/lineage-capability` added `GraphBranch.
// forkRevision?: EngineRevision` (the pruned-diff step) before rebasing onto
// a `main` that had independently added `GraphBranch.close` (the forked
// working-copy strategy) — both branches touched the same object-type
// literal. The source conflict was resolved correctly (`GraphBranch` now
// carries both members), but this ledger and every `etc/*.api.md` were
// carried forward from `main`'s side of that same conflict, which predates
// `forkRevision` entirely — silently discarding the forgotten-export debt
// the lineage branch's own commits had already earned and accounted for.
// This run restores it: exactly 14 entrypoints move, every one by the same
// +4 (`EngineRevision` plus the three other lineage types it makes newly
// reachable wherever `GraphBranch` or `GraphBackend.lineage` renders),
// confirmed by comparing against the two entrypoints whose `.api.md` TEXT
// also changed (`./graph-merge` for `forkRevision` itself, `./adapters/
// drizzle/engine` for this step's own `CreateBaseSchemaMembersDeps.
// sinceIndexDdl` — a plain tuple of primitives, so it earns no forgotten
// export of its own and contributes nothing beyond the shared +4). Gate:
// every moved entrypoint's debt only increased, and by the same amount.
// LineageSession batch. `LineageMembers.revision`/`.changesSince` each gained
// a `session: LineageSession` parameter (the connection a read runs on,
// replacing a dead identity comparison `assertTargetUnchanged` used to make
// against a bag that took no session argument at all). `LineageSession` is
// directly exported only from `./backend`, the module that defines it;
// every other entrypoint that renders `LineageMembers` at all now also
// renders `LineageSession` inside its two members' signatures, so the SAME
// fourteen entrypoints the `LineageBackend` batch above named move again,
// each by exactly +1: `.`, `./adapters/drizzle/engine`, `./adapters/
// drizzle/postgres`, `./adapters/drizzle/postgres/pglite`, `./adapters/
// drizzle/sqlite`, `./adapters/drizzle/sqlite/libsql`, `./adapters/
// drizzle/sqlite/local`, `./graph-merge`, `./interchange`, `./postgres/
// pglite`, `./profiler`, `./provenance`, `./schema`, and `./sqlite/local`.
// Gate: every moved entrypoint's debt increased by exactly 1, no other
// entrypoint moved, and `./backend`'s own `.api.md` is the only one whose
// TEXT diff adds a new top-level type (`LineageSession` itself) rather than
// only touching `LineageMembers`'s two member signatures and the `lineage`
// registry entry's `accesses` field.
//
// Recorded read source seam batch: `ExternalRecordedReadSource` and the
// built-in capture binding's type both gained `source`/`predicate` members
// (an intersection with the newly-public `RecordedReadSource`), whose
// signatures reference `RecordedInstantParts` — a shape `core/temporal.ts`
// already exported by name but no entrypoint had rendered before. `.`
// directly exports `RecordedReadSource` and `RecordedSourceTable` now
// (dropping the old unexported `RecordedReadSource` union from its own
// forgotten set) while picking up `RecordedInstantParts` as a forgotten
// export, netting zero (394 → 394, a different symbol set behind the same
// count, hence a new SHA). The six entrypoints that mirror `.`'s surface
// without directly exporting `RecordedReadSource`/`RecordedSourceTable`
// (`./graph-merge`, `./interchange`, `./postgres/pglite`, `./profiler`,
// `./provenance`, `./sqlite/local`) each gain both types as forgotten
// exports, +2 apiece.
//
// Engine-native recorded time batch: `RecordedInstantParts` (already
// forgotten export debt everywhere it rendered) became a discriminated union
// of two new shapes, `TypeGraphRecordedInstantParts` and
// `EngineRecordedInstantParts`, and the recorded read binding union
// (`RecordedReadBinding`) gained a third member, `EngineRecordedReadSource` —
// both reachable wherever `RecordedInstantParts`/`RecordedReadBinding`
// already rendered. `StoreCore` (reachable from `.` via `Store`) also gained
// `recordedTimeOwnership: RecordedTimeOwnership`, a fourth new forgotten
// export at the same site. The seven entrypoints that already rendered
// `RecordedInstantParts` (`.`, `./graph-merge`, `./interchange`, `./postgres/
// pglite`, `./profiler`, `./provenance`, `./sqlite/local`) each move by
// exactly +4. Gate: every moved entrypoint's debt increased by exactly 4, no
// other entrypoint moved, and no bundled backend's own `.api.md` TEXT gains a
// new top-level type beyond the two already-public seam types
// (`EngineRecordedTimeMembers`/`EngineRecordedRevision`, added in the prior
// commit) referencing `RecordedInstantParts`'s new shape indirectly.
// bulkFindEdgesTo adds BulkFindEdgesToParams and BulkFindEdgesToResult to the
// six Store-bearing secondary entrypoints (+2 each). Both are directly
// exported from the root entrypoint; no other symbol sets changed.
// Set-oriented read APIs add seven root-exported supporting types to
// `StoreCore`: CheckedReadScope, EdgeReadWindow, NeighborOrderField,
// NeighborReadOptions, NeighborResult, OneStatementBatchResults, and
// OneStatementBatchableQuery. The same six Store-bearing secondary
// entrypoints render those names without exporting them directly (+7 each).
// Composable set-read follow-up. The root directly exports the six new public
// helper types (`NeighborNodeOrderField`, `NeighborOrder`, `NeighborRead`,
// `SubgraphRead`, `EmbeddableOneStatementRead`, and
// `ExecutableOneStatementRead`), while the
// compatibility-preserving optional-boundary Store construction makes six
// private helper names newly reachable there (+6). The six Store-bearing
// secondary entrypoints do not re-export the six public helper names, so they
// gain those six plus the same six private helpers (+12 each). No other
// entrypoint's forgotten-export set changes.
// Scoped batch reads replace the public `*Query` pairs with a single
// `BatchReadBuilder` callback surface. The four secondary Store entrypoints
// that can re-export its two public helper types lose the three superseded
// forgotten names (`NeighborRead`, `SubgraphRead`, and
// `ExecutableOneStatementRead`). The bundled local-backend entrypoints also
// lose one superseded helper without re-exporting the new helpers: importing
// Store types there would unnecessarily expose the Store dependency graph
// through their adapter aliases.
// Query DSL phase 1/2 contract repair adds twelve private helper names to the
// root and the six Store-bearing secondary entrypoints (+12 each). Seven
// (`AggregateAliasMap`, `AggregateFieldResult`, `AliasSchemaValue`,
// `AliasValue`, `FieldResult`, `PropertyValue`, `WithAliasOptionality`) carry
// schema-aware aggregate result inference; four (`EqualityOperand`,
// `MembershipOperand`, `NullFieldAccessor`, `ObjectComparisonAccessor`) carry
// the corrected predicate operand/accessor contracts; and
// `OneStatementBatchReads` preserves batchOnce tuple and readonly-array result
// inference. These are implementation helpers behind exported fluent APIs,
// not independently useful contracts, so exporting them merely to erase
// measured forgotten-export debt would enlarge the package surface without a
// caller use case. No names were removed and no other entrypoint moved.
// Query DSL phase 3 adds typed database expressions and projection queries.
// Thirty-six private representation/inference helpers become reachable from
// every Store-bearing surface: `AggregateExpressionNode`, `AggregateOperator`,
// `AliasExpressions`, `ArithmeticExpressionNode`, `ArithmeticOperator`,
// `BooleanExpressionNode`, `CoalesceExpressionNode`, `ComparisonExpressionNode`,
// `ConditionalExpressionNode`, `DatabaseExpressionNode`,
// `DatabaseExpressionPredicate`, `DatabaseJsonValue`, `DatabaseLiteral`,
// `ExistsSubqueryExpressionNode`, `ExpressionComparisonOperator`,
// `ExpressionMetadata`, `ExpressionObjectChildren`,
// `ExpressionProjectionEntries`, `ExpressionProjectionEntry`,
// `ExpressionSubqueryHelpers`, `ExpressionSubqueryRelation`,
// `ExpressionValue$1`, `FieldExpressionNode`, `IsUnion`,
// `LiteralExpressionNode`, `NotExpressionNode`, `NullCheckExpressionNode`,
// `NumericConversionExpressionNode`, `OneStatementReadProvenance`,
// `OuterReferenceExpressionNode`, `ParameterExpressionNode`,
// `ProjectedExpressionSubqueryRelation`, `ScalarExpressionSubqueryRelation`,
// `ScalarSubqueryExpressionNode`, `UndefinedWhenNullish`, and
// `UndefinedWhenOptional`. The six secondary Store entrypoints additionally
// reach seven public root exports they do not re-export (`DatabaseExpression`,
// `DatabaseProjection`, `ExecutableProjectionQuery`, `ExpressionAliasContext`,
// `ExpressionValue`, `ProjectionResult`, `QueryExpressionContext`), producing
// their exact +43 delta. The root instead gains twenty private helpers used by
// its exported expression factories and inference: `Comparable`,
// `ComparableExpression`, `LiteralResult`, `MergeAliasMaps`,
// `MergeEdgeAliasMaps`, `NonNull`, `NullIfEitherUndefined`,
// `NumericExpression`, `OrderedComparable`, `ParameterValue`, `coalesce`,
// `countDistinct_2`, `count_2`, `isNotNull`, `isNull`, `literal`, `not`,
// `parameter`, `toNumber`, and `when`, producing its exact +56 delta. These
// helpers are implementation details behind the exported fluent surface; no
// forgotten name was removed, and exporting them would add API without an
// independent caller contract.
// Phase 4 adds eleven internal relation contract names behind the root's public
// fluent API: AggregateRelationFields, CompatibleRelationProjection,
// DerivedRelation, RelationAst, RelationColumn, RelationDefinition, RelationOrder,
// RelationProvenance, RelationSource, RelationState, and SetRelation. Root debt
// is 476 -> 487. The six Store-bearing secondary entrypoints also reference the
// root-only public ExecutableRelationQuery, PreparedBindings,
// PreparedParameterDeclaration, RelationColumnContext, RelationProjection, and
// RelationProjectionResult, giving each an exact +17 delta. No old names were
// removed, and these internal constructor/compiler types are not independent APIs.
// Phase 6 adds two internal qualified-path inference helpers at the root:
// RequiredRecursiveAliasValue and ResolvePathFormat (487 -> 489). The six
// Store-bearing secondary entrypoints additionally reach the root-exported
// BatchOnceOptions and five QualifiedRecursivePath* types, plus those same two
// helpers, for an exact +8 each. These names are the implementation graph behind
// the public opt-in batch option and qualified recursive-path result; the public
// caller types are exported at the root, while duplicating them across unrelated
// entrypoints would enlarge those surfaces. No forgotten name was removed.
// Ordered scalar collection adds one private factory name, `collect`, to the
// root expression object's inferred public shape (+1: 489 -> 490). The root
// directly exports its caller-facing `CollectOrder` type. The six secondary
// Store-bearing entrypoints render that type through the same expression
// surface without re-exporting it, so each gains `CollectOrder` instead (+1).
// No other forgotten-export set changes: the aggregate AST metadata and
// collection element metadata reuse types already present in those graphs.
// Splitting collection aggregation into its own public AST discriminant adds
// the internal `CollectExpressionNode` to the root and the same six
// Store-bearing secondary entrypoints (+1 each). `CollectOptions` is exported
// directly at the root and does not propagate into the secondary declaration
// graphs. Removing `"collect"` from `AggregateOperator` and `orderBy` from
// `AggregateExpressionNode` changes existing declarations without changing
// the forgotten-name set. No other entrypoint changes.
// Recorded revision requests add three public root types:
// `RecordedRevisionRequest`, `HistoryTransactionContext`, and
// `MeasurableHistoryTransactionContext`. The Store-bearing `./provenance`,
// `./sqlite/local`, and `./postgres/pglite` entrypoints render those root-only
// types transitively, so each gains exactly those three forgotten exports.
// The root names all three directly and gains no forgotten-export debt.
// Explicit multi-kind sources add FieldCategory to the root's reachable helper
// graph. Store-bearing secondary entrypoints also reference CommonPropertyKeys
// and NodePropsFor, which are exported by the root rather than repeated on each
// secondary surface. IsUnion is now shared with expression subqueries and keeps
// its existing forgotten-export name. Measured additions: +1 root, +3 on the
// six Store-bearing secondary entrypoints below; other surfaces are unchanged.
// Adopted schema evolution adds directly exported plan, option, outcome, and
// timeout types at their defining barrels. The API extractor also renders
// implementation-only owner/payload and backend adoption types transitively
// through Store and adapter signatures. These are booked as forgotten-export
// debt rather than widened as standalone package exports: they are not
// callable entrypoints or useful authoring contracts. After the six public
// plan/option types are directly exported from the root, root debt rises by
// four;
// Store-bearing secondary surfaces rise by six; backend adapter surfaces rise
// by two (one for the adoption result), and schema/engine surfaces by one.
// `branchForEvolution` is a direct graph-merge export; its transitive
// `EvolutionPlan` and Store evolution option types account for the additional
// graph-merge debt. The exact fingerprints below gate every changed surface.
// Planned evolution (#705) changes the type graph reachable through StoreEvolution:
// SchemaIdentity and the discriminated EvolutionRequirement union become named
// root/schema exports, while adapter authoring gains SchemaProvisioning and
// AdoptedSchemaWriteTransaction. The remaining entrypoint-specific changes below
// are exact symbol-set fingerprints, not a relaxed count-only allowance.
// Ordered record collections export CollectRecordFields, CollectedRecord, and
// CollectRecordOperand directly from the root. Six Store-bearing secondary
// entrypoints reach only CollectRecordOperand transitively, adding exactly
// that one forgotten name to each fingerprint below. Removing that name from
// each measured symbol set reproduces its previous fingerprint.
// Partitioned top-N introduces TopPerPartitionRelation as a transitive
// forgotten export at the root. Six Store-bearing secondary entrypoints also
// reach TopPerPartitionOptions and TopPerPartitionOrder without exporting them
// directly. Removing these exact new names from each measured symbol set
// reproduces its previous fingerprint; all other entrypoints are unchanged.
// Shared capability upgrades add ContributionScope and node-candidate query
// contracts to Store-bearing entrypoints, while endpoint-set conformance adds
// its fixture types and a bundle-member helper. These declarations are
// intentionally public or transitively reachable from public signatures; the
// updated hashes below record the exact measured name sets from this run.
// Array membership and tuple cursor predicates add their AST nodes to the
// public query graph. The root also reaches their operand helper types; each
// Store-bearing secondary entrypoint reaches the two predicate node types.
// Resolved node update batch contracts become reachable through the six
// Store-bearing secondary entrypoints. The fingerprints below record the
// complete measured symbol sets after that portable batch surface was added.
// Recorded heterogeneous node upserts add the public transaction input/result
// types at the root and make the backend lowering contracts reachable through
// GraphBackend. The backend barrel exports those contracts directly; the
// remaining entrypoints retain their deliberately narrower public surfaces,
// so the exact transitive name sets are booked here rather than widened.
//
// Typed ontology relations and the one expansion option batch. Two source
// changes move this ledger, and both move it for the same mechanical reason:
// a type a PUBLIC signature now names, that no entrypoint exports.
//
// `.` moves +11 (424 → 435), from twelve newly rendered declarations:
//  - the eight meta-edge name constants the newly typed factories name in
//    their return types (`META_EDGE_BROADER`, `META_EDGE_DISJOINT_WITH`,
//    `META_EDGE_HAS_PART`, `META_EDGE_IMPLIES`, `META_EDGE_INVERSE_OF`,
//    `META_EDGE_NARROWER`, `META_EDGE_PART_OF`, `META_EDGE_RELATED_TO`).
//    `broader`/`narrower`/`relatedTo`/`disjointWith`/`partOf`/`hasPart`/
//    `inverseOf`/`implies` each return `TypedOntologyRelation<typeof
//    META_EDGE_X, …>` now instead of a bare `OntologyRelation`, which is
//    exactly how `META_EDGE_EQUIVALENT_TO` and `META_EDGE_SUB_CLASS_OF`
//    became debt here when `equivalentTo`/`subClassOf` were typed — same
//    category, same accepted cost, eight more of it.
//  - `BareOntologyRelation` (the conservative-widening arm of
//    `SubsumptionAffected`) and `DefaultAliasExpansionAxis` /
//    `SearchExpansionAxis` (the store-default and search-facade spellings of
//    the one `expansion` option), each named by a public type —
//    `CreateQueryBuilderOptions`/`BaseStoreOptions` and
//    `SearchScopeOptions` respectively. `AliasExpansionAxis` was already
//    debt here for the same reason.
// `SubgraphResultEdgeKinds` is the twelfth declaration and is NOT debt at
// `.`: the root barrel exports it deliberately (`src/index.ts`), because a
// caller that stores a `subgraph({ composition })` result needs to be able
// to name that result's edge-key type.
//
// The six entrypoints that mirror `.`'s Store surface through a narrow
// barrel (`./graph-merge`, `./interchange`, `./postgres/pglite`,
// `./profiler`, `./provenance`, `./sqlite/local`) move +4 apiece, and by the
// same four names every time: `BareOntologyRelation`,
// `DefaultAliasExpansionAxis`, `SearchExpansionAxis` and
// `SubgraphResultEdgeKinds` — the fourth because none of those barrels
// re-exports it, the same "has no business re-exporting" reasoning the
// `IdentityDecisionProvenance` decision above already applies. They do NOT
// move for the eight meta-edge constants: the ontology factories are
// exported from the root barrel alone, so no narrow barrel renders them.
//
// Gate: exactly seven entrypoints move; `.` by +11 with the twelve names
// above (eleven of them forgotten); the six narrow barrels by exactly +4
// with those four names; no other entrypoint moves, and no backend-adapter
// entrypoint moves at all (none of them renders `QueryBuilder`,
// `BaseStoreOptions` or `SubgraphOptions`).
//
// Expansion-forwarding and projection-key review batch. The SAME seven
// entrypoints move again, +4 apiece (`.` 435 → 439; `./graph-merge` 778 →
// 782; `./interchange` 763 → 767; `./postgres/pglite` and `./sqlite/local`
// 760 → 764; `./profiler` 765 → 769; `./provenance` 771 → 775) — five new
// declarations minus one retired, everywhere:
//  - `EndpointKindErased`, `MatchedEndpoints` and
//    `SubsumptionLiteralsErased` replace `BareOntologyRelation` as
//    `SubsumptionAffected`'s conservative arm. The arm now tests for the
//    ERASED kind literals rather than assignability from `OntologyRelation`,
//    which needs the endpoint-position and per-endpoint helpers alongside the
//    per-element one (net +2 for the three-for-one swap).
//  - `AliasExpansionOptions`, because `from`/`to`/`fromDynamic`/`toDynamic`
//    now each declare an overload taking the option owner's own bag so a
//    caller's options can be forwarded; the type it names,
//    `AliasExpansionAxis`, was already debt here.
//  - `SubgraphProjectFor`, the projection-over-the-result's-edge-kinds
//    constraint every `subgraph` signature and option bag now takes. It is
//    treated exactly like `SubgraphProject`, which the same signatures
//    already rendered as debt: a constraint type, not a value a caller
//    constructs.
// Gate: exactly those seven entrypoints move, each by exactly +4 and by the
// same five-in/one-out name set; no other entrypoint moves (no adapter
// entrypoint renders `QueryBuilder`, `BaseStoreOptions` or
// `SubgraphOptions`), and `SubgraphResultEdgeKinds` stays absent from `.`'s
// forgotten set because the root barrel still exports it.
//
// Union endpoint batch (W3). The SAME seven entrypoints move once more, +1
// apiece (`.` 437 → 438; `./graph-merge` 784 → 785; `./interchange` 769 →
// 770; `./postgres/pglite` and `./sqlite/local` 766 → 767; `./profiler`
// 771 → 772; `./provenance` 777 → 778), for exactly one new declaration:
// `SubsumptionElementNamesKind`. It replaces the whole-relation `Extract`
// arms `SubsumptionAffected` used to spell inline — those arms named no
// declaration of their own, so nothing retires — and decides each element by
// `Extract`ing over the element's ENDPOINTS, which is what makes an endpoint
// kind UNION decidable. Gate: every moved entrypoint's delta is exactly +1,
// and removing `SubsumptionElementNamesKind` from each new symbol set
// reproduces that entrypoint's previous `sha256` exactly; no other
// entrypoint moves (none of the rest renders `QueryBuilder`).
//
// Ontology-semantics re-baseline batch (#637). The branch that carries the
// batches above was rebased from 0.57.0 onto 0.68.1, and the rebase kept the
// branch's own copy of this table, whose values matched neither build. Every
// count below is re-measured on the rebased tree, including the review fixes
// that landed after the rebase (`setActiveVersionWithPreflight`,
// `buildReadEdgeClaimIncumbents`, the single identity-transition base-schema
// release, `reviveNode` on the transaction runtime, composition generics on
// `TransactionContext.subgraph`, `IdentityServiceContext.
// recordedTimeOwnership`, and the `ontology-tightening` evolution
// requirement). Those fixes add no forgotten name: every name in the measured
// sets was already declared before them, and each entrypoint's delta against
// 0.68.1 equals the delta the branch measured against 0.57.0 before the
// rebase. Measured against 0.68.1: `.` 501 → 535 (+34); `./graph-merge`
// 866 → 921 (+55); `./interchange` 849 → 906, `./postgres/pglite` and
// `./sqlite/local` 855 → 912, `./profiler` 851 → 908, `./provenance`
// 864 → 921 (+57 apiece); `./schema` 288 → 301 (+13); the five
// `./adapters/drizzle/*` backend entrypoints +8 apiece (`sqlite` 266 → 274,
// `postgres` 265 → 273, `postgres/pglite`, `sqlite/local` and
// `sqlite/libsql` 269 → 277); `./adapters/drizzle/engine` 336 → 343 (+7);
// `./backend` 18 → 24 (+6); `./graph-extension` 16 → 20 (+4); `./core`
// 72 → 73 (+1); `./indexes` and `./adapters/drizzle/indexes` do not move.
// The added names are the composition, cardinality, ontology-probe,
// identity-transition/replay, meta-edge-constant, subsumption and expansion
// types the batches above book. The removed names are `CountEdgesFromParams`
// (renamed `CountEdgesAtEndpointParams`) and `InferenceType` (meta-edge
// removal) at every entrypoint that rendered them, `EdgeCardinalityDeclaration`
// at `.`, and `IdentityRelation` and `MergeErrorOptions` at `./graph-merge`.
// Gate: the per-entrypoint deltas above are exact, and no entrypoint's delta
// differs from the branch's pre-rebase delta against 0.57.0.
//
// Changes merged from main after that re-baseline:
// Graph-extension introspection now exports its function and two result types
// from the root, removing those three names from root forgotten-export debt.
// Identity class paging and same-class explanations export their four result
// types at the root. Store-bearing secondary entrypoints reach those types
// through IdentityReadFacade without exporting them directly, so each gains
// the same four forgotten names.
// The complete IdentityReadFacade/IdentityFacade types replace the two
// compatibility surface aliases, removing those two forgotten names from each
// Store-bearing secondary entrypoint. The exact new fingerprints are below.
// Graph-wide keyset reads make FindRowsAcrossKindsParams transitively reachable
// through GraphBackend at 14 entrypoints. Removing exactly that name from each
// measured set reproduces its previous fingerprint; ./backend exports it.
// Durable edge owner reads expose their inline key shape through the
// GraphBackend/engine strategy surfaces. Internal query-builder aliases are
// intentionally not re-exported from the backend barrel; the engine's exact
// transitive forgotten-export set is recorded here.
// Recorded adjacency exports RecordedAdjacencyOptions, RecordedAdjacencyEntry,
// and RecordedAdjacencyPage at the root. The seven Store-bearing secondary
// entrypoints gain exactly those three transitive names (+3 each); all other
// entrypoints retain their existing name sets.
// Allocation ownership adds GraphAllocationOwner to six Store-bearing secondary
// entrypoints. Removing that single measured symbol reproduces each preceding
// fingerprint; the root and graph-merge export it directly.
// Node-row lock clauses become caller-supplied on the engine strategy, so its
// lock-bearing builders reach RowLockClause and the strategy's own
// NodeRowLockClauses. Both are dialect SQL plumbing, not authoring contracts,
// so the engine fingerprint books exactly those two names.
//
// Every count and fingerprint in the table below is measured on the tree that
// carries both sets of changes, so it supersedes the per-batch figures quoted
// above, which describe each side before they met. The review format
// constants renamed in that merge are exported from `./graph-merge` directly
// and add no forgotten name.
// Merging main's recorded adjacency, allocation ownership and node-row lock
// plan into the ontology branch adds their measured names to the branch's own
// figures: +4 on each Store-bearing entrypoint that reaches the three
// adjacency types and GraphAllocationOwner only transitively, +2 on
// `./graph-merge` (the three adjacency types; it exports the owner and now
// TransactionReceipt itself, which drops one name), +2 on the engine
// (RowLockClause, NodeRowLockClauses); the root is unchanged.
// Savepoint cleanup (#830): removing the merge-only markEffects runtime port
// removes exactly TransactionEffectsMark from each of the eight Store-bearing
// entrypoints. Adding that name back to each measured set reproduces its prior
// fingerprint; every other entrypoint is unchanged.
// Allocation retention exports PruneRecordedInstantsOptions and
// PruneRecordedInstantsResult from the root. The seven Store-bearing secondary
// entrypoints gain exactly these two transitive names (+2 each); subtracting
// them reproduces every preceding fingerprint. Their narrower exports stay intact.
// Root export diet: the root keeps the application surface (86 names) and the
// rest moves to `./store`, `./query`, `./errors`, `./identity`,
// `./maintenance` (new) and to
// `./backend`, `./core`, `./schema`, `./indexes`, `./graph-extension` and the
// Drizzle adapter entrypoints (existing); `etc/root-export-moves.json` maps
// every moved or deleted name. A moved type that a root signature still
// mentions becomes a forgotten export of `.`: +551 there. The root also loses
// the 28 names reachable only through removed exports (`createQueryBuilder`'s
// `CreateQueryBuilderOptions`, the JSON-pointer resolution helpers, the
// collection method-name constants, the graph-extension issue and change
// constants, the system-index declaration helpers, `Result`, ...): 559→1082.
// `./backend` is unchanged: the operator tooling it gains nothing from lives
// in `./maintenance`. `./core` gains the ten ontology relation
// factories and their `META_EDGE_*` name constants through the `core`
// meta-edge object, plus the structural-subtype wording helpers through
// `StructuralSubtypeMismatch` and `IncompatibleKeys` / `LiteralKeysOf`, and
// drops the five ontology types it now exports (+27 −5, 74→96).
// `./graph-extension` gains `NodeType`, `EdgeType`, their brands and
// `EdgeTargets` / `EdgeTargetMap` through the runtime kind tokens (+6).
// `./schema` gains the `Store` type graph through `createVerifiedStore` and
// `createVerifiedAdapterStore` and drops `ReconciledSchema`, which it now
// exports (+683 −1). `./maintenance` renders the `Store` type graph through
// `inspectGraphStorage(store)`. The five new entrypoints are registered at their
// measured debt instead of defaulting to zero, by maintainer decision: each
// re-exports public option and result types whose bodies name internals
// (`KindRegistry`, `PredicateExpression`, the store runtime port, ...), and
// exporting those internals to reach zero would publish them.
// Node `bulkHardDelete` (#460) adds two optional `GraphBackend` members whose
// vocabulary — `HardDeleteNodesBatchParams`, `HardDeleteNodesBatchResult` and
// `FindEdgesConnectedToNodesParams` — is exported from `./backend` beside
// its siblings and reached elsewhere only through the opaque `GraphBackend`
// handle: +3 on every entrypoint that reaches it, `./backend` unchanged.
// Store runtime port entries: the port's target-taking members take the
// caller's `OperationEntry` (the root, or the operation the caller holds), so
// each of the twelve entrypoints that renders `StoreRuntime` gains exactly
// the seven operation-scope names it now reaches transitively: `Operation`,
// `OperationEntry`, `OperationScoped`, `TransactionSession`,
// `EngineRecord`, `EngineRecordOf` and `GraphWriteLock` (+7 each). The
// port stays internal; none of them is exported.
// Recorded capture on the transaction session: `TransactionSession` gains
// its recorded-capture slot, typed opaquely as `RecordedSessionState` so the
// port names none of capture's internals, and `GraphWriteLock` carries the
// graph-lock memo of the session it was taken in, `RecordedGraphLockMemo`.
// Each of the twelve entrypoints that renders `StoreRuntime` gains exactly
// those two names (+2 each). Neither is exported: both are reached only
// through `TransactionSession`, itself internal debt of the port above, and
// exporting them would publish capture's session plumbing as API. Making
// them unreachable means taking `TransactionSession` off the port's types,
// which is the port's own change, not this one's.
// Search cursor pagination: `PredicateExpression` gains the
// `RelevanceComparisonPredicate` a search cursor's keyset compiles to, which
// names `RelevanceSortSource`. `./query` exports both beside the other
// predicate types (unchanged); every other entrypoint that renders
// `PredicateExpression` reaches them as it reaches `TupleComparisonPredicate`:
// +2 each on `.`, `./interchange`, `./profiler`, `./schema`, `./graph-merge`,
// `./provenance`, `./store`, `./identity`, `./maintenance`, `./sqlite/local`,
// `./postgres/pglite` and `./adapters/drizzle/postgres/working-copy`.
// Repeatable approximate search: `VectorCapabilities` gains the optional
// `repeatableApproximateSearch` declaration, typed
// `RepeatableApproximateSearch`. `./backend` exports it directly
// (unchanged); every other entrypoint that renders `VectorCapabilities`
// reaches it as it reaches `VectorSearchFrontierTuning` (+1 each).
// Directed strongly connected components add the membership and options,
// StoreViewStronglyConnectedComponentsOptions, and the internal options through
// Store and StoreView. ResolvedGraphAlgorithms makes the method required on
// built-in Stores while preserving the shape of a hand-authored facade.
// ./store exports all five. Other Store-bearing entrypoints reach these names
// transitively and gain exactly five forgotten exports apiece.
// Store and its pinned views expose cycle options, results, ElementaryCycle,
// PathEdge and ResolvedStoreViewGraphAlgorithms. ./store owns all seven names.
// Widest-path scoring adds its result and its live, internal and view options
// to the Store-bearing reports. All four are exported by ./store.
// QueryBuilder exposes NonEmptyEdgeKindList and EdgeAliasProps at the twelve
// Store-bearing entrypoints. Both types are exported directly from ./query.
// `GraphBackend.refreshStatistics` naming its optional `relations` adds exactly
// `StatisticsRelation` (+1) at each of the 19 entrypoints that render the
// backend. `./backend` exports the type directly and is unchanged.
const FORGOTTEN_EXPORT_DEBT: Readonly<Record<string, ForgottenExportDebt>> = {
  // The managed DoltLite Store and native working-copy entrypoints render the
  // same portable Store/GraphBackend graph as the existing adapters. Pin only
  // their measured symbol sets; established entrypoint debt is unchanged.
  "./doltlite": {
    count: 1043,
    sha256: "2bd7ec95a2b029f8b4c0ec1ecae26faac901ce11a024c06de123c5841bbe2ffe",
  },
  "./adapters/drizzle/doltlite": {
    count: 1038,
    sha256: "33e2f02ba22d25c3965800f2c7ad3fb8efa30e8438dfbde09dfdf522e789d7c1",
  },
  // Meta-edge removal: removing the public `InferenceType`
  // union (never re-exported from most entrypoints, only pulled in
  // transitively through `MetaEdgeProperties`/`SerializedMetaEdge`) dropped
  // exactly one forgotten export apiece from every entrypoint below that
  // saw its count change under THIS ONE batch — that batch only ever
  // lowered a count, never raised one. That is not a standing guarantee
  // for the ledger as a whole: later batches below (the composition existence batch among them)
  // document counts this ledger RAISES, each with its own gate on the
  // exact delta and the exact new names responsible.
  //
  // Composition existence: `CompositionExistence` (the `existence: "optional" | "required"`
  // union) is a new public type, re-exported directly only from `.` and
  // `./ontology` (alongside its existing sibling `CompositionPartSide`).
  // Every OTHER entrypoint below reaches it only transitively — through a
  // public signature that names `CompositionOptions`/`OntologyRelation`/
  // `CompositionPair`-derived shapes it never itself exports — so it
  // registers as a NEW forgotten export everywhere those signatures are
  // reachable (+1 apiece). A few entrypoints (`./backend`,
  // `./adapters/drizzle/*`, `./adapters/drizzle/postgres/pglite`,
  // `./adapters/drizzle/sqlite/local`, `./adapters/drizzle/sqlite/libsql`,
  // `./adapters/drizzle/engine`) also newly forgotten-export
  // `CompositionPartSide` for the first time at +1 each (it was already
  // reachable at every OTHER entrypoint below before this lane), because
  // the new `ConstraintFenceViolation.compositionExistence` member and the
  // `ReadConstraintFenceViolationsParams`-adjacent surface it rides in on
  // make the composition-relation types reachable from those backend
  // entrypoints for the first time.
  // `NodeCreateOptions`, `NodeReparentOptions` and `NodeReparentResult` are
  // exported directly from `.` (see `src/index.ts`). `CompositionWholeRef`
  // is not: it was an alias of `CompositionNodeRef` and callers import
  // `CompositionAttachment`.
  // Typed composition/ontology aliases (`CompositionAttachmentProps`,
  // `TypedOntologyRelation`, `SubClassOfCheck`, `EquivalentToCheck`,
  // `PolymorphicNodeType`, `StructuralSubtypeMismatch`) are now exported from
  // `.`, which drops that entrypoint's forgotten-export count. Other
  // entrypoints still reach the renamed probe kinds and attachment props only
  // transitively, so their counts hold and only the fingerprint moves.
  // `CompositionRealization` is the shared `{ via?, partSide?, existence? }`
  // fragment intersected into every ontology relation shape (declared, typed,
  // named, serialized and extension), so the composition fields are documented
  // once. It is exported from no entrypoint, so it registers as one new
  // forgotten name at each of the eighteen entrypoints that reach an ontology
  // relation type: +1 apiece, no other name moved. `./adapters/drizzle/indexes`
  // and `./indexes` never reach it and are unchanged.
  // `EdgeKindFacts` is the return type of the new `KindRegistry.edgeKindFacts`
  // reader. It is exported from no entrypoint, so it registers as one new
  // forgotten name wherever `KindRegistry` is reachable: `.`, `./schema` and
  // the seven Store-bearing entrypoints. `IdentityLineageIncompleteDiscovery`
  // is exported from `.` directly; those same seven Store-bearing entrypoints
  // (`./graph-merge`, `./interchange`, `./profiler`, `./provenance`,
  // `./sqlite/local`, `./postgres/pglite`,
  // `./adapters/drizzle/postgres/working-copy`) reach it only transitively
  // through the identity lineage reads and gain it as a second name. Delta: +1 at
  // `.` and `./schema`, +2 at each of the seven; no other entrypoint moved.
  // `IdentityLineageIncompleteDiscovery` was then replaced by the page
  // completeness pair `IdentityHistoryCompleteness` and
  // `IdentityHistoryIncompleteReason`, both exported from `.`; the same seven
  // Store-bearing entrypoints reach them only transitively, so each loses one
  // forgotten name and gains two (+1 apiece); no other entrypoint moved.
  // `SchemaGraphWriteFenceParams` is the parameter type of
  // `GraphBackend.lockSchemaVersionAndGraphWrite`, exported from no entrypoint
  // like its sibling `SchemaWriteFenceParams`, and `GraphWriteFenceAcquisition`
  // is that member's result, exported from `.` and `./backend` only. Every
  // entrypoint that reaches `GraphBackend` carries the first as a forgotten
  // name, and every one but `.` and `./backend` the second: +1 at those two,
  // +2 at the other fourteen; no other name moved.
  // Delete plans: `NodeCollection.planDelete` returns the new `NodeDeletePlan`,
  // and `cascadedParts` is typed by the new `CompositionCascadedPart`. `.`
  // exports both; the seven Store-bearing entrypoints reach them only through
  // `Store`: +2 apiece.
  // Expanded list sources: `from([...], alias, options?)` is typed through
  // three non-exported names (`SourceKindList`, `ListAliasNodeType`,
  // `ListPolymorphicNodeType`), +3 at `.` and at the seven Store-bearing
  // entrypoints.
  // Typed edge endpoints under subsumption: `.` exports `SubsumedNodeType`,
  // `EdgeEndpointRef`, `NodeReferenceLookup`, `AssignableNodeKinds`,
  // `EdgeInGraph` and `GraphNodeForKinds`, and gains the nine unexported
  // helpers they are spelled with (`AssignableKeyClosure`,
  // `AssignableNodeTypes`, `DirectlyAssignableKeys`, `EdgeFromNodeTypes`,
  // `EdgeToNodeTypes`, `GraphWithoutOntology`, `IriEndpointKey`,
  // `KindNodeTypes`, `SubsumptionEndpointKeys`): +9. The seven Store-bearing
  // entrypoints reach all fifteen only transitively: +15 apiece.
  // Together: +12 at `.`, +20 at each of the seven; no other entrypoint moved.
  // Widened endpoint references as inputs: `EdgeEndpointRef`, the bulk
  // endpoint reads' `BulkEdgeSourceGroup` and the `neighbors` source spell
  // their widened arm with `PolymorphicNodeReference` (the `neighbors` source as
  // `GraphNodeReferenceInput`). `.` exports both and gains the two unexported
  // helpers they are spelled with (`BrandedNodeReference`,
  // `NodeReferenceGroup`): +2. The seven Store-bearing entrypoints reach all
  // four only transitively: +4 apiece.
  // Guarded deletes: `NodeCollection.delete(id, options?)` takes the new
  // `NodeDeleteOptions`. `.` exports it; the seven Store-bearing entrypoints
  // reach it only through `Store`: +1 apiece, no other name moved.
  // Review-fix round. Removed everywhere it was carried: the tightening probe
  // machinery, now module-private (`OntologyDataProbe`, `OntologyDataProbeBody`,
  // `PROBE_VIOLATION_FAMILIES`, `UniquenessComponentProbeGroup`), the deleted
  // `OntologyTypeErased` and the deleted `IdentityRestoreBaseline`. `.` also
  // drops `AliasExpansionOptions`, which it now exports, and gains the five
  // unexported helpers the structural-subtype check is spelled with
  // (`OpaqueTypeLevelValue`, `RuntimeInvisibleTags`,
  // `StructuralSubtypeMismatchWording`, `TypeLevelChild`, `TypeLevelElement`)
  // plus `TransactionEffectsMark`, the runtime port's rollback mark: 558→560.
  // `./schema` only loses `OntologyDataProbeBody`: 307→306. The seven
  // Store-bearing entrypoints reach these only transitively and each gain
  // `EdgeCardinalityDirection`, `EmbeddingBrand`, `ExpansionAliasNodeType`,
  // `ForwardedExpansionAxes`, `IdentityTransitionCut`,
  // `IdentityTransitionRetention`, `NodeBulkGetOrCreateByConstraintItem`,
  // `NodeBulkGetOrCreateByConstraintOptions`, `TransactionEffectsMark` and
  // `ConfigurationError` (the base of the new `CompositionConfigurationError`);
  // all but `./graph-merge`, which exports the error base types itself, also
  // gain `ErrorCategory`, `TypeGraphError` and `TypeGraphErrorOptions`. Net +7
  // apiece (+4 at `./graph-merge`).
  // Endpoint-set read verdict on the runtime port:
  // `StoreRuntime.endpointSetRead: BundleVerdictOf<typeof ENDPOINT_SET_READ>`
  // brings the bundle definition into the type graph of every entrypoint that
  // reaches `StoreRuntime`, as `batchPointRead` did for `BATCH_POINT_READ`.
  // No entrypoint exports it: `.`, `./adapters/drizzle/postgres/working-copy`,
  // `./graph-merge`, `./identity`, `./interchange`, `./maintenance`,
  // `./postgres/pglite`, `./profiler`, `./provenance`, `./schema`,
  // `./sqlite/local` and `./store` each gain exactly that one forgotten name
  // (+1 apiece). No other name moved, and no other entrypoint changed.
  // Public type reachability: each entrypoint that took type-only exports of
  // names its own signatures already referenced loses exactly those names
  // from its debt and gains none. `.` re-exports the fifteen types an
  // inferred graph, node, edge, ontology, store or query type is spelled with
  // (1092→1077); `./store` takes the lineage revision and delta, the
  // transaction options, the search-option literals and
  // `MisassignedEdgeEndpointRow` (806→798); `./query` `JsonPointer`,
  // `ValueType`, `SqlDialect` and `SqlTableNames` (543→539); `./schema` the
  // contribution probe and rebuild results and the probe entry/state/contribution
  // types their bodies name, `EdgeCardinalityDeclaration` with its
  // `CompositionClaimScope`, and `SchemaVersionRow` (994→985); `./indexes` the index base and where-operand
  // types (46→41); `./core` `MetaEdgeName` and, type-only,
  // the `ALL_META_EDGE_NAMES` constant it is spelled with (96→94); `./graph-extension`
  // `ExtensionPropertyModifiers` (28→27).
  // Metadata predicates (#866): `NodeAccessor` and `EdgeAccessor` gain
  // `$meta: NodeMetadataAccessor` / `EdgeMetadataAccessor`. `./query` exports
  // both; `.`, `./adapters/drizzle/postgres/working-copy`, `./graph-merge`,
  // `./identity`, `./interchange`, `./maintenance`, `./postgres/pglite`,
  // `./profiler`, `./provenance`, `./schema`, `./sqlite/local` and `./store`
  // reach them only through the accessor types and gain exactly those two
  // (+2 apiece). The expression context's `$meta` keeps its one forgotten name,
  // `ExpressionMetadata`, now mapped over `SelectableNodeMeta` /
  // `SelectableEdgeMeta`.
  // Per-entrypoint declaration emit (#956). A type an entrypoint's public
  // declarations name is now exported by that entrypoint or by an entrypoint
  // its declarations load (`scripts/declaration-loads.ts`), so 384 names no
  // entrypoint exported are now exported once, from the subpath that owns
  // their source area. Those subpaths lose them as forgotten exports:
  // `./query` 542→328, `./store` 801→707, `./core` 94→76, `./indexes`
  // 41→31, `./adapters/drizzle/indexes` 24→21, `./graph-extension` 27→24, `./adapters/drizzle/sqlite` 282→281,
  // and `./graph-merge`, `./provenance`, `./schema`, `./identity` and
  // `./profiler` lose the names they now export. Every other entrypoint keeps
  // rendering those names without exporting them: they are nameable through
  // its loads, not re-exported. Separately, two duplicate private helpers
  // were merged (`DynamicNodeTypeFor`, previously rendered twice as
  // `DynamicNodeTypeFor` / `DynamicNodeTypeFor$1`) and the subquery-local
  // `ExpressionValue` that collided with the public one was renamed
  // `ProjectedExpressionValue`: −1 at every Store-bearing entrypoint. The
  // names in each fingerprint below are the measured sets after the change.
  // Transaction commit outcomes: the root entrypoint exports
  // `TransactionRolledBackError` and `TransactionOutcomeUnknownError` beside
  // `TransactionConflictError` and, like it, leaves their details types to
  // `./errors`, so `.` gains exactly `TransactionRolledBackErrorDetails` and
  // `TransactionOutcomeUnknownErrorDetails` (+2). No other entrypoint changed.
  // #945: the edge option `endpointExistence` and its `EndpointExistence`
  // type were removed. Every entrypoint below that rendered the type without
  // exporting it loses exactly that one name (−1 apiece: `.`, `./errors`,
  // `./query`, `./store`, `./schema`, `./identity`, `./maintenance`,
  // `./graph-merge`, `./provenance`, `./interchange`, `./profiler`,
  // `./sqlite/local`, `./postgres/pglite` and the seven
  // `./adapters/drizzle/*` entrypoints listed here); adding it back to each
  // measured set reproduces its previous fingerprint. `./core` and
  // `./backend` exported it directly and lose the export instead.
  // Release by owner: `GraphBackend.releaseUniquesByOwner` takes
  // `ReleaseUniquesByOwnerParams`, whose `keep` is a list of
  // `KeptUniqueClaim`. `./backend` exports both; every entrypoint that renders
  // `GraphBackend` without exporting them gains exactly those two names (+2
  // apiece), and removing them reproduces each previous fingerprint.
  // Release by constraint: `GraphBackend.hardDeleteUniquesByConstraints` takes
  // `HardDeleteUniquesByConstraintsParams`, which `./backend` exports; every
  // other entrypoint that renders `GraphBackend` gains that one name.
  // Savepoint state on the native transaction: a session's running calls,
  // its open unit and the savepoint registry moved onto
  // `NativeTransactionState`, which every entrypoint rendering
  // `TransactionSession` already rendered without exporting. It now renders
  // its members' types too: `NativeTransactionCalls`, `SavepointRegistry`,
  // `SavepointScope`, `SavepointEffect` and `Checkpoint` (+5 apiece at the
  // twelve entrypoints whose fingerprint changed). The session's
  // `SESSION_CALLS` key leaves the reports; it was not a counted name.
  // The combined session/search checkpoint adds the two search predicates
  // and RepeatableApproximateSearch explained above, three names per affected
  // entrypoint relative to the session checkpoint.
  // Readonly kind schemas & deeply-readonly write props (#1032): `KindSchema`
  // and `AnyNodeType` are exported from `./core`, and `DeepReadonlyInput`,
  // `PropsInput`, `PartialPropsInput`, and the four `*PropsSchemaLookup`
  // interfaces are exported from `./store`. Entrypoints rendering `Store` or
  // core types without re-exporting them pick up those names transitively.
  // The root exports `GraphEdgeForKinds` and `GraphNodeForKinds` (#1027).
  // Recorded commit capability: `BackendCapabilities.recordedCommit` takes
  // `RecordedCommitExecution`. `./backend` exports it; every other entrypoint
  // that renders `BackendCapabilities` gains exactly that name (+1 apiece).
  // #842: an aggregate's `where` option. `aggregate()` and `having()` name
  // `AggregateFields`, `AggregateFilterAccessor`, `AggregateOptions`,
  // `AnyFilteredAggregateExpr`, `FilteredAggregateComparison`,
  // `FilteredAggregateExpr` and `ResolvedAggregateFields`, so the 12
  // entrypoints that render the query builder gain those seven. The root also
  // exports the aggregate functions and gains `AggregateCountField` and
  // `AggregatePropertyField` (+9). `./query` exports every one of them.
  // `Store.erase()` is declared with `ErasureReport`, `ErasureNotReached` and
  // `ErasedRelation`, which `./store` exports; every other entrypoint that
  // renders a Store gains exactly those three names (+3 apiece).
  // Semantic graph algorithm options (`expand`, `expansion`, `resolveIdentity`):
  // `SemanticAlgorithmOptions` is exported directly from `./store` (unchanged);
  // the eleven other Store-bearing entrypoints reach it transitively through
  // algorithm option types (+1 apiece).
  ".": {
    count: 1119,
    sha256: "ec9474b651dc1d5454101ba747e6151cc2fb9fc46f85a11573d2d403b3dc5284",
  },
  // `CommonOperationStrategy.buildOwnerClaimKeys` takes
  // `OwnerClaimKeysParams` (the owner release's read for a constraint whose
  // kept claims exceed one statement), which `./backend` exports: the engine
  // entrypoint, the only one rendering the strategy, gains that one name (+1).
  // The caller transaction root a backend admits its calls on rides in the
  // opaque engine assembly, not on `SqlEngineProfile`, so the profile no
  // longer renders `RootCallAdmission` or its `NativeHandle` (-2).
  "./adapters/drizzle/engine": {
    count: 362,
    sha256: "34bf4c7ae14fd9d1b8935d5f85853b514be8daed0e9a3f457cd9d75feeaeb0a1",
  },
  // #956: the Drizzle index-table types its builders name
  // (`EdgeIndexTable`, `NodeIndexTable`, `NamedSqlWrapper`) are now exported
  // here, where the signatures that name them live, rather than from
  // `/indexes`, whose declaration graph stays free of Drizzle: 24→21.
  "./adapters/drizzle/indexes": {
    count: 21,
    sha256: "7949327562f8f8bfd738f6439a424d88ccd82ac6182724dc755f0eca5bad2944",
  },
  "./adapters/drizzle/postgres": {
    count: 289,
    sha256: "29fbf85cf1135fc4b9d6200364398d0540f8c66d3e61e95d831a326ab1629371",
  },
  // The dedicated working-copy adapter exposes Store and durable strategy
  // signatures, making their portable implementation types transitively
  // visible here. Keep that large type graph isolated from the established
  // PostgreSQL adapter and pin its exact symbol set.
  // `IdentityRestoreBaseline` is the destination snapshot an archival
  // transition restore decides on, named only by the internal
  // `StoreRuntime.readIdentityRestoreBaselineAtTarget` and
  // `importIdentityTransitionsAtTarget`. No entrypoint exports it: `.` and
  // the seven Store-bearing entrypoints (`./adapters/drizzle/postgres/working-copy`,
  // `./graph-merge`, `./interchange`, `./postgres/pglite`, `./profiler`,
  // `./provenance`, `./sqlite/local`) reach it only through the runtime port
  // and carry it as a forgotten name: +1 apiece, no other name moved.
  // Restored identity transitions: `IdentityTransition` became the union of
  // `RecordedIdentityTransition` and `RestoredIdentityTransition`, whose
  // `recorded` is a `RestoredRecordedInstant` (a source graph's instant that
  // `asOfRecorded` refuses at the type level). `.` and `./core` export the
  // new names; the same seven Store-bearing entrypoints reach them only
  // through the identity facade and gain exactly those three forgotten names
  // (+3 apiece), no other name moved.
  // Polymorphic references on every node-reference input: the widened arm is
  // spelled once as the exported `PolymorphicNodeReference`, replacing
  // `SubsumedNodeReference` and its unexported `BrandedNodeReference` helper,
  // and a composition `whole` is typed as the exported `CompositionWholeInput`
  // / `CompositionWholeReference`. The seven Store-bearing entrypoints reach
  // those three names only through `Store` and drop the two old ones: +1
  // apiece (`./graph-merge` and `./provenance` 968→969, `./interchange`
  // 953→954, `./profiler` 955→956, `./sqlite/local` and `./postgres/pglite`
  // 959→960, this one 974→975). `.` exports all three and only loses
  // `BrandedNodeReference`: 559→558.
  // Typed `orderBy` field names: `ExecutableQuery.orderBy` and
  // `QueryBuilder.orderBy` take `AliasOrderField`, which references
  // `NodeOrderField` and `EdgeOrderField`. `.` exports all three; the seven
  // Store-bearing entrypoints reach them only through `Store`: +3 apiece
  // (this one 987→990, `./graph-merge` 976→979, `./interchange` 966→969,
  // `./postgres/pglite` and `./sqlite/local` 972→975, `./profiler`
  // 968→971, `./provenance` 981→984).
  "./adapters/drizzle/postgres/working-copy": {
    count: 1036,
    sha256: "9596c06749eada3bfdc7bae1ca6af41e952088cae5aab0be411b5cafa59fd102",
  },
  "./adapters/drizzle/postgres/pglite": {
    count: 293,
    sha256: "3730b4dfac41977110035dabd540a3f6773f834d2d28578c6001450aea00ad8d",
  },
  "./adapters/drizzle/sqlite": {
    count: 289,
    sha256: "29fbf85cf1135fc4b9d6200364398d0540f8c66d3e61e95d831a326ab1629371",
  },
  "./adapters/drizzle/sqlite/libsql": {
    count: 293,
    sha256: "8d91db53f185a457766ce0ff4cf255f87724e794346b117694ef1dce47b02a2e",
  },
  "./adapters/drizzle/sqlite/local": {
    count: 293,
    sha256: "8d91db53f185a457766ce0ff4cf255f87724e794346b117694ef1dce47b02a2e",
  },
  "./backend": {
    count: 26,
    sha256: "3d657aa71ed47e43904143825eb9a60e957194664a5e4d821f7256b822b350e9",
  },
  "./core": {
    count: 76,
    sha256: "362c035581a11c7e4fe2da2e1b0d2e64b72c44fe5a9ac8a02bbc8ca33fa07c24",
  },
  "./errors": {
    count: 63,
    sha256: "85c010868ed349332ec19860b60db571e04acb67c1fac730a1e1e10aa1576ddd",
  },
  // ExtensionIndexWhere makes NullCheckOp reachable through this entrypoint.
  "./graph-extension": {
    count: 26,
    sha256: "dbee5cd9b5aa53e316cdd6f881152746cfd26fbcd954adf008da183dc16caf37",
  },
  // Paged identity history: `IdentityFacade.transitionsOf` now returns the
  // named `IdentityTransitionHistory` instead of a bare array. The root
  // entrypoint `.` already exports the type directly, so its debt is
  // unchanged; the six entrypoints below reach it only transitively through
  // `Store`'s identity facade and each gains exactly that one name
  // (+1 apiece). Gate: no entrypoint's debt decreased, no seventh entrypoint
  // moved, and the single added symbol at each of the six is
  // `IdentityTransitionHistory`.
  // Delta: `./graph-merge` 774→775, `./interchange` 759→760,
  // `./postgres/pglite` 756→757, `./profiler` 761→762, `./provenance`
  // 767→768, `./sqlite/local` 756→757.
  // MergePlanReadContext derives its read-only surface from the runtime method
  // lists: EDGE_TEMPORAL_READ_NAMES, IDENTITY_READ_NAMES, and NODE_READ_NAMES.
  // These three implementation constants are referenced, not public exports.
  // Exact apply receipts expose TransactionReceipt as a named export here:
  // measured forgotten-export debt drops from 874 to 873, with no new symbols.
  "./graph-merge": {
    count: 1020,
    sha256: "bacdea6f49a15233440160ab35399d8f012b92983395cf6c4223cd9410b28867",
  },
  "./identity": {
    count: 993,
    sha256: "6dec3f4a009346aa94dd92e289e35493844c6036b38a3acde36e3a796bd73b2a",
  },
  "./indexes": {
    count: 33,
    sha256: "339e6eb6c177c4d3c0f5899493b783a882039a4614a3b91571828b39820f0a3a",
  },
  "./interchange": {
    count: 1015,
    sha256: "004287430a6236a1bcec0095559cfa47484675de4022a696c2106e3cbdd03cad",
  },
  "./maintenance": {
    count: 1023,
    sha256: "df368fa034c6c32ab957c7b2feb352fc5ef7e3a74474f01ddbfcbb04aa3d029a",
  },
  "./postgres/pglite": {
    count: 1021,
    sha256: "e97ce3b4264a43e8f393175d20aec4e29ad1c4f8fc8d3301b5a7de372b537c14",
  },
  "./profiler": {
    count: 1015,
    sha256: "004287430a6236a1bcec0095559cfa47484675de4022a696c2106e3cbdd03cad",
  },
  "./provenance": {
    count: 1023,
    sha256: "9f7f3fb293fda4e87e3ef22cc664f8625eadee0babf1c121fbb3ed788fec2221",
  },
  // Declared-alias fragments (#863): `QueryFragment`'s call signature and
  // brand, and `composeFragments`' signature, are typed by private helpers in
  // `query/builder/fragment.ts` (`AddedEntries`, `AliasKindIdentity`,
  // `AnyFragmentShape`, `AnyQueryFragment`, `CollisionErrors`,
  // `ComposeErrors`, `ComposeStep`, `ComposedGraph`, `ComposedNodeAliases`,
  // `ComposedShape`, `CompositionErrors`, `CompositionShape`,
  // `EmptyFragmentRequirements`, `FitReport`, `FragmentFit`,
  // `FragmentFitErrors`, `FragmentShape`, `GraphErrors`, `InvariantShape`,
  // `MergeMaps`, `RequirementErrors`, `RequirementKindErrors`,
  // `ShapeFragment`, `ShapeOf`, `UnionFragmentErrors`): +25. Removing
  // `FlexibleQueryFragment` drops `MergeAliasMaps` and `MergeEdgeAliasMaps`
  // (-2). Delta: `./query` 520→543; no other entrypoint moved.
  "./query": {
    count: 338,
    sha256: "556161b62c2638697f1d7d5cf5c6c298f7427efddaf434d94b3fe9bcfc4229d7",
  },
  // Identity transition log: `ensureSchema`'s inline `{ preloaded?: ... }`
  // options type was extracted into the named (but non-exported)
  // `EnsureSchemaPreloadedOptions` alias so `EnsureSchemaInternalOptions`
  // could extend it for `ensureSchemaInternal` (the new export `store.ts`
  // calls directly with `historyEnabled`, never re-exported from a public
  // entry point). An anonymous inline type never registers as a forgotten
  // export; a named non-exported one used in `ensureSchema`'s public
  // signature does. +1, only on `./schema` — the sole entrypoint that
  // names `ensureSchema`.
  "./schema": {
    count: 1020,
    sha256: "1984c190384ca6f78a75016a2193e2d99c2658b8d6d1e60ed300ce87f3dd25f7",
  },
  // The local interchange loader additionally reaches ImportOptions and
  // ImportOptionsSchema through its public options type.
  "./sqlite/local": {
    count: 1023,
    sha256: "0bbcd685e123c7a60eb409a6a497ded8c282a50d258c93decbb2caef67d85b64",
  },
  "./store": {
    count: 718,
    sha256: "39ed9ebeaba50b8b2ce11598a58095f740e8c57665bcc6b4b76395998b1c7f28",
  },
};

function forgottenExportFingerprint(
  symbols: ReadonlySet<string>,
): ForgottenExportDebt {
  const sorted = [...symbols].toSorted();
  return {
    count: sorted.length,
    sha256: createHash("sha256").update(sorted.join("\n")).digest("hex"),
  };
}

function readForgottenExportSymbol(message: string): string {
  const match = /The symbol "([^"]+)" needs to be exported/.exec(message);
  if (match?.[1] === undefined) {
    throw new Error(`Unexpected ae-forgotten-export message: ${message}`);
  }
  return match[1];
}

function resolveTypesPath(typesPath: string): string {
  return path.resolve(PACKAGE_FOLDER, typesPath);
}

async function loadPackageManifest(): Promise<PackageManifest> {
  const source = await readFile(PACKAGE_JSON_PATH, "utf8");
  return JSON.parse(source) as PackageManifest;
}

async function removeStaleReports(
  folder: string,
  expectedReportFiles: ReadonlySet<string>,
): Promise<readonly string[]> {
  const files = await readdir(folder);
  const stale = files.filter(
    (file) => file.endsWith(".api.md") && !expectedReportFiles.has(file),
  );
  await Promise.all(stale.map((file) => unlink(path.join(folder, file))));
  return stale;
}

function stableApiReport(source: string): string {
  const normalized = source.replaceAll("\r\n", "\n");
  const appendixIndex = normalized.indexOf(DIAGNOSTIC_APPENDIX_MARKER);
  const report =
    appendixIndex === -1 ? normalized : normalized.slice(0, appendixIndex);
  return `${report.trimEnd()}\n`;
}

async function normalizeCheckedInReport(reportFileName: string): Promise<void> {
  const reportPath = path.join(REPORT_FOLDER, reportFileName);
  const source = await readFile(reportPath, "utf8");
  await writeFile(reportPath, stableApiReport(source));
}

async function verifyReport(reportFileName: string): Promise<boolean> {
  const [expected, actual] = await Promise.all([
    readFile(path.join(REPORT_FOLDER, reportFileName), "utf8"),
    readFile(path.join(VERIFY_REPORT_FOLDER, reportFileName), "utf8"),
  ]);
  const stableExpected = stableApiReport(expected);
  const stableActual = stableApiReport(actual);
  if (stableExpected === stableActual) return true;
  await printReportDifference(reportFileName, stableExpected, stableActual);
  return false;
}

const REPORT_DIFF_LINE_CAP = 400;

/**
 * Prints the normalized unified diff between the checked-in report and the
 * freshly generated one, so a CI failure names the contract change instead
 * of only the file. Capped, since a report is thousands of lines.
 */
async function printReportDifference(
  reportFileName: string,
  expected: string,
  actual: string,
): Promise<void> {
  const expectedPath = path.join(
    VERIFY_REPORT_FOLDER,
    `${reportFileName}.checked-in.normalized`,
  );
  const actualPath = path.join(
    VERIFY_REPORT_FOLDER,
    `${reportFileName}.generated.normalized`,
  );
  await Promise.all([
    writeFile(expectedPath, expected),
    writeFile(actualPath, actual),
  ]);
  const diff = spawnSync(
    "git",
    [
      "diff",
      "--no-index",
      "--no-color",
      "--unified=3",
      expectedPath,
      actualPath,
    ],
    { encoding: "utf8" },
  );
  const lines = diff.stdout.split("\n");
  const shown = lines.slice(0, REPORT_DIFF_LINE_CAP).join("\n");
  const omitted = Math.max(0, lines.length - REPORT_DIFF_LINE_CAP);
  console.error(shown);
  if (omitted > 0) console.error(`... ${omitted} more diff lines omitted.`);
}

async function run(): Promise<void> {
  const localBuild = process.argv.includes("--local");
  const manifest = await loadPackageManifest();
  const baseConfig = ExtractorConfig.loadFile(EXTRACTOR_CONFIG_PATH);
  const reports = Object.entries(manifest.exports).map(
    ([exportPath, exported]) => {
      const reportName = reportNameForExport(exportPath);
      return {
        exportPath,
        mainEntryPointFilePath: resolveTypesPath(exported.types),
        reportFileName: `${reportName}.api.md`,
      } as const;
    },
  );
  // The extractor bundles its own compiler, and TypeScript 6 no longer loads
  // every installed `@types` package unless it is named. The declarations use
  // Node globals such as `AbortSignal`.
  const overrideTsconfig = {
    extends: path.join(PACKAGE_FOLDER, "tsconfig.json"),
    compilerOptions: { types: ["node"] },
    include: [],
    files: reports.map((report) => report.mainEntryPointFilePath),
  };
  const expectedReportFiles: ReadonlySet<string> = new Set<string>(
    reports.map((report) => report.reportFileName),
  );

  if (localBuild) {
    const removed = await removeStaleReports(
      REPORT_FOLDER,
      expectedReportFiles,
    );
    for (const file of removed) console.log(`Removed stale API report ${file}`);
  } else {
    await mkdir(VERIFY_REPORT_FOLDER, { recursive: true });
    await removeStaleReports(VERIFY_REPORT_FOLDER, expectedReportFiles);
  }

  let failed = false;
  for (const report of reports) {
    console.log(`API report: ${report.exportPath}`);
    const apiReport = baseConfig.apiReport;
    if (apiReport === undefined) {
      throw new Error("api-extractor.json must define apiReport settings.");
    }
    const extractorMessageReporting =
      baseConfig.messages?.extractorMessageReporting ?? {};
    const config = ExtractorConfig.prepare({
      configObject: {
        ...baseConfig,
        mainEntryPointFilePath: report.mainEntryPointFilePath,
        compiler: { ...baseConfig.compiler, overrideTsconfig },
        apiReport: {
          ...baseConfig.apiReport,
          enabled: apiReport.enabled,
          reportFileName: report.reportFileName,
          reportFolder: localBuild ? REPORT_FOLDER : VERIFY_REPORT_FOLDER,
        },
        messages: {
          ...baseConfig.messages,
          extractorMessageReporting: {
            ...extractorMessageReporting,
            [ExtractorMessageId.ForgottenExport]: {
              addToApiReportFile: false,
              logLevel: ExtractorLogLevel.Warning,
            },
          },
        },
      },
      configObjectFullPath: EXTRACTOR_CONFIG_PATH,
      packageJsonFullPath: PACKAGE_JSON_PATH,
    });
    const forgottenExports = new Set<string>();
    const result = Extractor.invoke(config, {
      localBuild: true,
      printApiReportDiff: false,
      showVerboseMessages: false,
      messageCallback(message) {
        if (message.messageId !== "ae-forgotten-export") return;
        forgottenExports.add(readForgottenExportSymbol(message.text));
        message.handled = true;
      },
    });
    failed ||= !result.succeeded;
    const actualDebt = forgottenExportFingerprint(forgottenExports);
    const expectedDebt =
      FORGOTTEN_EXPORT_DEBT[report.exportPath] ?? EMPTY_FORGOTTEN_EXPORT_DEBT;
    if (
      actualDebt.count !== expectedDebt.count ||
      actualDebt.sha256 !== expectedDebt.sha256
    ) {
      failed = true;
      console.error(
        `Forgotten-export debt changed for ${report.exportPath}: ${JSON.stringify(actualDebt)}.`,
      );
      console.error(`Symbols: ${[...forgottenExports].toSorted().join(", ")}`);
    }
    if (localBuild) {
      await normalizeCheckedInReport(report.reportFileName);
    } else if (!(await verifyReport(report.reportFileName))) {
      failed = true;
      console.error(
        `API report changed: ${report.reportFileName}. Run pnpm api-report:update and review the contract diff.`,
      );
    }
  }

  if (!localBuild) {
    const files = await readdir(REPORT_FOLDER);
    const stale = files.filter(
      (file) => file.endsWith(".api.md") && !expectedReportFiles.has(file),
    );
    if (stale.length > 0) {
      failed = true;
      console.error(
        `Stale API reports are checked in: ${stale.join(", ")}. Run pnpm api-report:update.`,
      );
    }
  }

  if (failed) process.exitCode = 1;
}

await run();
