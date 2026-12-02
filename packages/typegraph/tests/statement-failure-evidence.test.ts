/**
 * The classifier and side table behind statement-failure evidence
 * (`src/backend/statement-failure-evidence.ts`), and the SQLite
 * transaction-end probe declarations (`src/backend/drizzle/sqlite-transaction-end-probe.ts`).
 *
 * Error shapes mirror what each driver actually produces: node-postgres,
 * PGlite and neon-serverless decode a server ErrorResponse into an Error with
 * `severity` (field `S`) and `code`; postgres-js decodes it into a
 * `PostgresError` with `severity` (field `V`) and `severity_local` (`S`).
 * Driver-side errors carry a `code` of their own or none: postgres-js
 * `CONNECTION_CLOSED` / `UNDEFINED_VALUE`, Node socket errors such as `EPIPE`
 * (five capitals, but no severity), node-postgres connection loss with no
 * code at all.
 */
import { describe, expect, it } from "vitest";

import { createSessionAtomicBatchAdapter } from "../src/backend/drizzle/execution/session-atomic-batch";
import type { SqlExecutionAdapter } from "../src/backend/drizzle/execution/types";
import {
  classifySqliteSessionDriver,
  SQLITE_TRANSACTION_END_PROBES,
  sqliteTransactionEndProbe,
} from "../src/backend/drizzle/sqlite-transaction-end-probe";
import {
  executeOwnedSavepointCleanup,
  runSessionSavepoint,
  type SavepointCleanup,
  SavepointRecoveryFailure,
} from "../src/backend/session-savepoint";
import {
  establishSavepoint,
  observePostgresStatementFailure,
  postgresAbortedLevel,
  postgresServerSqlState,
  readStatementFailureEvidence,
  recordPostgresStatementFailure,
  recordSavepointRestoration,
  recordSavepointUnitFailure,
  restoreSavepointUnit,
} from "../src/backend/statement-failure-evidence";
import { sql } from "../src/query/sql-fragment";
import { asCompiledStatementSql } from "../src/query/sql-intent";
import {
  type NativeTransactionState,
  recordNativeGenerationEnd,
  resolveNativeTransactionState,
} from "../src/store/native-transaction-state";
import { nativeStatementRefusal } from "../src/store/root-savepoint-units";
import { isPostgresFailedTransactionError } from "../src/utils/sql-errors";

function freshNative(): NativeTransactionState {
  return resolveNativeTransactionState({});
}

/** node-postgres / PGlite / neon-serverless: `S` decoded into `severity`. */
function nodePostgresServerError(code: string): Error {
  return Object.assign(new Error(`server error ${code}`), {
    severity: "ERROR",
    code,
  });
}

/** postgres-js `PostgresError`: `V` into `severity`, `S` into `severity_local`. */
function postgresJsServerError(code: string): Error {
  const error = Object.assign(new Error(`server error ${code}`), {
    severity_local: "ERROR",
    severity: "ERROR",
    code,
  });
  error.name = "PostgresError";
  return error;
}

/** Drizzle's wrapper: the query text as message, the driver error as cause. */
function drizzleWrapped(cause: unknown): Error {
  return new Error("Failed query: SELECT 1", { cause });
}

/** A savepoint port whose statements in `failOn` fail as an aborted session's would. */
function savepointPort(
  failOn: ReadonlySet<string>,
  statements: string[],
): (statement: string) => Promise<unknown> {
  return (statement) => {
    statements.push(statement);
    return failOn.has(statement) ?
        Promise.reject(nodePostgresServerError("25P02"))
      : Promise.resolve();
  };
}

const DRIVER_SIDE_ERRORS: readonly (readonly [string, unknown])[] = [
  [
    "a Node socket error whose code looks like a SQLSTATE",
    Object.assign(new Error("write EPIPE"), {
      code: "EPIPE",
      errno: -32,
      syscall: "write",
    }),
  ],
  [
    "postgres-js connection loss",
    Object.assign(new Error("write CONNECTION_CLOSED localhost:5432"), {
      code: "CONNECTION_CLOSED",
      errno: "CONNECTION_CLOSED",
    }),
  ],
  [
    "postgres-js client-side validation",
    Object.assign(
      new Error("UNDEFINED_VALUE: Undefined values are not allowed"),
      {
        code: "UNDEFINED_VALUE",
      },
    ),
  ],
  [
    "node-postgres connection loss",
    new Error("Connection terminated unexpectedly"),
  ],
  [
    "a SQLSTATE-shaped code with no server severity",
    Object.assign(new Error("not from a server"), { code: "23505" }),
  ],
  ["a value thrown that is not an object", "boom"],
];

describe("postgresServerSqlState", () => {
  it.each([
    ["node-postgres", nodePostgresServerError("42P01")],
    ["postgres-js", postgresJsServerError("42P01")],
    [
      "Drizzle-wrapped node-postgres",
      drizzleWrapped(nodePostgresServerError("42P01")),
    ],
    [
      "Drizzle-wrapped postgres-js",
      drizzleWrapped(postgresJsServerError("42P01")),
    ],
  ])("reads the SQLSTATE of a %s server error", (_shape, error) => {
    expect(postgresServerSqlState(error)).toBe("42P01");
  });

  it("reads a postgres-js error that carries only the localized severity", () => {
    const error = Object.assign(new Error("server error"), {
      severity_local: "FEHLER",
      code: "22012",
    });
    expect(postgresServerSqlState(error)).toBe("22012");
  });

  it.each(DRIVER_SIDE_ERRORS)("reads no SQLSTATE from %s", (_shape, error) => {
    expect(postgresServerSqlState(error)).toBeUndefined();
  });
});

describe("postgresAbortedLevel", () => {
  it("names the transaction when no savepoint is established", () => {
    expect(postgresAbortedLevel(freshNative(), "42P01")).toEqual({
      scope: "transaction",
    });
  });

  it("names the transaction while a unit is only held for admission", () => {
    const native = freshNative();
    native.calls.unitDepth = 2;
    expect(postgresAbortedLevel(native, "42P01")).toEqual({
      scope: "transaction",
    });
  });

  it("names the innermost established savepoint, at its depth", () => {
    const native = freshNative();
    const recovery = { failure: undefined };
    establishSavepoint(native, { owner: "engine", recovery });
    establishSavepoint(native, { owner: "store", savepoint: "unit_sp" });
    expect(postgresAbortedLevel(native, "23505")).toEqual({
      scope: "unit",
      depth: 2,
      owner: "store",
      savepoint: "unit_sp",
    });
  });

  it("names an engine unit by its recovery entry", () => {
    const native = freshNative();
    const recovery = { failure: undefined };
    establishSavepoint(native, { owner: "engine", recovery });
    const level = postgresAbortedLevel(native, "23505");
    expect(level).toEqual({
      scope: "unit",
      depth: 1,
      owner: "engine",
      recovery,
    });
    expect(
      level.scope === "unit" && level.owner === "engine" && level.recovery,
    ).toBe(recovery);
  });

  it("falls back to the level outside a savepoint once its record is closed", () => {
    const native = freshNative();
    establishSavepoint(native, { owner: "store", savepoint: "outer_sp" });
    const closeInner = establishSavepoint(native, {
      owner: "member",
      savepoint: "inner_sp",
    });
    closeInner();
    closeInner();
    expect(postgresAbortedLevel(native, "42P01")).toEqual({
      scope: "unit",
      depth: 1,
      owner: "store",
      savepoint: "outer_sp",
    });
  });

  it.each(["08006", "08P01", "57P01", "57P05", "25P03", "25P04"])(
    "names the transaction for session-ending SQLSTATE %s even inside a savepoint",
    (sqlState) => {
      const native = freshNative();
      establishSavepoint(native, { owner: "store", savepoint: "unit_sp" });
      expect(postgresAbortedLevel(native, sqlState)).toEqual({
        scope: "transaction",
      });
    },
  );
});

describe("abort receipts", () => {
  it("mints a receipt bound to the native transaction that ran the statement", () => {
    const native = freshNative();
    const error = drizzleWrapped(postgresJsServerError("42P01"));
    const minted = recordPostgresStatementFailure(error, native);
    const expected = {
      kind: "aborted",
      sqlState: "42P01",
      level: { scope: "transaction" },
    };
    expect(minted).toEqual(expected);
    expect(readStatementFailureEvidence(error, native)).toEqual(expected);
    expect(readStatementFailureEvidence(error, freshNative())).toBeUndefined();
  });

  it("is found through a wrapper a later layer adds", () => {
    const native = freshNative();
    const driverError = nodePostgresServerError("23505");
    recordPostgresStatementFailure(driverError, native);
    const typed = new Error("Insert node failed", { cause: driverError });
    expect(readStatementFailureEvidence(typed, native)).toMatchObject({
      kind: "aborted",
      sqlState: "23505",
    });
  });

  it.each(DRIVER_SIDE_ERRORS)(
    "mints nothing for %s: the failure stays undetermined",
    (_shape, error) => {
      const native = freshNative();
      expect(recordPostgresStatementFailure(error, native)).toBeUndefined();
      expect(readStatementFailureEvidence(error, native)).toBeUndefined();
    },
  );

  it("keeps the first receipt: a later unit state does not reclassify it", () => {
    const native = freshNative();
    const error = nodePostgresServerError("42P01");
    recordPostgresStatementFailure(error, native);
    establishSavepoint(native, { owner: "store", savepoint: "unit_sp" });
    expect(recordPostgresStatementFailure(error, native)).toEqual({
      kind: "aborted",
      sqlState: "42P01",
      level: { scope: "transaction" },
    });
  });

  it("cannot be copied onto another error: the error gains no property", () => {
    const native = freshNative();
    const error = nodePostgresServerError("42P01");
    const keysBefore = Reflect.ownKeys(error);
    recordPostgresStatementFailure(error, native);
    expect(Reflect.ownKeys(error)).toEqual(keysBefore);
    const lookalike = Object.assign(
      new Error(error.message),
      Object.fromEntries(
        Reflect.ownKeys(error).map((key) => [key, Reflect.get(error, key)]),
      ),
    );
    expect(readStatementFailureEvidence(lookalike, native)).toBeUndefined();
  });

  it("settles a statement as it did, with its receipt recorded first", async () => {
    const native = freshNative();
    const error = nodePostgresServerError("42P01");
    let resolved = 0;
    const resolveNative = () => {
      resolved += 1;
      return native;
    };
    await expect(
      observePostgresStatementFailure(Promise.resolve("rows"), resolveNative),
    ).resolves.toBe("rows");
    expect(resolved).toBe(0);
    await expect(
      observePostgresStatementFailure(Promise.reject(error), resolveNative),
    ).rejects.toBe(error);
    expect(resolved).toBe(1);
    expect(readStatementFailureEvidence(error, native)).toMatchObject({
      kind: "aborted",
    });
  });
});

describe("restoration evidence", () => {
  it("supersedes an abort receipt the same error carries", () => {
    const native = freshNative();
    establishSavepoint(native, { owner: "store", savepoint: "sp" });
    const error = nodePostgresServerError("42P01");
    recordPostgresStatementFailure(error, native);
    recordSavepointRestoration(error, native, {
      restoredBy: "session-savepoint",
      savepoint: "sp",
    });
    expect(readStatementFailureEvidence(error, native)).toEqual({
      kind: "restored",
      restoredBy: "session-savepoint",
      savepoint: "sp",
    });
    // A restored error is not re-classified when it passes a statement layer.
    expect(recordPostgresStatementFailure(error, native)).toMatchObject({
      kind: "restored",
    });
  });

  it("on a wrapper outranks the receipt of the error it wraps", () => {
    const native = freshNative();
    const driverError = nodePostgresServerError("42P01");
    recordPostgresStatementFailure(driverError, native);
    const wrapper = new Error("refused", { cause: driverError });
    recordSavepointRestoration(wrapper, native, { restoredBy: "engine-unit" });
    expect(readStatementFailureEvidence(wrapper, native)).toEqual({
      kind: "restored",
      restoredBy: "engine-unit",
    });
  });

  it("is minted by runSessionSavepoint once its rollback succeeded", async () => {
    const native = freshNative();
    const statements: string[] = [];
    const failure = nodePostgresServerError("42P01");
    const escaped = await runSessionSavepoint(
      {
        executeControl: savepointPort(new Set(), statements),
        establishment: { native, owner: "member" },
      },
      "unit_sp",
      () => {
        recordPostgresStatementFailure(failure, native);
        return Promise.reject(failure);
      },
    ).catch((error: unknown) => error);
    expect(escaped).toBe(failure);
    expect(statements).toEqual([
      "SAVEPOINT unit_sp",
      "ROLLBACK TO SAVEPOINT unit_sp",
      "RELEASE SAVEPOINT unit_sp",
    ]);
    expect(readStatementFailureEvidence(escaped, native)).toEqual({
      kind: "restored",
      restoredBy: "session-savepoint",
      savepoint: "unit_sp",
    });
  });

  it("records runSessionSavepoint's savepoint as established only while its scope runs", async () => {
    const native = freshNative();
    const levels: unknown[] = [];
    const port = (statement: string) => {
      levels.push([statement, postgresAbortedLevel(native, "42P01")]);
      return Promise.resolve();
    };
    await runSessionSavepoint(
      { executeControl: port, establishment: { native, owner: "store" } },
      "unit_sp",
      () => {
        levels.push(["scope", postgresAbortedLevel(native, "42P01")]);
        return Promise.reject(new Error("scope failed"));
      },
    ).catch((error: unknown) => error);
    const transaction = { scope: "transaction" };
    expect(levels).toEqual([
      // A failure of the SAVEPOINT statement itself has nothing to roll back to.
      ["SAVEPOINT unit_sp", transaction],
      [
        "scope",
        { scope: "unit", depth: 1, owner: "store", savepoint: "unit_sp" },
      ],
      ["ROLLBACK TO SAVEPOINT unit_sp", transaction],
      ["RELEASE SAVEPOINT unit_sp", transaction],
    ]);
    expect(native.establishedSavepoints).toEqual([]);
  });

  it("closes runSessionSavepoint's record before a released scope's RELEASE", async () => {
    const native = freshNative();
    const levels: unknown[] = [];
    await runSessionSavepoint(
      {
        executeControl: (statement) => {
          levels.push([statement, native.establishedSavepoints.length]);
          return Promise.resolve();
        },
        establishment: { native, owner: "member" },
      },
      "unit_sp",
      () => {
        levels.push(["scope", native.establishedSavepoints.length]);
        return Promise.resolve({ action: "release", value: undefined });
      },
    );
    expect(levels).toEqual([
      ["SAVEPOINT unit_sp", 0],
      ["scope", 1],
      ["RELEASE SAVEPOINT unit_sp", 0],
    ]);
  });

  it("is not minted when the savepoint never opened", async () => {
    const native = freshNative();
    const escaped = await runSessionSavepoint(
      {
        executeControl: savepointPort(new Set(["SAVEPOINT unit_sp"]), []),
        establishment: { native, owner: "member" },
      },
      "unit_sp",
      () => Promise.resolve({ action: "release", value: undefined }),
    ).catch((error: unknown) => error);
    expect(readStatementFailureEvidence(escaped, native)).toBeUndefined();
  });

  it("is not minted when the rollback failed", async () => {
    const native = freshNative();
    const failure = new Error("scope failed");
    const escaped = await runSessionSavepoint(
      {
        executeControl: savepointPort(
          new Set(["ROLLBACK TO SAVEPOINT unit_sp"]),
          [],
        ),
        establishment: { native, owner: "member" },
      },
      "unit_sp",
      () => Promise.reject(failure),
    ).catch((error: unknown) => error);
    expect(escaped).toBeInstanceOf(SavepointRecoveryFailure);
    expect(readStatementFailureEvidence(escaped, native)).toBeUndefined();
    expect(readStatementFailureEvidence(failure, native)).toBeUndefined();
  });

  it("is not minted for a scope that names no native transaction", async () => {
    const failure = new Error("scope failed");
    await runSessionSavepoint(
      { executeControl: savepointPort(new Set(), []) },
      "unit_sp",
      () => Promise.reject(failure),
    ).catch((error: unknown) => error);
    expect(
      readStatementFailureEvidence(failure, freshNative()),
    ).toBeUndefined();
  });

  it("is minted by the session atomic batch for a failed program it restored", async () => {
    const native = freshNative();
    const refusal = nodePostgresServerError("23503");
    const executeCompiled: NonNullable<
      SqlExecutionAdapter["executeCompiled"]
    > = <TRow>(statement: Readonly<{ sql: string }>) =>
      statement.sql === "BROKEN" ?
        Promise.reject(refusal)
      : Promise.resolve([] as readonly TRow[]);
    const batch = createSessionAtomicBatchAdapter({
      executeCompiled,
      runExclusive: (critical) =>
        critical({ executeCompiled } as unknown as SqlExecutionAdapter),
      nativeTransaction: () => native,
    }).executeAtomicBatch;
    await expect(batch([{ sql: "BROKEN", params: [] }])).rejects.toBe(refusal);
    expect(readStatementFailureEvidence(refusal, native)).toEqual({
      kind: "restored",
      restoredBy: "session-savepoint",
      savepoint: "typegraph_atomic_program",
    });
  });
});

/** The statement refusal of `native`, as the write gateway decides it. */
function statementRefusalOf(
  native: NativeTransactionState,
  query: unknown,
  target: object,
) {
  const refusal = nativeStatementRefusal(native, undefined, query, target);
  return refusal === undefined ? undefined : (
      {
        name: refusal.name,
        cause: refusal.cause,
        failedTransaction: isPostgresFailedTransactionError(refusal),
      }
    );
}

/**
 * The statement refusal of `native` for the owned `cleanup` statement of a
 * TypeGraph unit, decided while its grant is live.
 */
async function ownedCleanupRefusalOf(
  native: NativeTransactionState,
  target: object,
  cleanup: SavepointCleanup,
) {
  let refusal: ReturnType<typeof statementRefusalOf>;
  await executeOwnedSavepointCleanup(
    asCompiledStatementSql(sql.raw(`${cleanup} statement`)),
    target,
    native,
    cleanup,
    (query) => {
      refusal = statementRefusalOf(native, query, target);
      return Promise.resolve();
    },
  );
  return refusal;
}

describe("savepoint unit failures", () => {
  const cause = new Error("the unit's failure");
  const target = {};

  it("refuses every statement in a pending unit but its owned ROLLBACK TO, which clears it", async () => {
    const native = freshNative();
    const unit = { owner: "store", savepoint: "sp_pending" } as const;
    establishSavepoint(native, unit);
    recordSavepointUnitFailure(native, unit, "pending", cause);
    const refused = {
      name: "TransactionDoomedError",
      cause,
      failedTransaction: false,
    };

    expect(statementRefusalOf(native, {}, target)).toEqual(refused);
    // A unit that must roll back can never release.
    expect(await ownedCleanupRefusalOf(native, target, "release")).toEqual(
      refused,
    );
    expect(await ownedCleanupRefusalOf(native, target, "rollback")).toBe(
      undefined,
    );
    // The grant is bound to the binding that issued it.
    let elsewhere: ReturnType<typeof statementRefusalOf>;
    await executeOwnedSavepointCleanup(
      asCompiledStatementSql(sql.raw("rollback statement")),
      target,
      native,
      "rollback",
      (query) => {
        elsewhere = statementRefusalOf(native, query, {});
        return Promise.resolve();
      },
    );
    expect(elsewhere).toEqual(refused);

    restoreSavepointUnit(native, unit);
    expect(native.failedUnits).toEqual([]);
    expect(statementRefusalOf(native, {}, target)).toBe(undefined);
  });

  it("upgrades a pending unit the engine then aborts, and never the reverse", () => {
    const native = freshNative();
    const unit = { owner: "store", savepoint: "sp_upgraded" } as const;
    const abort = new Error("the engine's abort");
    establishSavepoint(native, unit);
    recordSavepointUnitFailure(native, unit, "pending", cause);
    recordSavepointUnitFailure(native, unit, "aborted", abort);
    recordSavepointUnitFailure(native, unit, "pending", cause);

    expect(
      native.failedUnits.map((failure) => [failure.state, failure.cause]),
    ).toEqual([["aborted", abort]]);
    expect(statementRefusalOf(native, {}, target)).toEqual({
      name: "TransactionDoomedError",
      cause: abort,
      failedTransaction: true,
    });
  });

  it("records nothing for a unit no longer established", () => {
    const native = freshNative();
    const unit = { owner: "member", savepoint: "sp_closed" } as const;
    const close = establishSavepoint(native, unit);
    close();
    recordSavepointUnitFailure(native, unit, "aborted", cause);

    expect(native.failedUnits).toEqual([]);
    expect(statementRefusalOf(native, {}, target)).toBe(undefined);
  });

  it("clears the failures of nested units with the unit enclosing them, and only those", () => {
    const native = freshNative();
    const outer = { owner: "store", savepoint: "sp_outer" } as const;
    const inner = { owner: "store", savepoint: "sp_inner" } as const;
    establishSavepoint(native, outer);
    establishSavepoint(native, inner);
    recordSavepointUnitFailure(native, inner, "aborted", cause);
    restoreSavepointUnit(native, outer);
    expect(native.failedUnits).toEqual([]);

    recordSavepointUnitFailure(native, outer, "pending", cause);
    recordSavepointUnitFailure(native, inner, "aborted", cause);
    restoreSavepointUnit(native, inner);
    expect(
      native.failedUnits.map((failure) => [failure.depth, failure.state]),
    ).toEqual([[1, "pending"]]);
  });

  it("records an engine unit's failure on its own recovery", () => {
    const native = freshNative();
    const recovery: { failure: Readonly<{ cause: unknown }> | undefined } = {
      failure: undefined,
    };
    const unit = { owner: "engine", recovery } as const;
    establishSavepoint(native, unit);
    native.engineSavepointRecoveries.push(recovery);
    recordSavepointUnitFailure(native, unit, "aborted", cause);

    expect(native.failedUnits).toEqual([]);
    expect(recovery.failure).toEqual({ cause });
    expect(statementRefusalOf(native, {}, target)).toEqual({
      name: "TransactionDoomedError",
      cause,
      failedTransaction: false,
    });
  });
});

describe("a generation the engine ended or aborted", () => {
  const cause = new Error("the engine's end");

  it("refuses every statement, an owned rollback included, by how it ended", async () => {
    const ended = freshNative();
    recordNativeGenerationEnd(ended, "ended", cause);
    recordNativeGenerationEnd(ended, "aborted", new Error("a later failure"));
    const aborted = freshNative();
    recordNativeGenerationEnd(aborted, "aborted", cause);
    const target = {};

    expect(statementRefusalOf(ended, {}, target)).toEqual({
      name: "TransactionClosedError",
      cause,
      failedTransaction: false,
    });
    expect(statementRefusalOf(aborted, {}, target)).toEqual({
      name: "TransactionDoomedError",
      cause,
      failedTransaction: true,
    });
    expect(await ownedCleanupRefusalOf(aborted, target, "rollback")).toEqual(
      statementRefusalOf(aborted, {}, target),
    );
  });

  it("stays with its own transaction: a key the connection shares gets a fresh state once nothing runs on it", () => {
    const binding = {};
    const ended = resolveNativeTransactionState(binding);
    ended.calls.inFlight += 1;
    recordNativeGenerationEnd(ended, "ended", cause);
    expect(resolveNativeTransactionState(binding)).toBe(ended);

    ended.calls.inFlight -= 1;
    const next = resolveNativeTransactionState(binding);
    expect(next).not.toBe(ended);
    expect(statementRefusalOf(next, {}, {})).toBe(undefined);
  });

  it("does not hand a unit failure nothing rolled back to the connection's next transaction", () => {
    const binding = {};
    const failed = resolveNativeTransactionState(binding);
    const unit = { owner: "store", savepoint: "sp_unrecovered" } as const;
    establishSavepoint(failed, unit);
    recordSavepointUnitFailure(failed, unit, "aborted", cause);

    const next = resolveNativeTransactionState(binding);
    expect(next).not.toBe(failed);
    expect(statementRefusalOf(next, {}, {})).toBe(undefined);
  });
});

describe("SQLite transaction-end probe declarations", () => {
  it("declares one probe per driver, as data", () => {
    expect(SQLITE_TRANSACTION_END_PROBES).toEqual({
      "better-sqlite3": "connection-in-transaction",
      "bun:sqlite": "connection-in-transaction",
      "libsql-local-transaction": "transaction-handle-closed",
      "libsql-local-session": "none",
      "libsql-remote": "none",
      "sql.js": "none",
      "durable-object": "none",
      unknown: "none",
    });
  });

  const noop = (): undefined => undefined;
  const betterSqlite3 = { prepare: noop, pragma: noop, inTransaction: true };
  const bunSqlite = {
    prepare: noop,
    query: noop,
    run: noop,
    exec: noop,
    serialize: noop,
    filename: ":memory:",
    inTransaction: true,
  };
  const sqlJs = {
    prepare: noop,
    exec: noop,
    run: noop,
    export: noop,
    getRowsModified: noop,
  };
  const durableObjectStorage = {
    transaction: noop,
    transactionSync: noop,
    sql: { exec: noop },
  };
  function libsqlClient(protocol: string): object {
    return { protocol, execute: noop, batch: noop, executeMultiple: noop };
  }
  const libsqlTransaction = { closed: false };

  it.each([
    ["better-sqlite3", betterSqlite3, undefined],
    ["bun:sqlite", bunSqlite, undefined],
    ["sql.js", sqlJs, undefined],
    ["durable-object", durableObjectStorage, undefined],
    ["libsql-local-transaction", libsqlClient("file"), libsqlTransaction],
    ["libsql-local-session", libsqlClient("file"), undefined],
    ["libsql-remote", libsqlClient("https"), libsqlTransaction],
    ["libsql-remote", libsqlClient("wss"), libsqlTransaction],
    ["unknown", {}, undefined],
  ] as const)("classifies a %s session", (driver, client, transaction) => {
    const session = { client, libsqlTransaction: transaction };
    expect(classifySqliteSessionDriver(session)).toBe(driver);
    expect(sqliteTransactionEndProbe(session)).toMatchObject({
      driver,
      declaration: SQLITE_TRANSACTION_END_PROBES[driver],
    });
  });

  it("reads the connection's autocommit state where the driver reports it", () => {
    const client = { ...betterSqlite3 };
    const probe = sqliteTransactionEndProbe({
      client,
      libsqlTransaction: undefined,
    });
    if (probe.declaration === "none") throw new Error("expected a probe");
    expect(probe.isTransactionOpen()).toBe(true);
    client.inTransaction = false;
    expect(probe.isTransactionOpen()).toBe(false);
  });

  it("reads a local libSQL transaction's closed flag", () => {
    const transaction = { closed: false };
    const probe = sqliteTransactionEndProbe({
      client: libsqlClient("file"),
      libsqlTransaction: transaction,
    });
    if (probe.declaration === "none") throw new Error("expected a probe");
    expect(probe.isTransactionOpen()).toBe(true);
    transaction.closed = true;
    expect(probe.isTransactionOpen()).toBe(false);
  });

  it("refuses to read an unavailable autocommit flag as idle", () => {
    const client: {
      prepare: () => undefined;
      pragma: () => undefined;
      inTransaction?: boolean;
    } = {
      ...betterSqlite3,
    };
    const probe = sqliteTransactionEndProbe({
      client,
      libsqlTransaction: undefined,
    });
    if (probe.declaration === "none") throw new Error("expected a probe");
    delete client.inTransaction;
    expect(() => probe.isTransactionOpen()).toThrow(TypeError);
  });
});
