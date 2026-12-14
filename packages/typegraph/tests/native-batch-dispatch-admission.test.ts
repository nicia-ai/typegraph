/**
 * A native atomic batch is one indivisible dispatch (R1-SPEC D1′): a D1 or
 * libSQL `batch`, or an HTTP driver's `transaction` batch, applied all-or-nothing by
 * the driver. An execution adapter bound to a transaction that reaches one
 * admits it once, immediately before submission: a closed or engine-ended
 * binding sends nothing, a live binding submits the batch once, and the
 * batch's rejection is recorded on the binding in the turn it rejects (D3).
 */
import { describe, expect, it, vi } from "vitest";

import {
  type AnyPgDatabase,
  createPostgresExecutionAdapter,
} from "../src/backend/drizzle/execution/postgres-execution";
import {
  type AnySqliteDatabase,
  createSqliteExecutionAdapter,
} from "../src/backend/drizzle/execution/sqlite-execution";
import {
  closeTransactionExecution,
  type Execution,
  mintBoundTransactionExecution,
} from "../src/backend/drizzle/execution/transaction-execution";
import type { CompiledSqlQuery } from "../src/backend/drizzle/execution/types";
import { TransactionClosedError, TransactionDoomedError } from "../src/errors";
import {
  markNativeTransactionEngineEnded,
  type NativeTransactionState,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";

interface BatchAdapter {
  execution: Execution;
  executeAtomicBatch?: (
    statements: readonly CompiledSqlQuery[],
  ) => Promise<readonly (readonly unknown[])[]>;
}

type NativeBatch = Readonly<{
  name: string;
  /**
   * A fresh adapter over a fake driver whose one batch submission is
   * counted, and which fails with `failure` when one is given.
   */
  open: (failure?: Error) => Readonly<{
    adapter: BatchAdapter;
    submissions: () => number;
  }>;
  /** A failure the batch's driver reports, and the engine status it records. */
  failure: () => Error;
  /** How the binding reads the engine after the batch failed. */
  engineOpenAfterFailure: boolean;
  recorded: "ended" | "aborted";
}>;

const STATEMENTS: readonly CompiledSqlQuery[] = [
  { sql: "INSERT INTO batch_rows (id) VALUES (?)", params: ["a"] },
  { sql: "INSERT INTO batch_rows (id) VALUES (?)", params: ["b"] },
];

function sqlStateError(code: string): Error {
  return Object.assign(new Error(`SQLSTATE ${code}`), { code });
}

const NATIVE_BATCHES: readonly NativeBatch[] = [
  {
    name: "D1 batch",
    open: (failure) => {
      const batch = vi.fn(() =>
        failure === undefined ?
          Promise.resolve(STATEMENTS.map(() => ({ results: [] })))
        : Promise.reject(failure),
      );
      const client = {
        prepare: () => ({ bind: () => ({}) }),
        batch,
      };
      const db = {
        session: { constructor: { name: "SQLiteD1Session" } },
        $client: client,
      } as unknown as AnySqliteDatabase;
      return {
        adapter: createSqliteExecutionAdapter(db),
        submissions: () => batch.mock.calls.length,
      };
    },
    failure: () => new Error("D1 batch failed and ended its transaction"),
    engineOpenAfterFailure: false,
    recorded: "ended",
  },
  {
    name: "libSQL batch",
    open: (failure) => {
      const batch = vi.fn(() =>
        failure === undefined ?
          Promise.resolve(STATEMENTS.map(() => ({ rows: [] })))
        : Promise.reject(failure),
      );
      const client = {
        protocol: "file",
        execute: vi.fn(),
        executeMultiple: vi.fn(),
        batch,
      };
      const db = { $client: client } as unknown as AnySqliteDatabase;
      return {
        adapter: createSqliteExecutionAdapter(db),
        submissions: () => batch.mock.calls.length,
      };
    },
    failure: () => new Error("libSQL batch failed and ended its transaction"),
    engineOpenAfterFailure: false,
    recorded: "ended",
  },
  {
    name: "HTTP driver transaction batch",
    open: (failure) => {
      const query = vi.fn((sqlText: string, params: readonly unknown[]) =>
        Promise.resolve([{ sqlText, params }]),
      );
      const transaction = vi.fn(async (queries: readonly Promise<unknown>[]) =>
        failure === undefined ? Promise.all(queries) : Promise.reject(failure),
      );
      const db = {
        $client: Object.assign(vi.fn(), { query, transaction }),
        execute: vi.fn(),
      } as unknown as AnyPgDatabase;
      return {
        adapter: createPostgresExecutionAdapter(db),
        submissions: () =>
          transaction.mock.calls.length + query.mock.calls.length,
      };
    },
    failure: () => sqlStateError("23505"),
    engineOpenAfterFailure: true,
    recorded: "aborted",
  },
];

function bind(
  adapter: BatchAdapter,
  native: NativeTransactionState | undefined,
  options: Readonly<{ closed?: boolean; engineOpen?: () => boolean }> = {},
): void {
  const execution = mintBoundTransactionExecution(
    native ?? resolveNativeTransactionState({}),
    options.engineOpen,
  );
  if (options.closed === true) closeTransactionExecution(execution);
  adapter.execution = execution;
}

function executeBatch(adapter: BatchAdapter): Promise<unknown> {
  const executeAtomicBatch = adapter.executeAtomicBatch;
  if (executeAtomicBatch === undefined) {
    throw new Error("The adapter has no native atomic batch.");
  }
  return executeAtomicBatch(STATEMENTS).then(
    () => "submitted" as const,
    (error: unknown) => error,
  );
}

describe.each(NATIVE_BATCHES)("$name dispatch admission", (batch) => {
  it("refuses a closed binding before the batch is submitted", async () => {
    const { adapter, submissions } = batch.open();
    bind(adapter, undefined, { closed: true });

    expect(await executeBatch(adapter)).toBeInstanceOf(TransactionClosedError);
    expect(submissions()).toBe(0);
  });

  it("refuses an engine-ended binding before the batch is submitted", async () => {
    const { adapter, submissions } = batch.open();
    const native = resolveNativeTransactionState({});
    markNativeTransactionEngineEnded(native, new Error("engine ended"));
    bind(adapter, native);

    expect(await executeBatch(adapter)).toBeInstanceOf(TransactionDoomedError);
    expect(submissions()).toBe(0);
  });

  it.each([
    { untrustedRan: false, admissionReads: 0 },
    { untrustedRan: true, admissionReads: 1 },
  ])(
    "submits the batch once on a live binding, admitted as one dispatch (untrustedRan $untrustedRan)",
    async ({ untrustedRan, admissionReads }) => {
      const { adapter, submissions } = batch.open();
      const native = resolveNativeTransactionState({});
      native.untrustedRan = untrustedRan;
      let engineReads = 0;
      bind(adapter, native, {
        engineOpen: () => {
          engineReads += 1;
          return true;
        },
      });

      expect(await executeBatch(adapter)).toBe("submitted");
      expect(submissions()).toBeGreaterThan(0);
      expect(native.engine.status).toBe("live");
      // D2′: the binding's engine reading is taken once per admission after an
      // untrusted path ran, never on a trusted-only transaction: the whole
      // batch is admitted exactly once, not per statement.
      expect(engineReads).toBe(admissionReads);
    },
  );

  it("records the batch's rejection on the binding before its caller resumes", async () => {
    const failure = batch.failure();
    const { adapter } = batch.open(failure);
    const native = resolveNativeTransactionState({});
    // A trusted-only transaction reads the engine first in the batch
    // failure's own turn (D2′), as that failure left it.
    bind(adapter, native, {
      engineOpen: () => batch.engineOpenAfterFailure,
    });

    expect(await executeBatch(adapter)).toBe(failure);
    expect(native.engine.status).toBe(batch.recorded);
  });
});
