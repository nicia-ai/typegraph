/**
 * Server-PostgreSQL helpers for mixed-engine transaction trust tests.
 * Every PG case is gated on POSTGRES_URL; nothing runs or connects when unset.
 */
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";

import { generatePostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

export const PG_URL = process.env["POSTGRES_URL"];
export const HAS_PG = PG_URL !== undefined && PG_URL !== "";

/** A suffix unique to this run, for graph ids. */
export const RUN_SUFFIX = randomUUID().replaceAll("-", "").slice(0, 10);

export type ControlStatementLog = {
  label: string;
  pid: number | undefined;
  statement: string;
}[];

const CONTROL_PATTERN =
  /^\s*(SAVEPOINT|ROLLBACK TO|RELEASE|BEGIN|COMMIT|ROLLBACK)\b/i;

const pools: Pool[] = [];
let migratedUrl: Promise<string> | undefined;

/** Provisions this suite's isolated database (per file) and installs TypeGraph's tables once. */
export function pgDatabaseUrl(testFileUrl: string): Promise<string> {
  migratedUrl ??= (async () => {
    const url = await provisionPostgresTestDatabase(testFileUrl);
    const admin = new Pool({ connectionString: url, max: 1 });
    try {
      await admin.query(generatePostgresMigrationSQL());
    } finally {
      await admin.end();
    }
    return url;
  })();
  return migratedUrl;
}

/**
 * A node-postgres pool whose clients log every transaction-control statement
 * (SAVEPOINT / ROLLBACK TO / RELEASE / BEGIN / COMMIT / ROLLBACK) together with
 * the pool label and the server backend pid of the connection it ran on.
 */
export function makePgPool(
  url: string,
  label: string,
  log?: ControlStatementLog,
): Pool {
  const pool = new Pool({ connectionString: url, max: 4 });
  if (log !== undefined) {
    pool.on("connect", (client: PoolClient) => {
      const original = client.query.bind(client) as (
        ...args: unknown[]
      ) => unknown;
      (client as unknown as { query: (...args: unknown[]) => unknown }).query =
        (...args: unknown[]) => {
          const first = args[0];
          const text =
            typeof first === "string" ? first
            : typeof first === "object" && first !== null && "text" in first ?
              String(first.text)
            : "";
          if (CONTROL_PATTERN.test(text)) {
            log.push({
              label,
              pid: (client as unknown as { processID?: number }).processID,
              statement: text.trim().slice(0, 80),
            });
          }
          return original(...args);
        };
    });
  }
  pools.push(pool);
  return pool;
}

export function makePgBackend(pool: Pool) {
  return createPostgresBackend(drizzle(pool));
}

export function pgDrizzle(pool: Pool) {
  return drizzle(pool);
}

export async function closePgPools(): Promise<void> {
  await Promise.all(pools.splice(0).map((pool) => pool.end()));
}
