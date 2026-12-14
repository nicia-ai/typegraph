/**
 * Internal execution boundary for a closed, precompiled SQL write program.
 *
 * This is deliberately an out-of-band exact-resource capability. An author
 * registers either a root that owns the atomic boundary or an already-open
 * transaction session. Derived backends and other transaction objects do not
 * inherit the registration. A static batch is therefore never forwarded
 * through a wrapper whose behavior has not been audited for the program
 * contract.
 */
import { CompilerInvariantError, ConfigurationError } from "../../errors";
import { nativeTransactionRegistry } from "../native-transaction-registry";
import type { GraphBackend, TransactionBackend } from "../types";

export type AtomicSqlRow = Readonly<Record<string, unknown>>;

/** A transport-ready statement in the portable atomic-program protocol. */
export type CompiledAtomicSqlStatement = Readonly<{
  params: readonly unknown[];
  sql: string;
}>;

/** A native all-or-nothing dispatch for a closed statement sequence. */
export type AtomicSqlBatchExecutor = <TRow>(
  statements: readonly CompiledAtomicSqlStatement[],
) => Promise<readonly (readonly TRow[])[]>;

export type AtomicSqlProgramAdapter = Readonly<{
  executeAtomicBatch?: AtomicSqlBatchExecutor;
}>;

/** The transport forms accepted by an atomic program author. */
export type AtomicSqlProgramRegistration =
  AtomicSqlBatchExecutor | AtomicSqlProgramAdapter;

type AtomicSqlResultCardinality = "none" | "one" | "many";

/** One closed statement and the typed decoder for its result slot. */
type AtomicSqlProgramSlot<TResult> = Readonly<{
  statement: CompiledAtomicSqlStatement;
  cardinality: AtomicSqlResultCardinality;
  decode: (rows: readonly AtomicSqlRow[]) => TResult;
}>;

/**
 * A statically closed program. Every slot uses the same result union so a
 * heterogeneous node/edge program can still preserve a typed result at the
 * program boundary without introducing `any` into the erased executor.
 */
export type AtomicSqlProgram<TRowResult, TResult> = Readonly<{
  slots: readonly AtomicSqlProgramSlot<TRowResult>[];
  assemble: (results: readonly TRowResult[]) => TResult;
}>;

export type AtomicSqlProgramExecutor = Readonly<{
  execute: <TRowResult, TResult>(
    program: AtomicSqlProgram<TRowResult, TResult>,
  ) => Promise<TResult>;
}>;

export type RegisteredAtomicSqlProgram = Readonly<{
  executeAtomicBatch: AtomicSqlBatchExecutor;
  executor: AtomicSqlProgramExecutor;
  bundled: boolean;
}>;

const ATOMIC_SQL_PROGRAM_EXECUTORS =
  nativeTransactionRegistry.atomicSqlProgramExecutors;

function assertResultCardinality(
  slot: Readonly<{ cardinality: AtomicSqlResultCardinality }>,
  index: number,
  rows: readonly AtomicSqlRow[],
): void {
  const valid =
    slot.cardinality === "none" ? rows.length === 0
    : slot.cardinality === "one" ? rows.length === 1
    : true;
  if (valid) return;
  throw new CompilerInvariantError(
    `Atomic SQL program slot ${index} returned ${rows.length} rows, ` +
      `expected ${slot.cardinality}.`,
    {
      slot: index,
      cardinality: slot.cardinality,
      rowCount: rows.length,
    },
  );
}

function assertResultSlotCount(
  expected: number,
  actual: readonly (readonly AtomicSqlRow[])[],
): void {
  if (expected === actual.length) return;
  throw new CompilerInvariantError(
    `Atomic SQL program returned ${actual.length} result slots, ` +
      `expected ${expected}.`,
    { expected, actual: actual.length },
  );
}

function isAtomicSqlResultSlots(
  value: unknown,
): value is readonly (readonly AtomicSqlRow[])[] {
  return Array.isArray(value) && value.every((slot) => Array.isArray(slot));
}

/** Executes the one canonical closed-program protocol. */
async function executeAtomicSqlProgram<TRowResult, TResult>(
  executeAtomicBatch: AtomicSqlBatchExecutor,
  program: AtomicSqlProgram<TRowResult, TResult>,
): Promise<TResult> {
  if (program.slots.length === 0) return program.assemble([]);

  const statements = program.slots.map((slot) => slot.statement);
  const result: unknown = await executeAtomicBatch<AtomicSqlRow>(statements);
  if (!isAtomicSqlResultSlots(result)) {
    throw new CompilerInvariantError(
      "Atomic SQL program executor returned malformed result slots.",
      { resultType: typeof result },
    );
  }
  const rows = result;

  assertResultSlotCount(program.slots.length, rows);
  const decoded = program.slots.map((slot, index) => {
    const slotRows = rows[index];
    if (slotRows === undefined) {
      throw new CompilerInvariantError(
        `Atomic SQL program result slot ${index} is missing.`,
        { slot: index },
      );
    }
    assertResultCardinality(slot, index, slotRows);
    return slot.decode(slotRows);
  });

  return program.assemble(decoded);
}

function createExecutor(
  executeAtomicBatch: AtomicSqlBatchExecutor,
): AtomicSqlProgramExecutor {
  return {
    async execute<TRowResult, TResult>(
      program: AtomicSqlProgram<TRowResult, TResult>,
    ): Promise<TResult> {
      return executeAtomicSqlProgram(executeAtomicBatch, program);
    },
  };
}

/** @internal Creates the executor shared by lowering and root registration. */
export function createAtomicSqlProgramExecutor(
  adapter: AtomicSqlProgramAdapter,
): AtomicSqlProgramExecutor | undefined {
  const executeAtomicBatch = adapter.executeAtomicBatch;
  return typeof executeAtomicBatch === "function" ?
      createExecutor(executeAtomicBatch)
    : undefined;
}

function normalizeAtomicSqlProgramRegistration(
  registration: AtomicSqlProgramRegistration,
  bundled = false,
): RegisteredAtomicSqlProgram | undefined {
  const adapter: AtomicSqlProgramAdapter =
    typeof registration === "function" ?
      { executeAtomicBatch: registration }
    : registration;
  const executeAtomicBatch = adapter.executeAtomicBatch;
  const executor = createAtomicSqlProgramExecutor(adapter);
  return executeAtomicBatch === undefined || executor === undefined ?
      undefined
    : { executeAtomicBatch, executor, bundled };
}

function throwAtomicSqlProgramRegistrationMismatch(
  target: GraphBackend | TransactionBackend,
  registration: RegisteredAtomicSqlProgram | undefined,
): never {
  const declaration = target.capabilities.execution.atomicBatch;
  throw new ConfigurationError(
    "An atomic SQL program requires exact-session atomic-batch authority and a usable batch executor.",
    {
      code: "ATOMIC_SQL_PROGRAM_REGISTRATION_MISMATCH",
      declared: declaration,
      registered: registration !== undefined,
    },
    {
      suggestion:
        'Declare `atomicBatch: "root"` on an exact root executor or `"session"` on an already-open transaction session, then register that exact object.',
    },
  );
}

function declaredCommandSession(target: object): unknown {
  const commands = Reflect.get(target, "commands") as unknown;
  if (typeof commands !== "object" || commands === null) return;
  return Reflect.get(commands, "session") as unknown;
}

/**
 * Registers an atomic SQL program executor for one exact backend resource.
 *
 * The declaration and executable transport are checked together so a backend
 * cannot claim atomic execution while omitting the executor, nor expose
 * an executor without declaring the session on which it is valid. The
 * registration is keyed by object identity; derived backends and other
 * transaction sessions therefore do not resolve this program.
 */
export function registerAtomicSqlProgram<
  T extends GraphBackend | TransactionBackend,
>(target: T, registration: AtomicSqlProgramRegistration): T {
  if (ATOMIC_SQL_PROGRAM_EXECUTORS.has(target)) {
    throw new ConfigurationError(
      "An atomic SQL program is already registered for this exact backend resource.",
      { code: "ATOMIC_SQL_PROGRAM_ALREADY_REGISTERED" },
    );
  }
  const executor = normalizeAtomicSqlProgramRegistration(registration);
  const declaration = target.capabilities.execution.atomicBatch;
  const declaredSession = declaredCommandSession(target);
  const sessionMatches =
    (declaration === "root" && declaredSession === "root") ||
    (declaration === "session" && declaredSession === "transaction");
  if (declaration === "none" || !sessionMatches || executor === undefined) {
    throwAtomicSqlProgramRegistrationMismatch(target, executor);
  }
  ATOMIC_SQL_PROGRAM_EXECUTORS.set(target, executor);
  return target;
}

/**
 * Resolves the static program executor for an exact registered resource.
 * Other transaction sessions and derived/projected backends return `undefined`.
 */
export function resolveAtomicSqlProgramExecutor(
  target: GraphBackend | TransactionBackend,
): AtomicSqlProgramExecutor | undefined {
  return ATOMIC_SQL_PROGRAM_EXECUTORS.get(target)?.executor;
}

/** @internal Resolves the exact batch function registered on one resource. */
export function resolveRegisteredAtomicSqlBatchExecutor(
  target: GraphBackend | TransactionBackend,
): AtomicSqlBatchExecutor | undefined {
  return ATOMIC_SQL_PROGRAM_EXECUTORS.get(target)?.executeAtomicBatch;
}

/**
 * @internal Registers a TypeGraph bundled factory's exact-session atomic SQL
 * transport without eagerly reading `target.commands` or touching the
 * member-trust registry. Equivalent to recording `executeAtomicBatch` in the
 * trust registry because this internal seam is called only by TypeGraph's
 * bundled backend factories before the transaction is exposed to callers, and
 * public `registerAtomicSqlProgram` rejects duplicate registration.
 */
export function registerBundledAtomicSqlProgram<
  T extends GraphBackend | TransactionBackend,
>(target: T, registration: AtomicSqlProgramRegistration): T {
  const executor = normalizeAtomicSqlProgramRegistration(registration, true);
  if (executor === undefined) {
    throwAtomicSqlProgramRegistrationMismatch(target, executor);
  }
  ATOMIC_SQL_PROGRAM_EXECUTORS.set(target, executor);
  return target;
}

/** @internal Replaces a target's registered atomic SQL transport with its gated wrapper. */
export function replaceRegisteredAtomicSqlProgram<
  T extends GraphBackend | TransactionBackend,
>(target: T, registration: AtomicSqlProgramRegistration, bundled: boolean): T {
  const executor = normalizeAtomicSqlProgramRegistration(registration, bundled);
  if (executor === undefined) {
    throwAtomicSqlProgramRegistrationMismatch(target, executor);
  }
  ATOMIC_SQL_PROGRAM_EXECUTORS.set(target, executor);
  return target;
}

/** @internal Whether `target`'s registered atomic SQL transport came from a bundled factory. */
export function isBundledAtomicSqlProgram(
  target: GraphBackend | TransactionBackend,
): boolean {
  return ATOMIC_SQL_PROGRAM_EXECUTORS.get(target)?.bundled === true;
}

/** Returns whether this exact object owns a registered atomic SQL transport. */
export function hasAtomicSqlProgramRegistration(
  target: GraphBackend | TransactionBackend,
): boolean {
  return ATOMIC_SQL_PROGRAM_EXECUTORS.has(target);
}
