/**
 * The kernel API's type-level freeze, checked by `pnpm typecheck`. A change
 * to `GraphBackend`, the member classes or the kernel API that moves any key
 * fails here and must be re-ratified. Each `@ts-expect-error` line is
 * load-bearing: if the call below it starts compiling, tsc reports the
 * directive as unused.
 */
import type {
  CaptureOverrideTable,
  ControlKey,
  // eslint-disable-next-line unicorn/name-replacements -- the frozen kernel API's name
  DispatchArgs,
  DispatchKey,
  DispatchResult,
  GenericDispatchKey,
  Kernel,
  KernelOperation,
  KernelScope,
  KernelSession,
  NonDispatchedKey,
  OptionalDispatchKey,
  OverrideTable,
  PortKey,
  StatementKey,
  UnitState,
} from "../../src/backend/kernel/api";
import type { GraphBackend, GraphCommandResult } from "../../src/backend/types";
import type { SqlFragment } from "../../src/query/sql-fragment";
import type { CompiledRowsSql } from "../../src/query/sql-intent";
import { asCompiledSelectSql } from "../../src/query/sql-intent";
import type {
  FROZEN_DISPATCH_KEYS,
  FROZEN_GENERIC_KEYS,
  FROZEN_OPTIONAL_KEYS,
} from "./frozen-keys";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true
  : false;
type Assert<T extends true> = T;

type FunctionKeysOf<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (
    (this: void, ...args: never[]) => unknown
  ) ?
    K
  : never;
}[keyof T] &
  string;

export type Frozen = [
  // The whole dispatch surface, its optional part and its generic part equal the frozen lists.
  Assert<Equal<DispatchKey, (typeof FROZEN_DISPATCH_KEYS)[number]>>,
  Assert<Equal<OptionalDispatchKey, (typeof FROZEN_OPTIONAL_KEYS)[number]>>,
  Assert<Equal<GenericDispatchKey, (typeof FROZEN_GENERIC_KEYS)[number]>>,
  // Partition: every function member of GraphBackend is dispatched or explicitly not.
  Assert<
    Equal<
      Exclude<
        FunctionKeysOf<GraphBackend>,
        StatementKey | ControlKey | NonDispatchedKey
      >,
      never
    >
  >,
  Assert<Equal<Extract<StatementKey, ControlKey>, never>>,
  // P0-1: lockNodes is control, overridable by the general table, never by capture.
  Assert<Equal<Extract<"lockNodes", ControlKey>, "lockNodes">>,
  Assert<Equal<Extract<"lockNodes", keyof OverrideTable>, "lockNodes">>,
  Assert<Equal<NonNullable<CaptureOverrideTable["lockNodes"]>, never>>,
  Assert<
    Equal<
      Extract<"commands.execute", keyof CaptureOverrideTable>,
      "commands.execute"
    >
  >,
  // Capture refuses raw writes on its surface (`rawWriteGuards`), so those two are capture keys.
  Assert<
    Equal<
      NonNullable<CaptureOverrideTable["executeStatement"]> extends never ?
        false
      : true,
      true
    >
  >,
  // P0-3: executable ports are keys; port facts are not.
  Assert<
    Equal<
      Extract<
        "commands.execute" | "catalog.dropInvalidIndex" | "catalog.tablesExist",
        PortKey
      >,
      "commands.execute" | "catalog.dropInvalidIndex" | "catalog.tablesExist"
    >
  >,
  Assert<
    Equal<
      Extract<
        "commands.session" | "catalog.indexBehavior" | "recordedTime.source",
        DispatchKey
      >,
      never
    >
  >,
  // P0-5: optional members stay optional.
  Assert<
    Equal<
      Extract<"insertNodeIfAbsent", OptionalDispatchKey>,
      "insertNodeIfAbsent"
    >
  >,
  Assert<
    Equal<
      Extract<
        | "tableExists"
        | "executeSchemaDdl"
        | "deleteSchemaVectorSlotContribution",
        OptionalDispatchKey
      >,
      "tableExists" | "executeSchemaDdl" | "deleteSchemaVectorSlotContribution"
    >
  >,
  Assert<Equal<DispatchArgs<"executeSchemaDdl">, [ddl: string]>>,
  Assert<Equal<DispatchResult<"tableExists">, Promise<boolean>>>,
  // Arguments and results come from the member; session-taking ports drop the session.
  Assert<Equal<DispatchArgs<"getNode">, Parameters<GraphBackend["getNode"]>>>,
  Assert<
    Equal<DispatchResult<"commands.execute">, Promise<GraphCommandResult>>
  >,
  Assert<Equal<DispatchArgs<"lineage.revision">, []>>,
  Assert<Equal<DispatchArgs<"lineage.changesSince">["length"], 2>>,
];

declare const kernel: Kernel;
declare const operation: KernelOperation;
declare const session: KernelSession;
declare const broad: OverrideTable;
declare const fragment: SqlFragment;
declare const lockNodes: NonNullable<OverrideTable["lockNodes"]>;
declare const insertNode: NonNullable<CaptureOverrideTable["insertNode"]>;

// ---------------------------------------------------------------------------
// Typed rows survive dispatch and overrides.
// ---------------------------------------------------------------------------

/** `RawNodeSnapshotRow`, copied from `src/identity/service-read.ts` (file-local there). */
type RawNodeSnapshotRow = Readonly<{
  kind: string;
  id: string;
  valid_from: unknown;
  valid_to: unknown;
  created_at: unknown;
  deleted_at: unknown;
}>;

/** A `target.execute<Row>(q)` read converted to `dispatch<Row>(source, "execute", q)`. */
export async function readNodeSnapshots(): Promise<readonly string[]> {
  const rows = await kernel.dispatch<RawNodeSnapshotRow>(
    operation,
    "execute",
    asCompiledSelectSql(fragment),
  );
  return rows.map((row) => `${row.kind}:${row.id}`);
}

export type TypedRows = [
  Assert<
    Equal<ReturnType<typeof readNodeSnapshots>, Promise<readonly string[]>>
  >,
];

export const executeRows: Promise<readonly Readonly<{ id: string }>[]> =
  kernel.dispatch<Readonly<{ id: string }>>(
    operation,
    "execute",
    asCompiledSelectSql(fragment),
  );
export const rawRows: Promise<readonly Readonly<{ n: number }>[]> =
  kernel.dispatch<Readonly<{ n: number }>>(
    operation,
    "executeRaw",
    "select 1 as n",
    [],
  );
export const imported: Promise<number> = kernel.dispatch(
  operation,
  "trustedImport",
  () => Promise.resolve(1),
);

// An override of a generic key stays generic: it forwards the caller's row type.
export const genericOverride: OverrideTable = {
  execute: <Row>(
    next: (query: CompiledRowsSql) => Promise<readonly Row[]>,
    query: CompiledRowsSql,
  ) => next(query),
};

// @ts-expect-error -- a row-typed result is not assignable from another row type.
export const wrongRows: Promise<readonly Readonly<{ id: number }>[]> =
  kernel.dispatch<Readonly<{ id: string }>>(
    operation,
    "execute",
    asCompiledSelectSql(fragment),
  );

// ---------------------------------------------------------------------------
// Capture's narrow table cannot carry a control key, however typed.
// ---------------------------------------------------------------------------

kernel.installSessionCaptureOverrides(session, { insertNode });
const narrowTable: CaptureOverrideTable = { insertNode };
kernel.installSessionCaptureOverrides(session, narrowTable);

// @ts-expect-error -- a fresh literal with a control key.
kernel.installSessionCaptureOverrides(session, { insertNode, lockNodes });

// @ts-expect-error -- a variable typed as the broad table.
kernel.installSessionCaptureOverrides(session, broad);

// @ts-expect-error -- laundering by annotation: the broad table is not assignable to the narrow one.
export const laundered: CaptureOverrideTable = broad;

const structural = { insertNode, lockNodes };
// @ts-expect-error -- a variable of an inferred structural type with an extra control key.
kernel.installSessionCaptureOverrides(session, structural);

const withFact = { insertNode, capabilities: {} };
// @ts-expect-error -- a non-key member (today's overlays carry `capabilities`): the exact-key generic refuses it.
kernel.installSessionCaptureOverrides(session, withFact);

// A successful rollback hands back the new-epoch operation (N1); `aborted` is a unit state (N4).
export async function retryAfterRollback(
  child: KernelOperation,
): Promise<KernelOperation | undefined> {
  const outcome = await kernel.rollbackUnit(child);
  return outcome.result === "ok" ? outcome.operation : undefined;
}
export type UnitStates = [
  Assert<Equal<Extract<UnitState, "aborted">, "aborted">>,
];

// A call ends with how it settled; the kernel derives the result (K1-2).
kernel.endCallSettled(operation, "threw", "no");
// @ts-expect-error -- a call result is the kernel's to derive, not the caller's.
kernel.endCallSettled(operation, "failure", "no");

// The kernel names no command session (K-O19): a scope carries none, and a
// generation opens without one.
export type NoCommandSession = [
  Assert<Equal<Extract<"session", keyof KernelScope>, never>>,
  Assert<Equal<Parameters<Kernel["openGeneration"]>["length"], 4>>,
];

// Operation-level capture does not exist: the only capture installer is the session's.
export type NoOperationCapture = [
  Assert<Equal<Extract<"withCaptureOverrides", keyof Kernel>, never>>,
];

// There is no cross-copy entry. The port's only question is whether a value is this kernel's operation.
export type NoCrossCopyEntry = [
  Assert<
    Equal<Extract<"enterForeign" | "withForeignCall", keyof Kernel>, never>
  >,
];
export function portOperation(value: unknown): KernelOperation | undefined {
  return kernel.isKernelOperation(value) ? value : undefined;
}

// The general table still takes control keys, with an explicit capability attestation.
export const validation = kernel.withOverrides(
  operation,
  { lockNodes },
  "attenuate",
);
// @ts-expect-error -- the attestation is required.
kernel.withOverrides(operation, { lockNodes });

// KT-5(t5): schema-write members retain their own argument and result types.
export function schemaWriteDispatchTypes(): {
  exists: Promise<boolean>;
  ddl: Promise<void>;
} {
  const exists: Promise<boolean> = kernel.dispatch(
    operation,
    "tableExists",
    "t",
  );
  const ddl: Promise<void> = kernel.dispatch(
    operation,
    "executeSchemaDdl",
    "d",
  );
  kernel.hasStatement(operation, "deleteSchemaVectorSlotContribution");
  // @ts-expect-error -- DDL is a string, not a number.
  void kernel.dispatch(operation, "executeSchemaDdl", 1);
  return { exists, ddl };
}

// KT-5(j): required statement keys are accepted; transaction control is not dispatched.
kernel.hasStatement(operation, "getNode");
// @ts-expect-error -- transaction is a non-dispatched backend entry.
kernel.hasStatement(operation, "transaction");
