/**
 * The dispatch facade: how Store, query, schema, identity, graph-merge and
 * interchange code sends a statement, tests a member's presence, and reads a
 * backend's facts, by key, through one surface. Frozen with the kernel API
 * (`src/backend/kernel/api.ts`); until the kernel lands, every entry runs
 * over today's call layer, and `StatementSource` keeps a legacy arm for
 * backend-typed values that call sites have not converted yet.
 */
import { CompilerInvariantError } from "../errors";
import type { CompiledRowsSql } from "../query/sql-intent";
import { STORE_KERNEL, storeStatementError } from "../store/kernel-binding";
import type * as SessionScope from "../store/operation-scope";
import {
  isRootBackend,
  kernelOperationOf,
  overlayOperation,
  overlayStatementOperation,
  statementHandle,
  type StatementKeys,
  type StatementOperation,
  storeOperationOf,
  unkeyedSource,
  unoverlaidStatementOperation,
} from "../store/operation-scope";
import { createDataKeyedBag } from "../utils/object";
import type { CatalogIndexBehavior } from "./capabilities/catalog";
import type { EngineRecordedTimeMembers } from "./capabilities/recorded-time";
import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
  type WriteFencePlan,
} from "./capabilities/write-fence";
import type {
  CapabilityAttestation,
  // eslint-disable-next-line unicorn/name-replacements -- the frozen kernel API's name
  DispatchArgs,
  DispatchKey,
  DispatchResult,
  KernelOperation,
  OverrideTable,
  PlainDispatchKey,
  PortKey,
} from "./kernel/api";
import type { ReadDispatchKey } from "./member-access";
import {
  type BundledNodeSetUpdateKey,
  isBundledNodeSetUpdateMember,
} from "./node-set-update-bindings";
import {
  callStatementMember,
  hasStatementMember,
  statementMemberValue,
} from "./statement-members";
import { isPromiseLike } from "./transaction-gateway";
import type {
  BackendIdentity,
  GraphBackend,
  GraphCommandPort,
  GraphCommandSession,
  SqlCompilationBackend,
  TrustedImportSession,
} from "./types";

/** An operation a call holds: never inspected, stored, or constructed by its holder. */
export type Operation = StatementOperation;

/**
 * A backend-typed value a call site has not converted to an operation yet:
 * the backend's identity and compilation, and at least one statement member.
 * Deleted with the legacy arm.
 */
export type LegacyStatementSource = Readonly<
  BackendIdentity & SqlCompilationBackend
> &
  (
    | Pick<GraphBackend, "getNode">
    | Pick<GraphBackend, "insertNode">
    | Pick<GraphBackend, "execute">
  );

/** What a statement is sent through. */
export type StatementSource = Operation | LegacyStatementSource;

/**
 * A source that may dispatch or test only `K`. A whole operation (and, until
 * C6b, a legacy backend value) is admitted as is. Inside a body typed
 * `KeyedSource<K>`, the phantom arm is what refuses any key outside `K`: a
 * union is assignable only if every arm is, and `StatementKeys<K>` is not
 * assignable to `StatementKeys<K2>` unless `K2 ⊆ K`.
 */
export type KeyedSource<K extends DispatchKey> =
  StatementSource | StatementKeys<K>;

/** A source that may dispatch or test only the read members. */
export type ReadSource = KeyedSource<ReadDispatchKey>;

/** What facts are read from. */
export type BackendFactsSource = StatementSource | GraphBackend;

/** A backend's facts, as the backend a source's statements go through holds them. */
export type BackendFacts = Readonly<{
  dialect: GraphBackend["dialect"];
  capabilities: GraphBackend["capabilities"];
  tableNames: GraphBackend["tableNames"];
  fulltextStrategy: GraphBackend["fulltextStrategy"];
  vectorStrategy: GraphBackend["vectorStrategy"];
  fenceSql: GraphBackend["fenceSql"];
  compileSql: GraphBackend["compileSql"];
  commandSession: GraphCommandSession | undefined;
  catalogIndexBehavior: CatalogIndexBehavior | undefined;
  recordedTimeSource: EngineRecordedTimeMembers["source"] | undefined;
  /** `resolveWriteFencePlan` on the backend the source's statements go through. */
  writeFencePlan: WriteFencePlan;
  /** `isFirstPartyFactory` on the same object. */
  firstPartyFactory: boolean;
}>;

type TrustedImportOptions = Parameters<
  NonNullable<GraphBackend["trustedImport"]>
>[1];

type FactsTarget = Readonly<
  BackendIdentity &
    SqlCompilationBackend &
    Partial<Pick<GraphBackend, "commands" | "catalog" | "recordedTime">>
>;

/** Sends `key`'s statement through `source`. */
export function dispatch<Row>(
  source: KeyedSource<"execute">,
  key: "execute",
  query: CompiledRowsSql,
): Promise<readonly Row[]>;
export function dispatch<Row>(
  source: KeyedSource<"executeRaw">,
  key: "executeRaw",
  sqlText: string,
  params: readonly unknown[],
): Promise<readonly Row[]>;
export function dispatch<T>(
  source: KeyedSource<"trustedImport">,
  key: "trustedImport",
  fn: (session: TrustedImportSession) => Promise<T>,
  options?: TrustedImportOptions,
): Promise<T>;
export function dispatch<K extends PlainDispatchKey>(
  source: KeyedSource<NoInfer<K>>,
  key: K,
  ...args: DispatchArgs<K>
): DispatchResult<K>;
export function dispatch(
  source: KeyedSource<never>,
  key: DispatchKey,
  ...args: readonly unknown[]
): unknown {
  const unkeyed = unkeyedSource(source);
  const operation = kernelOperationOf(unkeyed);
  return operation === undefined ?
      callStatementMember(statementHandle(unkeyed), key, args)
    : dispatchAndMap(operation, unkeyed, key, args);
}

/** The Operation arm shared by direct and bound dispatch, including rejected promises. */
function dispatchAndMap<K extends PlainDispatchKey>(
  operation: KernelOperation,
  source: StatementSource,
  key: K,
  args: DispatchArgs<K>,
): DispatchResult<K>;
function dispatchAndMap(
  operation: KernelOperation,
  source: StatementSource,
  key: DispatchKey,
  args: readonly unknown[],
): unknown;
function dispatchAndMap(
  operation: KernelOperation,
  source: StatementSource,
  key: DispatchKey,
  args: readonly unknown[],
): unknown {
  try {
    const result: unknown = Reflect.apply(STORE_KERNEL.dispatch, STORE_KERNEL, [
      operation,
      key,
      ...args,
    ]);
    if (isPromiseLike(result)) {
      return result.then(undefined, (error: unknown) => {
        throw mapStatementError(error, source, key, args);
      });
    }
    return result;
  } catch (error) {
    throw mapStatementError(error, source, key, args);
  }
}

function mapStatementError(
  error: unknown,
  source: StatementSource,
  key: DispatchKey,
  args: readonly unknown[],
): unknown {
  const operation = storeOperationOf(source);
  return error instanceof Error && operation !== undefined ?
      storeStatementError(error, operation, key, args)
    : error;
}

/**
 * Whether `key`'s member on the backend `source`'s statements go through is
 * a function, read once. Bag keys read the bag, then the member. Overrides
 * never make a key present.
 */
export function hasStatement<K extends DispatchKey>(
  source: KeyedSource<NoInfer<K>>,
  key: K,
): boolean {
  const unkeyed = unkeyedSource(source);
  const operation = kernelOperationOf(unkeyed);
  return operation === undefined ?
      hasStatementMember(statementHandle(unkeyed), key)
    : STORE_KERNEL.hasStatement(operation, key);
}

/** Presence facts on a pooled root, without entering a statement call. */
export function rootBackendCapabilityFacts(backend: GraphBackend): Readonly<{
  executeDdl: boolean;
  executeTemporaryStatement: boolean;
  findActiveEdgesBySourceV1: boolean;
  findEdgesByMatchIdentity: boolean;
}> {
  return {
    executeDdl: hasStatementMember(backend, "executeDdl"),
    executeTemporaryStatement: hasStatementMember(
      backend,
      "executeTemporaryStatement",
    ),
    findActiveEdgesBySourceV1: hasStatementMember(
      backend,
      "findActiveEdgesBySourceV1",
    ),
    findEdgesByMatchIdentity: hasStatementMember(
      backend,
      "findEdgesByMatchIdentity",
    ),
  };
}

/** A plain, top-level member whose call needs no implicit session argument. */
type BindableStatementKey = Exclude<PlainDispatchKey, PortKey>;

/** What a binding holds for `K`: the function `dispatch(source, K, …)` calls. */
export type StatementCallable<K extends BindableStatementKey> = (
  ...args: DispatchArgs<K>
) => DispatchResult<K>;

/**
 * The function `dispatch(source, key, …)` calls, resolved once, or
 * `undefined` when it is not a function. A holder that calls one member many
 * times (a bundle binding) calls the member itself, with nothing in between.
 * K1-3 re-points this with `dispatch`.
 */
export function statementMember<K extends BindableStatementKey>(
  source: KeyedSource<NoInfer<K>>,
  key: K,
): StatementCallable<K> | undefined {
  const unkeyed = unkeyedSource(source);
  const operation = kernelOperationOf(unkeyed);
  if (operation !== undefined) {
    if (!STORE_KERNEL.hasStatement(operation, key)) return undefined;
    return (...args: DispatchArgs<K>): DispatchResult<K> =>
      dispatchAndMap(operation, unkeyed, key, args);
  }
  const member = statementMemberValue(statementHandle(unkeyed), key);
  // This module is the mint: a plain key's member is the function dispatch
  // calls, and its type is the key's dispatch signature.
  return typeof member === "function" ?
      (member as StatementCallable<K>)
    : undefined;
}

/** Resolve a bundle's members through one statement handle, or name its first missing member.
 * K1-3 re-pointed: one facade closure per Operation member.
 */
export function statementMembers<M extends BindableStatementKey>(
  source: KeyedSource<NoInfer<M>>,
  names: readonly M[],
): Readonly<{ bound: Record<string, unknown> }> | Readonly<{ missing: M }> {
  const unkeyed = unkeyedSource(source);
  const operation = kernelOperationOf(unkeyed);
  const handle = operation === undefined ? statementHandle(unkeyed) : undefined;
  const bound = createDataKeyedBag<unknown>();
  for (const name of names) {
    const member =
      handle === undefined ?
        statementMember(source, name)
      : statementMemberValue(handle, name);
    if (typeof member !== "function") return { missing: name };
    bound[name] = member;
  }
  return { bound };
}

/**
 * Whether the member `dispatch(source, key, …)` would call is the bundled
 * adapter's own set-update member: false for a custom backend's member, and
 * false when an override replaces it on `source`.
 */
export function isBundledStatement(
  source: StatementSource,
  key: BundledNodeSetUpdateKey,
): boolean {
  const operation = kernelOperationOf(source);
  if (operation !== undefined) {
    if (operation.overrides.some((table) => Object.hasOwn(table, key))) {
      return false;
    }
    const member = statementMemberValue(operation.scope.backend, key);
    return typeof member === "function" && isBundledNodeSetUpdateMember(member);
  }
  const member = statementMemberValue(statementHandle(source), key);
  return typeof member === "function" && isBundledNodeSetUpdateMember(member);
}

/** A set-update member's admission and deferred call over one resolved handle. */
export type NodeSetUpdateMember<K extends BundledNodeSetUpdateKey> = Readonly<{
  present: boolean;
  bundled: boolean;
  facts: BackendFacts;
  execute: (...args: DispatchArgs<K>) => DispatchResult<K>;
}>;

/** Resolve a set-update member through the facade's kernel-aware operations. @internal */
export function resolveNodeSetUpdateMember<K extends BundledNodeSetUpdateKey>(
  source: KeyedSource<NoInfer<K>>,
  key: K,
): NodeSetUpdateMember<K> {
  return {
    // eslint-disable-next-line no-restricted-syntax -- This facade forwards the caller's constrained set-update key.
    present: hasStatement(source, key),
    get bundled() {
      return isBundledStatement(unkeyedSource(source), key);
    },
    get facts() {
      return operationFacts(source);
    },
    execute: (...args: DispatchArgs<K>): DispatchResult<K> => {
      // eslint-disable-next-line no-restricted-syntax -- This facade forwards the caller's constrained set-update key.
      return dispatch(source, key, ...args);
    },
  };
}

/** The write-fence plan of the backend `source`'s statements go through. */
export function operationWriteFencePlan(
  source: BackendFactsSource | KeyedSource<never>,
  /** @internal Already resolved statement handle. */
  target: FactsTarget = statementHandle(unkeyedSource(source)),
): WriteFencePlan {
  return resolveWriteFencePlan(target);
}

/** The facts of the backend `source`'s statements go through, read when each is read. */
export function operationFacts(
  source: BackendFactsSource | KeyedSource<never>,
  /** @internal Already resolved statement handle. */
  target: FactsTarget = statementHandle(unkeyedSource(source)),
): BackendFacts {
  return {
    get dialect() {
      return target.dialect;
    },
    get capabilities() {
      return target.capabilities;
    },
    get tableNames() {
      return target.tableNames;
    },
    get fulltextStrategy() {
      return target.fulltextStrategy;
    },
    get vectorStrategy() {
      return target.vectorStrategy;
    },
    get fenceSql() {
      return target.fenceSql;
    },
    get compileSql() {
      return target.compileSql;
    },
    get commandSession() {
      return target.commands?.session;
    },
    get catalogIndexBehavior() {
      return target.catalog?.indexBehavior;
    },
    get recordedTimeSource() {
      return target.recordedTime?.source;
    },
    get writeFencePlan() {
      return operationWriteFencePlan(source, target);
    },
    get firstPartyFactory() {
      return isFirstPartyFactory(target);
    },
  };
}

/**
 * The object graph-write fence evidence on a source is bound to, with the two
 * facts the fence plan reads: the backend the source's statements go through,
 * the same object a caller passing `operation.backend` hands the fence chain
 * today. `clock.ts` only. C6b replaces it with kernel evidence.
 */
export type FenceTarget = Readonly<
  Pick<GraphBackend, "capabilities" | "dialect">
>;

/** The backend `source`'s statements go through, as fence evidence binds to it. */
export function fenceTargetOf(source: StatementSource): FenceTarget {
  return statementHandle(source);
}

/**
 * The command port of the backend `source`'s statements go through. Read it
 * once per command: a backend may hand out a new transparent wrapper on every
 * read. `clock.ts` only.
 */
export function graphCommandPortOf(source: StatementSource): GraphCommandPort {
  const target: FactsTarget = statementHandle(source);
  const port = target.commands;
  if (port === undefined) {
    throw new CompilerInvariantError(
      "A graph-write fence source has no graph command port.",
      { dialect: target.dialect },
    );
  }
  return port;
}

/**
 * The same call's operation with `table` innermost. `"restate"`: the
 * overrides uphold the base's capabilities. `"attenuate"`: capabilities are
 * withdrawn or lowered as the overridden keys require
 * (`capability-attenuation.ts`).
 */
export function withOverrides(
  operation: SessionScope.Operation,
  table: OverrideTable,
  attestation: CapabilityAttestation,
): SessionScope.Operation;
export function withOverrides(
  operation: Operation,
  table: OverrideTable,
  attestation: CapabilityAttestation,
): Operation;
export function withOverrides(
  operation: Operation,
  table: OverrideTable,
  attestation: CapabilityAttestation,
): Operation {
  const restates = attestation === "restate";
  return isRootBackend(operation) ?
      overlayStatementOperation(operation, table, restates)
    : overlayOperation(operation, table, restates);
}

/** The same call's operation with no overrides, session tables included. */
export function unoverlaid(operation: Operation): Operation {
  return unoverlaidStatementOperation(operation);
}
