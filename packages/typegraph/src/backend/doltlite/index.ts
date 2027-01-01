import path from "node:path";

import { type DatabaseSync } from "@dolthub/doltlite";

import { ConfigurationError } from "../../errors";
import { type FulltextStrategy } from "../../query/dialect/fulltext-strategy";
import { doltliteVec1Strategy } from "../../query/dialect/vector/doltlite-vec1-strategy";
import { requireDefined } from "../../utils/presence";
import { markBundledRootAutocommitEligible } from "../capabilities/autocommit-single-statement";
import { wrapWithManagedClose } from "../derive-backend";
import {
  type DoltliteDatabase,
  openDoltliteDatabase,
} from "../drizzle/doltlite-connection";
import { deriveReadOnlyBackend } from "../read-only-backend";
import {
  type AnySqliteDatabase,
  createSqliteBackend,
  type SqliteBackendOptions,
  type SqliteTables,
} from "../sqlite";
import { refuseReadOnlyOptions } from "../sqlite/local-options";
import { type AdapterBackend } from "../types";
import { type DoltliteConnectionOptions } from "./options";
import { registerDoltliteSource } from "./registry";
export type { DoltliteDatabase } from "../drizzle/doltlite-connection";
export type { DoltliteOpenMode } from "./options";
export { commitDoltlite } from "./version-control";
export { doltliteWorkingCopyStrategy } from "./working-copy";

export type DoltliteBackendOptions = DoltliteConnectionOptions &
  Readonly<{
    tables?: SqliteTables;
    fulltext?: FulltextStrategy | false;
    schemaProvisioning?: SqliteBackendOptions["schemaProvisioning"];
    capabilities?: SqliteBackendOptions["capabilities"];
  }>;

export type DoltliteBackendResult = Readonly<{
  backend: AdapterBackend<AnySqliteDatabase>;
  db: DoltliteDatabase;
  connection: DatabaseSync;
}>;

function resolveDatabasePath(options: DoltliteBackendOptions): string {
  const isReadOnly = options.openMode === "read-only";
  if (
    options.openMode !== undefined &&
    options.openMode !== "create" &&
    !isReadOnly
  ) {
    throw new ConfigurationError(
      'DoltLite openMode must be "create" or "read-only".',
      { code: "DOLTLITE_INVALID_OPEN_MODE", openMode: options.openMode },
    );
  }
  if (options.path?.startsWith("file:") === true) {
    throw new ConfigurationError(
      "DoltLite requires a filesystem path, not a SQLite file URI",
    );
  }
  if (options.path !== undefined && options.path !== ":memory:")
    return path.resolve(options.path);
  if (isReadOnly) {
    throw new ConfigurationError(
      'DoltLite openMode "read-only" requires a database file path.',
      { code: "DOLTLITE_FILE_REQUIRED" },
    );
  }
  return ":memory:";
}

/** Opens a DoltLite database through the SQLite dialect and provisions it. */
export async function createDoltliteBackend(
  options: DoltliteBackendOptions = {},
): Promise<DoltliteBackendResult> {
  const timeout = options.busyTimeoutMs ?? 0;
  if (!Number.isSafeInteger(timeout) || timeout < 0) {
    throw new ConfigurationError(
      "busyTimeoutMs must be a nonnegative safe integer",
    );
  }
  const databasePath = resolveDatabasePath(options);
  const isReadOnly = options.openMode === "read-only";
  if (isReadOnly && options.schemaProvisioning === "transactional")
    refuseReadOnlyOptions(["schemaProvisioning"]);

  const { connection, db } = openDoltliteDatabase(databasePath, {
    readOnly: isReadOnly,
  });
  try {
    connection.exec(
      `PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${timeout}`,
    );
    if (options.branch !== undefined)
      connection.prepare("SELECT dolt_checkout(?)").get(options.branch);
    const backend = createSqliteBackend(db, {
      ...(options.tables === undefined ? {} : { tables: options.tables }),
      ...(options.fulltext === undefined ? {} : { fulltext: options.fulltext }),
      ...(options.schemaProvisioning === undefined ?
        {}
      : { schemaProvisioning: options.schemaProvisioning }),
      capabilities: {
        ...options.capabilities,
        graphAnalytics: {
          supported: options.capabilities?.graphAnalytics?.supported ?? true,
          mathFunctions:
            options.capabilities?.graphAnalytics?.mathFunctions ?? true,
        },
      },
      ...(options.vector === false ? {} : { vector: doltliteVec1Strategy }),
      executionProfile: { isSync: true },
    });
    if (isReadOnly) await requireDefined(backend.assertBaseSchemaCurrent)();
    else await requireDefined(backend.bootstrapTables)();
    const managedBackend = wrapWithManagedClose(
      isReadOnly ? deriveReadOnlyBackend(backend) : backend,
      () => {
        connection.close();
      },
      connection,
    );
    registerDoltliteSource(managedBackend, {
      connection,
      options: { ...options, path: databasePath },
    });
    return {
      backend:
        isReadOnly ? managedBackend : (
          markBundledRootAutocommitEligible(managedBackend)
        ),
      db,
      connection,
    };
  } catch (error) {
    if (connection.isOpen) connection.close();
    throw error;
  }
}
