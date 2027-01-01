import { ConfigurationError, type GraphDef } from "@nicia-ai/typegraph";
import {
  type AcceleratableStore,
  createAcceleratorContext,
} from "@nicia-ai/typegraph/store";

import {
  type BloodCsrAccelerator,
  type CreateBloodCsrAcceleratorOptions,
  withBloodCsr,
} from "../accelerator";
import {
  loadSnapshotFromCacheOrR2,
  type LoadSnapshotFromCacheOrR2Result,
  type R2SnapshotBucket,
  saveSnapshotToR2AndCache,
  type WorkersCacheLike,
} from "../cloudflare-snapshot";

const DEFAULT_POSTGRES_SNAPSHOT_TABLE = "_typegraph_blood_csr_snapshots";
const SQL_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const HEX_CHARS = "0123456789abcdef";

function bytesToHex(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (const byte of bytes) {
    parts.push(
      HEX_CHARS[(byte >>> 4) & 0x0f] ?? "0",
      HEX_CHARS[byte & 0x0f] ?? "0",
    );
  }
  return parts.join("");
}

function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.startsWith(String.raw`\x`) ? hex.slice(2) : hex;
  if (normalized.length % 2 !== 0) {
    throw new Error("Invalid hex-encoded BYTEA snapshot payload length.");
  }
  const out = new Uint8Array(normalized.length / 2);
  for (let index = 0; index < out.length; index++) {
    const parsed = Number.parseInt(
      normalized.slice(index * 2, index * 2 + 2),
      16,
    );
    if (Number.isNaN(parsed)) {
      throw new TypeError("Invalid hex character in BYTEA snapshot payload.");
    }
    out[index] = parsed;
  }
  return out;
}

function validateTableName(name: string): string {
  if (!SQL_IDENTIFIER_PATTERN.test(name)) {
    throw new ConfigurationError(
      `Invalid PostgreSQL persistTable "${name}". Must match ${SQL_IDENTIFIER_PATTERN.source}.`,
      { persistTable: name },
    );
  }
  return name;
}

function isUndefinedTableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const record = error as Readonly<{
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  }>;
  if (record.code === "42P01") return true;
  if (
    typeof record.message === "string" &&
    record.message.includes("does not exist")
  ) {
    return true;
  }
  if (record.cause !== undefined) return isUndefinedTableError(record.cause);
  return false;
}

export type CreatePostgresBloodCsrOptions = CreateBloodCsrAcceleratorOptions &
  Readonly<{
    /** PostgreSQL `BYTEA` snapshot table name (default: `"_typegraph_blood_csr_snapshots"`). */
    persistTable?: string | undefined;
  }>;

export type PostgresSnapshotSaveResult = Readonly<{
  bytes: number;
  revision: bigint;
}>;

export type PostgresSnapshotLoadResult = Readonly<{
  loaded: boolean;
  bytes: number;
  revision: bigint;
}>;

export type PostgresBloodCsrHandle<
  TStore extends AcceleratableStore<GraphDef>,
> = Readonly<{
  /** Accelerated Store facade (algorithms + `store.query()` & `store.batchOnce()` recursive pushdown). */
  store: TStore;
  /** Underlying Blood CSR accelerator (`vectorSearch`, `hybridGraphRag`, `localPersonalizedPageRank`, etc.). */
  accelerator: BloodCsrAccelerator<TStore["graph"]>;
  /** Provisions the `BYTEA` snapshot table idempotently. */
  ensureSnapshotTable: () => Promise<void>;
  /** Exports `.tgcsr` v2 and upserts it into PostgreSQL `BYTEA` using driver-portable hex encoding. */
  saveSnapshotToPostgres: () => Promise<PostgresSnapshotSaveResult>;
  /** Loads `.tgcsr` v2 from PostgreSQL `BYTEA` directly into WASM (0 V8 mirrors). */
  loadSnapshotFromPostgres: () => Promise<PostgresSnapshotLoadResult>;
  /** Deletes the persisted snapshot row for this graph from PostgreSQL. */
  deleteSnapshotFromPostgres: () => Promise<void>;
}>;

/**
 * Turnkey PostgreSQL & PGlite wrapper for `@nicia-ai/typegraph-blood-csr`:
 *
 * - Accelerates `store.algorithms.*`, `vectorSearch`, `hybridGraphRag`, and
 *   `store.query()` / `store.batchOnce()` recursive pushdown (breaking PostgreSQL's
 *   25-plan `maxRecursiveBatchPlans` ceiling with 0 recursive CTEs!).
 * - Provides driver-portable hex-encoded `BYTEA` snapshot persistence (`decode($3, 'hex')`
 *   / `encode(payload, 'hex')`) verified across PGlite, `node-postgres`, `postgres.js`,
 *   and `neon-http`.
 */
export function createPostgresBloodCsr<
  TStore extends AcceleratableStore<GraphDef>,
>(
  baseStore: TStore,
  options: CreatePostgresBloodCsrOptions = {},
): PostgresBloodCsrHandle<TStore> {
  const tableName = validateTableName(
    options.persistTable ?? DEFAULT_POSTGRES_SNAPSHOT_TABLE,
  );
  const { store, accelerator } = withBloodCsr(baseStore, {
    ...options,
    syncMode: options.syncMode ?? "auto",
  });
  const ctx = createAcceleratorContext(baseStore);
  const graphId = baseStore.graphId;

  function requireExecuteRaw(): NonNullable<typeof ctx.backend.executeRaw> {
    if (ctx.backend.executeRaw === undefined) {
      throw new ConfigurationError(
        "PostgreSQL Blood CSR snapshot persistence requires backend.executeRaw support.",
        { graphId, persistTable: tableName },
      );
    }
    return ctx.backend.executeRaw;
  }

  async function ensureSnapshotTable(): Promise<void> {
    const ddl = `CREATE TABLE IF NOT EXISTS "${tableName}" (
      graph_id TEXT PRIMARY KEY,
      revision BIGINT NOT NULL,
      payload BYTEA NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;
    if (ctx.backend.executeDdl !== undefined) {
      await ctx.backend.executeDdl(ddl);
      return;
    }
    const executeRaw = requireExecuteRaw();
    await executeRaw(ddl, []);
  }

  async function saveSnapshotToPostgres(): Promise<PostgresSnapshotSaveResult> {
    await ensureSnapshotTable();
    if (!accelerator.isHydrated()) {
      await accelerator.sync();
    }
    const bytes = accelerator.exportSnapshot();
    const revision = accelerator.stats().revision;
    const executeRaw = requireExecuteRaw();
    await executeRaw(
      `INSERT INTO "${tableName}" (graph_id, revision, payload, updated_at)
       VALUES ($1, $2, decode($3, 'hex'), NOW())
       ON CONFLICT (graph_id) DO UPDATE SET
         revision = EXCLUDED.revision,
         payload = EXCLUDED.payload,
         updated_at = NOW()`,
      [graphId, revision.toString(), bytesToHex(bytes)],
    );
    return { bytes: bytes.byteLength, revision };
  }

  async function loadSnapshotFromPostgres(): Promise<PostgresSnapshotLoadResult> {
    const executeRaw = requireExecuteRaw();
    let rows: readonly Readonly<{
      revision: string | number | bigint;
      payload_hex: string;
    }>[];
    try {
      rows = await executeRaw<{
        revision: string | number | bigint;
        payload_hex: string;
      }>(
        `SELECT revision, encode(payload, 'hex') AS payload_hex
         FROM "${tableName}"
         WHERE graph_id = $1`,
        [graphId],
      );
    } catch (error) {
      if (isUndefinedTableError(error)) {
        return { loaded: false, bytes: 0, revision: 0n };
      }
      throw error;
    }
    const row = rows[0];
    if (row === undefined || typeof row.payload_hex !== "string") {
      return { loaded: false, bytes: 0, revision: 0n };
    }
    const bytes = hexToBytes(row.payload_hex);
    await accelerator.loadSnapshot(bytes);
    return {
      loaded: true,
      bytes: bytes.byteLength,
      revision: BigInt(row.revision),
    };
  }

  async function deleteSnapshotFromPostgres(): Promise<void> {
    const executeRaw = requireExecuteRaw();
    try {
      await executeRaw(`DELETE FROM "${tableName}" WHERE graph_id = $1`, [
        graphId,
      ]);
    } catch (error) {
      if (isUndefinedTableError(error)) return;
      throw error;
    }
  }

  return {
    store,
    accelerator,
    ensureSnapshotTable,
    saveSnapshotToPostgres,
    loadSnapshotFromPostgres,
    deleteSnapshotFromPostgres,
  };
}

export type CreateNeonBloodCsrOptions = CreatePostgresBloodCsrOptions &
  Readonly<{
    /** Optional Cloudflare R2 bucket for edge `.tgcsr` v2 distribution (Neon + Workers). */
    r2?: R2SnapshotBucket | undefined;
    /** Optional Workers Cache API (`caches.default`) layered in front of R2. */
    cache?: WorkersCacheLike | undefined;
    /** Object key inside `r2` (defaults to `typegraph-blood-csr/${graphId}.tgcsr`). */
    snapshotKey?: string | undefined;
    /** Workers Cache API TTL in seconds (default: 300). */
    cacheTtlSeconds?: number | undefined;
    /** Synthetic HTTPS cache URL override (defaults to `https://tgcsr.internal/<key>`). */
    cacheUrl?: string | undefined;
  }>;

export type NeonBloodCsrHandle<TStore extends AcceleratableStore<GraphDef>> =
  PostgresBloodCsrHandle<TStore> &
    Readonly<{
      /** Saves `.tgcsr` v2 to R2 + Cache API (when `r2` is configured) or Postgres `BYTEA` otherwise. */
      saveSnapshot: () => Promise<
        | Readonly<{ key: string; byteLength: number }>
        | PostgresSnapshotSaveResult
      >;
      /** Cold-loads `.tgcsr` v2 from Cache API / R2 (when `r2` is configured) or Postgres `BYTEA` otherwise. */
      loadSnapshot: () => Promise<
        LoadSnapshotFromCacheOrR2Result | PostgresSnapshotLoadResult
      >;
    }>;

/**
 * Turnkey Neon Serverless & `neon-http` wrapper for `@nicia-ai/typegraph-blood-csr`:
 *
 * - Unlocks whole-graph analytics (`pageRank`, `personalizedPageRank`,
 *   `weaklyConnectedComponents`, `labelPropagation`), `vectorSearch`,
 *   `hybridGraphRag`, and `batchOnce()` recursive pushdown even on
 *   transactionless `neon-http` where SQL `CREATE TEMP TABLE` is unavailable.
 * - Defaults to `syncMode: "auto"` (revisionChanges delta tailing when installed,
 *   lightweight fingerprint otherwise) and supports both Edge R2 + Cache API and
 *   PostgreSQL `BYTEA` snapshot persistence.
 */
export function createNeonBloodCsr<TStore extends AcceleratableStore<GraphDef>>(
  baseStore: TStore,
  options: CreateNeonBloodCsrOptions = {},
): NeonBloodCsrHandle<TStore> {
  const pgHandle = createPostgresBloodCsr(baseStore, {
    ...options,
    syncMode: options.syncMode ?? "auto",
  });
  const r2Bucket = options.r2;
  const cache = options.cache;
  const snapshotKey =
    options.snapshotKey ?? `typegraph-blood-csr/${baseStore.graphId}.tgcsr`;

  async function saveSnapshot(): Promise<
    Readonly<{ key: string; byteLength: number }> | PostgresSnapshotSaveResult
  > {
    if (r2Bucket !== undefined) {
      if (!pgHandle.accelerator.isHydrated()) {
        await pgHandle.accelerator.sync();
      }
      return saveSnapshotToR2AndCache(pgHandle.accelerator, {
        bucket: r2Bucket,
        cache,
        key: snapshotKey,
        cacheTtlSeconds: options.cacheTtlSeconds,
        cacheUrl: options.cacheUrl,
      });
    }
    return pgHandle.saveSnapshotToPostgres();
  }

  async function loadSnapshot(): Promise<
    LoadSnapshotFromCacheOrR2Result | PostgresSnapshotLoadResult
  > {
    if (r2Bucket !== undefined) {
      return loadSnapshotFromCacheOrR2(pgHandle.accelerator, {
        bucket: r2Bucket,
        cache,
        key: snapshotKey,
        cacheTtlSeconds: options.cacheTtlSeconds,
        cacheUrl: options.cacheUrl,
      });
    }
    return pgHandle.loadSnapshotFromPostgres();
  }

  return {
    ...pgHandle,
    saveSnapshot,
    loadSnapshot,
  };
}
