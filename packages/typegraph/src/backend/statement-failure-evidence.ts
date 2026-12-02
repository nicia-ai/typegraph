/**
 * What a failed statement did to the transaction session it ran on, as
 * evidence the layer that ran the statement attaches to the error.
 *
 * Two kinds of evidence exist:
 *
 * - An **abort receipt**: PostgreSQL rejected the statement with a server
 *   error, which aborts the innermost savepoint ESTABLISHED on the
 *   connection ({@link establishSavepoint}), whose `ROLLBACK TO` can still
 *   recover it, or the whole transaction when none is. A unit held for
 *   admission whose `SAVEPOINT` has not succeeded yet (its pre-savepoint
 *   reads, or that statement itself) protects nothing: its failure aborts
 *   the transaction. A server error that ends the session itself aborts the
 *   transaction whatever is established. Minted by the PostgreSQL
 *   transaction session for every statement it admits
 *   ({@link observePostgresStatementFailure}).
 * - **Restoration evidence**: the scope the failure escaped from opened a
 *   savepoint before its first statement and rolled back to it afterwards, so
 *   the session is back at the state the scope began in and whatever the
 *   failure aborted inside it no longer is. Minted where a member restores
 *   its own savepoint: `runSessionSavepoint` (the session atomic batch, and
 *   every unit that runs through it) and the PostgreSQL engine savepoint unit
 *   (`openPostgresEngineTransaction`). It supersedes an abort receipt the
 *   same error already carries.
 *
 * A failure with no evidence is undetermined, never assumed live or aborted:
 * a driver-side error (no SQLSTATE: a lost connection, or a value the driver
 * refused to serialize before sending anything) may have ended the session
 * or left it untouched, and only a later statement can tell.
 *
 * Evidence is kept in a module-private side table keyed by the error object,
 * not on a property of the error: a property, even under an unregistered
 * symbol, is enumerable through `Object.getOwnPropertySymbols` and can be
 * copied onto another error by a decorator, while this table can be neither
 * read nor written outside this module. Each entry is bound to the native
 * transaction that earned it (`NativeTransactionState`), so an error carried
 * from one transaction into another reads as undetermined there. A second
 * loaded copy of TypeGraph has a table of its own, so evidence never crosses
 * package copies: the reader sees an undetermined failure, the safe side.
 */
import type { NativeTransactionState } from "../store/native-transaction-state";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { errorChain } from "../utils/sql-errors";

/** The level of the transaction a PostgreSQL server error aborted. */
export type StatementAbortLevel =
  | Readonly<{ scope: "transaction" }>
  | (Readonly<{
      scope: "unit";
      /** How many savepoints were established, this innermost one included. */
      depth: number;
    }> &
      EstablishedSavepoint);

/** A savepoint established on a native transaction's connection. */
export type EstablishedSavepoint =
  NativeTransactionState["establishedSavepoints"][number];

/** The scope that rolled its own savepoint back after a failure. */
export type StatementRestoration =
  | Readonly<{
      /** A scope run by `runSessionSavepoint`, under its own savepoint name. */
      restoredBy: "session-savepoint";
      savepoint: string;
    }>
  | Readonly<{
      /** An engine savepoint unit, whose savepoint the driver names. */
      restoredBy: "engine-unit";
    }>;

/** What a failed statement did to its session, as the layer that ran it saw. */
export type StatementFailureEvidence =
  | Readonly<{
      kind: "aborted";
      /** The server's SQLSTATE for the failure. */
      sqlState: string;
      level: StatementAbortLevel;
    }>
  | (Readonly<{ kind: "restored" }> & StatementRestoration);

type EvidenceEntry = Readonly<{
  evidence: StatementFailureEvidence;
  generation: NativeTransactionState;
}>;

/**
 * The side tables of this module, shared across package copies (ESM and
 * CJS), like the statement brands: a failure one copy's layer recorded is
 * read by another copy's gateway, and a savepoint one copy established is
 * counted by another copy's classification.
 */
type StatementFailureEvidenceTables = Readonly<{
  evidence: WeakMap<object, EvidenceEntry>;
  establishedDepths: WeakMap<EstablishedSavepoint, number>;
}>;

const STATEMENT_FAILURE_EVIDENCE: unique symbol = typeGraphGlobalSymbol(
  "statement-failure-evidence-v1",
);
const globalWithEvidence = globalThis as typeof globalThis &
  Readonly<{ [STATEMENT_FAILURE_EVIDENCE]?: StatementFailureEvidenceTables }>;
const evidenceTables =
  globalWithEvidence[STATEMENT_FAILURE_EVIDENCE] ??
  (() => {
    const tables: StatementFailureEvidenceTables = {
      evidence: new WeakMap(),
      establishedDepths: new WeakMap(),
    };
    Object.defineProperty(globalWithEvidence, STATEMENT_FAILURE_EVIDENCE, {
      configurable: false,
      enumerable: false,
      value: tables,
      writable: false,
    });
    return tables;
  })();

const EVIDENCE = evidenceTables.evidence;

const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

/**
 * Fields only a server ErrorResponse fills in: node-postgres, PGlite and
 * neon-serverless decode its `S` field into `severity`; postgres-js decodes
 * `V` into `severity` and `S` into `severity_local`. A driver-side error
 * carries neither, even when its `code` happens to look like a SQLSTATE (a
 * Node socket's `EPIPE`).
 */
const SERVER_SEVERITY_FIELDS = ["severity", "severity_local"] as const;

/**
 * SQLSTATEs with which the server ends the session rather than one level of
 * the transaction: connection exceptions (class 08), operator intervention
 * that terminates the backend (57P01 to 57P05), and the idle and transaction
 * timeouts (25P03, 25P04). A savepoint cannot recover from them.
 */
const SESSION_ENDING_SQLSTATE_CLASS = "08";
const SESSION_ENDING_SQLSTATES: ReadonlySet<string> = new Set([
  "57P01",
  "57P02",
  "57P03",
  "57P04",
  "57P05",
  "25P03",
  "25P04",
]);

function isObject(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

/**
 * THE predicate of whether `error` is a PostgreSQL server error, and its
 * SQLSTATE when it is: a link of its cause chain carrying both a SQLSTATE-
 * shaped `code` and the severity only a server ErrorResponse supplies.
 * `undefined` for a driver-side error.
 */
export function postgresServerSqlState(error: unknown): string | undefined {
  for (const link of errorChain(error)) {
    if (!isObject(link)) continue;
    const code: unknown = Reflect.get(link, "code");
    if (typeof code !== "string" || !SQLSTATE_PATTERN.test(code)) continue;
    const hasSeverity = SERVER_SEVERITY_FIELDS.some(
      (field) => typeof Reflect.get(link, field) === "string",
    );
    if (hasSeverity) return code;
  }
  return undefined;
}

function endsSession(sqlState: string): boolean {
  return (
    sqlState.startsWith(SESSION_ENDING_SQLSTATE_CLASS) ||
    SESSION_ENDING_SQLSTATES.has(sqlState)
  );
}

/**
 * THE decision of which level of the native transaction `native` a
 * PostgreSQL server error with `sqlState` aborts: the innermost savepoint
 * established on its connection, at its depth, or the transaction when none
 * is or the error ended the session.
 */
export function postgresAbortedLevel(
  native: NativeTransactionState,
  sqlState: string,
): StatementAbortLevel {
  if (endsSession(sqlState)) return { scope: "transaction" };
  const depth = native.establishedSavepoints.length;
  const innermost = native.establishedSavepoints.at(-1);
  return innermost === undefined ?
      { scope: "transaction" }
    : { scope: "unit", depth, ...innermost };
}

/** How many savepoints were established when each one was, it included. */
const ESTABLISHED_DEPTHS = evidenceTables.establishedDepths;

/** Ends the record {@link establishSavepoint} made; repeated calls do nothing. */
export type SavepointClosure = () => void;

/**
 * Records `savepoint` as established on `native`'s connection: called once
 * its `SAVEPOINT` statement has succeeded, never before. The returned
 * closure ends the record, and is called before the savepoint's `RELEASE`
 * or `ROLLBACK TO` is issued: a failure of either statement is not one the
 * savepoint can still recover, so it is classified by the level outside it.
 */
export function establishSavepoint(
  native: NativeTransactionState,
  savepoint: EstablishedSavepoint,
): SavepointClosure {
  native.establishedSavepoints.push(savepoint);
  ESTABLISHED_DEPTHS.set(savepoint, native.establishedSavepoints.length);
  return () => {
    const index = native.establishedSavepoints.lastIndexOf(savepoint);
    if (index !== -1) native.establishedSavepoints.splice(index, 1);
  };
}

/**
 * The engine savepoint unit a session bound over a driver's nested
 * transaction runs entirely inside: the innermost savepoint established on
 * `native`'s connection, when an engine established it. Read when the session
 * opens, so the unit predates every effect of the session.
 */
export function enclosingEngineSavepoint(
  native: NativeTransactionState,
): EstablishedSavepoint | undefined {
  const innermost = native.establishedSavepoints.at(-1);
  return innermost?.owner === "engine" ? innermost : undefined;
}

/** How a savepoint unit failed, as {@link recordSavepointUnitFailure} records it. */
export type SavepointUnitFailureState =
  NativeTransactionState["failedUnits"][number]["state"];

/**
 * Records that `unit`, a savepoint still established on the connection of
 * `native`, failed with `cause`: the engine aborted it (`"aborted"`, an abort
 * receipt at unit level), or a failure after an effect inside it left it
 * pending (`"pending"`, the gateway's boundary rule). From then on no
 * statement reaches the transaction but the owned `ROLLBACK TO` of a
 * TypeGraph unit, until that rollback restores `unit` or a unit enclosing it
 * ({@link restoreSavepointUnit}); a unit that must roll back can never
 * release. A unit no longer established is not recorded: whatever it
 * aborted was rolled back with it. A pending unit the engine then aborts is
 * aborted; an aborted unit stays aborted.
 *
 * An engine savepoint unit records its failure on its own recovery, which
 * already refuses every start on the transaction until Drizzle rolls the unit
 * back, and makes the unit roll back rather than release.
 *
 * Returns whether `unit` is established, and so now holds a failure its
 * rollback must clear: `false` only when nothing could be recorded.
 */
export function recordSavepointUnitFailure(
  native: NativeTransactionState,
  unit: EstablishedSavepoint,
  state: SavepointUnitFailureState,
  cause: unknown,
): boolean {
  if (!native.establishedSavepoints.includes(unit)) return false;
  if (unit.owner === "engine") {
    unit.recovery.failure ??= { cause };
    return true;
  }
  const failures = native.failedUnits;
  const index = failures.findIndex((failure) => failure.unit === unit);
  const recorded = index === -1 ? undefined : failures[index];
  if (recorded?.state === "aborted") return true;
  if (recorded !== undefined && state === "pending") return true;
  const failure = {
    unit,
    depth: ESTABLISHED_DEPTHS.get(unit) ?? native.establishedSavepoints.length,
    state,
    cause,
  };
  if (index === -1) failures.push(failure);
  else failures.splice(index, 1, failure);
  return true;
}

/**
 * The failure a failure after an effect left `unit` pending with
 * ({@link recordSavepointUnitFailure}), while its rollback has not cleared
 * it; `undefined` for a unit that holds none, or one the engine aborted.
 */
export function pendingSavepointUnitFailure(
  native: NativeTransactionState,
  unit: EstablishedSavepoint,
): Readonly<{ cause: unknown }> | undefined {
  const recorded = native.failedUnits.find((failure) => failure.unit === unit);
  return recorded?.state === "pending" ? { cause: recorded.cause } : undefined;
}

/**
 * The established savepoint an abort receipt at unit level names, while it
 * is still established; `undefined` once its record has ended.
 */
export function abortedSavepointUnit(
  native: NativeTransactionState,
  level: Extract<StatementAbortLevel, { scope: "unit" }>,
): EstablishedSavepoint | undefined {
  const unit = native.establishedSavepoints[level.depth - 1];
  if (unit === undefined) return undefined;
  const named =
    unit.owner === "engine" ?
      level.owner === "engine" && unit.recovery === level.recovery
    : level.owner === unit.owner && level.savepoint === unit.savepoint;
  return named ? unit : undefined;
}

/**
 * Records that the `ROLLBACK TO` of `unit`, a savepoint established on the
 * connection of `native`, succeeded: every failure recorded for it or for a
 * unit nested inside it ({@link recordSavepointUnitFailure}) is undone, and
 * the transaction takes statements again.
 */
export function restoreSavepointUnit(
  native: NativeTransactionState,
  unit: EstablishedSavepoint,
): void {
  const depth = ESTABLISHED_DEPTHS.get(unit);
  if (depth === undefined) return;
  const failures = native.failedUnits;
  for (let index = failures.length - 1; index >= 0; index -= 1) {
    if ((failures[index]?.depth ?? 0) >= depth) failures.splice(index, 1);
  }
}

/** The first evidence along `error`'s cause chain, outermost first. */
function findEvidence(error: unknown): EvidenceEntry | undefined {
  for (const link of errorChain(error)) {
    if (!isObject(link)) continue;
    const entry = EVIDENCE.get(link);
    if (entry !== undefined) return entry;
  }
  return undefined;
}

/**
 * Mints the abort receipt for a statement the PostgreSQL transaction session
 * on `native` ran and `error` rejected: a server error aborted the level
 * {@link postgresAbortedLevel} names. An error already carrying evidence, or
 * a driver-side one, gets none. Returns the evidence `error` carries now.
 */
export function recordPostgresStatementFailure(
  error: unknown,
  native: NativeTransactionState,
): StatementFailureEvidence | undefined {
  const existing = findEvidence(error);
  if (existing !== undefined) {
    return existing.generation === native ? existing.evidence : undefined;
  }
  if (!isObject(error)) return undefined;
  const sqlState = postgresServerSqlState(error);
  if (sqlState === undefined) return undefined;
  const evidence: StatementFailureEvidence = {
    kind: "aborted",
    sqlState,
    level: postgresAbortedLevel(native, sqlState),
  };
  EVIDENCE.set(error, { evidence, generation: native });
  return evidence;
}

/**
 * Settles as `statement` does, recording the abort receipt of its rejection
 * first ({@link recordPostgresStatementFailure}). `native` is resolved only
 * when the statement fails.
 */
export function observePostgresStatementFailure<T>(
  statement: Promise<T>,
  native: () => NativeTransactionState,
): Promise<T> {
  return statement.catch((error: unknown) => {
    recordPostgresStatementFailure(error, native());
    throw error;
  });
}

/**
 * Records that `error` escaped `restoration`, a scope that rolled back to its
 * own savepoint on the native transaction `generation` after it failed,
 * superseding any abort receipt `error` carries: what the failure aborted
 * inside the scope was rolled back with it.
 */
export function recordSavepointRestoration(
  error: unknown,
  generation: NativeTransactionState,
  restoration: StatementRestoration,
): void {
  if (!isObject(error)) return;
  EVIDENCE.set(error, {
    evidence: { kind: "restored", ...restoration },
    generation,
  });
}

/**
 * The evidence the layer that ran the failed statement left on `error`, its
 * cause chain included, for the native transaction `generation`: the
 * outermost evidence found, so a restoration recorded on a wrapper outranks
 * a receipt on the error it wraps. `undefined` when the failure is
 * undetermined, or its evidence belongs to another transaction.
 */
export function readStatementFailureEvidence(
  error: unknown,
  generation: NativeTransactionState,
): StatementFailureEvidence | undefined {
  const entry = findEvidence(error);
  return entry?.generation === generation ? entry.evidence : undefined;
}
