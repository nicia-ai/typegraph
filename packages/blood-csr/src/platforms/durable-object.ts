import { ConfigurationError, type GraphDef } from "@nicia-ai/typegraph";
import type { AcceleratableStore } from "@nicia-ai/typegraph/store";

import {
  type BloodCsrAccelerator,
  type CreateBloodCsrAcceleratorOptions,
  withBloodCsr,
} from "../accelerator";

const DEFAULT_SNAPSHOT_TABLE = "_typegraph_blood_csr_chunks";
const DEFAULT_CHUNK_BYTES = 512 * 1024;
const MIN_CHUNK_BYTES = 1024;
const MAX_CHUNK_BYTES = 1_500_000;
const SQL_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const COLLECTION_MUTATOR_METHODS = new Set<string>([
  "create",
  "createFromId",
  "upsert",
  "update",
  "updateWhere",
  "delete",
  "hardDelete",
  "bulkCreate",
  "bulkUpsert",
  "bulkDelete",
  "batchCreate",
  "batchDelete",
  "restore",
]);

const STORE_MUTATOR_METHODS = new Set<string>([
  "transaction",
  "withTransaction",
  "clear",
  "import",
  "merge",
]);

const IDENTITY_MUTATOR_METHODS = new Set<string>([
  "assertSameAs",
  "retractSameAs",
  "merge",
  "split",
  "setCanonical",
  "link",
  "unlink",
]);

const ACCELERATOR_READ_METHODS = new Set<string>([
  "vectorSearch",
  "localPersonalizedPageRank",
  "hybridGraphRag",
  "triangleCount",
  "sync",
]);

/**
 * Structural subset of Cloudflare's `DurableObjectStorage` required for
 * chunked `.tgcsr` v2 persistence and opt-in alarm scheduling.
 */
export type DurableObjectSqlStorageLike = Readonly<{
  sql: Readonly<{
    exec: (
      query: string,
      ...bindings: unknown[]
    ) => Readonly<{
      toArray: () => Record<string, unknown>[];
    }>;
  }>;
  transactionSync?: <T>(callback: () => T) => T;
  setAlarm?: (scheduledTime: number | Date) => Promise<void>;
}>;

export type CreateDurableObjectBloodCsrOptions =
  CreateBloodCsrAcceleratorOptions &
    Readonly<{
      /** Chunked DO SQLite snapshot table name (default: `"_typegraph_blood_csr_chunks"`). */
      snapshotTableName?: string | undefined;
      /** Maximum bytes per BLOB chunk row (default: `512 KiB`, safely below DO SQLite's 2 MiB limit). */
      chunkBytes?: number | undefined;
      /** Auto-hydrate from SQL when no snapshot exists on cold start (default: `true`). */
      autoHydrate?: boolean | undefined;
      /**
       * Opt-in debounce delay (ms) for automatically calling `storage.setAlarm(...)`
       * after a store mutation marks the CSR dirty. Default `undefined` (never
       * touches the Durable Object alarm slot unless explicitly configured).
       */
      alarmDelayMs?: number | undefined;
    }>;

export type DurableObjectReadyResult = Readonly<{
  source: "snapshot" | "hydrated" | "empty";
  bytes: number;
  chunks: number;
}>;

export type DurableObjectPersistResult = Readonly<{
  bytes: number;
  chunks: number;
}>;

export type DurableObjectAlarmResult = Readonly<{
  persisted: boolean;
  bytes: number;
  chunks: number;
}>;

export type DurableObjectBloodCsrHandle<
  TStore extends AcceleratableStore<GraphDef>,
> = Readonly<{
  /** Accelerated Store facade with automatic cold-start load, query pushdown, and write-through dirty tracking. */
  store: TStore;
  /** Underlying Blood CSR accelerator (also cold-start aware). */
  accelerator: BloodCsrAccelerator<TStore["graph"]>;
  /** Provisions the chunked snapshot table and cold-loads `.tgcsr` v2 if present (idempotent). */
  ready: () => Promise<DurableObjectReadyResult>;
  /** Exports the current `.tgcsr` v2 snapshot and atomically persists chunked BLOB rows into DO SQLite. */
  persist: () => Promise<DurableObjectPersistResult>;
  /** Call from your Durable Object's `alarm()` handler to flush dirty snapshots off the request path. */
  onAlarm: () => Promise<DurableObjectAlarmResult>;
  /** Deletes stored snapshot chunks for this graph from DO SQLite. */
  deleteSnapshot: () => void;
}>;

function validateTableName(name: string): string {
  if (!SQL_IDENTIFIER_PATTERN.test(name)) {
    throw new ConfigurationError(
      `Invalid Durable Object snapshotTableName "${name}". Must match ${SQL_IDENTIFIER_PATTERN.source}.`,
      { snapshotTableName: name },
    );
  }
  return name;
}

function validateChunkBytes(chunkBytes: number): number {
  if (
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < MIN_CHUNK_BYTES ||
    chunkBytes > MAX_CHUNK_BYTES
  ) {
    throw new ConfigurationError(
      `Durable Object chunkBytes must be an integer in [${MIN_CHUNK_BYTES}, ${MAX_CHUNK_BYTES}], got ${String(chunkBytes)}.`,
      { chunkBytes },
    );
  }
  return chunkBytes;
}

function toUint8ArrayPayload(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  throw new Error(
    "Durable Object snapshot chunk payload is not a binary ArrayBuffer/Uint8Array.",
  );
}

function chunkBytesArray(
  bytes: Uint8Array,
  chunkSize: number,
): readonly Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    chunks.push(
      bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)),
    );
  }
  return chunks;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function wrapMutatingObject<T extends object>(
  target: T,
  mutatorNames: ReadonlySet<string>,
  onMutated: () => void,
): T {
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      const method = value as (...args: readonly unknown[]) => unknown;
      if (typeof property === "string" && mutatorNames.has(property)) {
        return (...args: readonly unknown[]): unknown => {
          const result = Reflect.apply(method, object, args);
          if (result instanceof Promise) {
            return result.then((resolved: unknown) => {
              onMutated();
              return resolved;
            });
          }
          onMutated();
          return result;
        };
      }
      return (...args: readonly unknown[]): unknown =>
        Reflect.apply(method, object, args);
    },
  });
}

function wrapCollectionMap<T extends object>(
  target: T,
  onMutated: () => void,
): T {
  const wrappedCache = new WeakMap<object, object>();
  return new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value === "object" && value !== null) {
        let wrapped = wrappedCache.get(value);
        if (wrapped === undefined) {
          wrapped = wrapMutatingObject(
            value,
            COLLECTION_MUTATOR_METHODS,
            onMutated,
          );
          wrappedCache.set(value, wrapped);
        }
        return wrapped;
      }
      return value;
    },
  });
}

/**
 * Turnkey Cloudflare Durable Object wrapper for `@nicia-ai/typegraph-blood-csr`:
 *
 * - Auto-provisions a chunked DO SQLite BLOB table (`512 KiB` chunks).
 * - Cold-loads `.tgcsr` v2 automatically on first read (~4–10 ms) with 0 SQL on clean reads.
 * - Tracks local writes through `store.nodes.*`, `store.edges.*`, `store.transaction()`,
 *   and `store.clear()` via a dirty flag (delta-syncs on next read when `revisionChanges`
 *   is installed, or re-hydrates otherwise).
 * - Flushes `.tgcsr` v2 snapshots off the request path via `persist()` / `onAlarm()`.
 */
export function createDurableObjectBloodCsr<
  TStore extends AcceleratableStore<GraphDef>,
>(
  baseStore: TStore,
  storage: DurableObjectSqlStorageLike,
  options: CreateDurableObjectBloodCsrOptions = {},
): DurableObjectBloodCsrHandle<TStore> {
  const tableName = validateTableName(
    options.snapshotTableName ?? DEFAULT_SNAPSHOT_TABLE,
  );
  const chunkBytes = validateChunkBytes(
    options.chunkBytes ?? DEFAULT_CHUNK_BYTES,
  );
  const autoHydrate = options.autoHydrate ?? true;
  const alarmDelayMs = options.alarmDelayMs;
  if (
    alarmDelayMs !== undefined &&
    (!Number.isFinite(alarmDelayMs) || alarmDelayMs < 0)
  ) {
    throw new ConfigurationError(
      `Durable Object alarmDelayMs must be a non-negative finite number, got ${String(alarmDelayMs)}.`,
      { alarmDelayMs },
    );
  }

  const { store: innerStore, accelerator: innerAccelerator } = withBloodCsr(
    baseStore,
    {
      ...options,
      syncMode: options.syncMode ?? "manual",
    },
  );

  const graphId = baseStore.graphId;
  let tableProvisioned = false;
  let readyPromise: Promise<DurableObjectReadyResult> | undefined;
  let needsPersist = false;
  let alarmScheduled = false;

  function ensureSnapshotTable(): void {
    if (tableProvisioned) return;
    storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS "${tableName}" (
        graph_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        payload BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (graph_id, chunk_index)
      )`,
    );
    tableProvisioned = true;
  }

  function markStoreMutated(): void {
    innerAccelerator.markDirty();
    needsPersist = true;
    if (
      alarmDelayMs !== undefined &&
      !alarmScheduled &&
      typeof storage.setAlarm === "function"
    ) {
      alarmScheduled = true;
      void storage.setAlarm(Date.now() + alarmDelayMs).catch(() => {
        alarmScheduled = false;
      });
    }
  }

  function ready(): Promise<DurableObjectReadyResult> {
    if (readyPromise !== undefined) return readyPromise;
    readyPromise = (async (): Promise<DurableObjectReadyResult> => {
      ensureSnapshotTable();
      if (innerAccelerator.isHydrated()) {
        return { source: "hydrated", bytes: 0, chunks: 0 };
      }
      const rows = storage.sql
        .exec(
          `SELECT payload FROM "${tableName}" WHERE graph_id = ? ORDER BY chunk_index ASC`,
          graphId,
        )
        .toArray();
      if (rows.length > 0) {
        const chunks = rows.map((row) => toUint8ArrayPayload(row["payload"]));
        const bytes = concatChunks(chunks);
        try {
          await innerAccelerator.loadSnapshot(bytes);
          return {
            source: "snapshot",
            bytes: bytes.byteLength,
            chunks: chunks.length,
          };
        } catch {
          // Corrupted or incompatible snapshot: fall through to SQL hydration
          storage.sql.exec(
            `DELETE FROM "${tableName}" WHERE graph_id = ?`,
            graphId,
          );
        }
      }
      if (autoHydrate) {
        await innerAccelerator.sync();
        return { source: "hydrated", bytes: 0, chunks: 0 };
      }
      return { source: "empty", bytes: 0, chunks: 0 };
    })().catch((error: unknown) => {
      readyPromise = undefined;
      throw error;
    });
    return readyPromise;
  }

  async function persist(): Promise<DurableObjectPersistResult> {
    await ready();
    await innerAccelerator.sync();
    const bytes = innerAccelerator.exportSnapshot();
    const chunks = chunkBytesArray(bytes, chunkBytes);
    const nowIso = new Date().toISOString();

    const writeAll = (): void => {
      storage.sql.exec(
        `DELETE FROM "${tableName}" WHERE graph_id = ?`,
        graphId,
      );
      for (const [chunkIndex, chunk] of chunks.entries()) {
        storage.sql.exec(
          `INSERT INTO "${tableName}" (graph_id, chunk_index, payload, updated_at) VALUES (?, ?, ?, ?)`,
          graphId,
          chunkIndex,
          chunk,
          nowIso,
        );
      }
    };

    if (typeof storage.transactionSync === "function") {
      storage.transactionSync(writeAll);
    } else {
      writeAll();
    }

    needsPersist = false;
    alarmScheduled = false;
    return { bytes: bytes.byteLength, chunks: chunks.length };
  }

  async function onAlarm(): Promise<DurableObjectAlarmResult> {
    alarmScheduled = false;
    if (!needsPersist && innerAccelerator.isHydrated()) {
      return { persisted: false, bytes: 0, chunks: 0 };
    }
    const result = await persist();
    return { persisted: true, ...result };
  }

  function deleteSnapshot(): void {
    ensureSnapshotTable();
    storage.sql.exec(`DELETE FROM "${tableName}" WHERE graph_id = ?`, graphId);
    readyPromise = undefined;
  }

  // Wrap accelerator methods so cold-start ready() runs automatically before reads
  const accelerator: BloodCsrAccelerator<TStore["graph"]> = new Proxy(
    innerAccelerator,
    {
      get(object, property) {
        const value: unknown = Reflect.get(object, property, object);
        if (
          typeof value === "function" &&
          typeof property === "string" &&
          ACCELERATOR_READ_METHODS.has(property)
        ) {
          const method = value as (...args: readonly unknown[]) => unknown;
          return async (...args: readonly unknown[]): Promise<unknown> => {
            await ready();
            return Reflect.apply(method, object, args);
          };
        }
        return value;
      },
    },
  );

  // Wrap innerStore.algorithms so every algorithm auto-awaits ready()
  const rawAlgorithms = Reflect.get(
    innerStore,
    "algorithms",
    innerStore,
  ) as object;
  const readyAlgorithms = new Proxy(rawAlgorithms, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function") return value;
      const method = value as (...args: readonly unknown[]) => unknown;
      return async (...args: readonly unknown[]): Promise<unknown> => {
        await ready();
        return Reflect.apply(method, object, args);
      };
    },
  });

  function wrapQueryBuilderWithReady(builder: object): object {
    return new Proxy(builder, {
      get(object, property) {
        const value: unknown = Reflect.get(object, property, object);
        if (typeof value !== "function") return value;
        const method = value as (...args: readonly unknown[]) => unknown;
        if (property === "execute") {
          return async (...args: readonly unknown[]): Promise<unknown> => {
            await ready();
            return Reflect.apply(method, object, args);
          };
        }
        return (...args: readonly unknown[]): unknown => {
          const result = Reflect.apply(method, object, args);
          if (
            typeof result === "object" &&
            result !== null &&
            !(result instanceof Promise) &&
            property !== "toAst" &&
            property !== "toSQL" &&
            property !== "compile"
          ) {
            return wrapQueryBuilderWithReady(result);
          }
          return result;
        };
      },
    });
  }

  let wrappedNodes: object | undefined;
  let wrappedEdges: object | undefined;
  let wrappedIdentity: object | undefined;

  const store: TStore = new Proxy(innerStore, {
    get(target, property) {
      if (property === "algorithms") {
        return readyAlgorithms;
      }
      if (property === "nodes") {
        const raw = Reflect.get(target, property, target);
        if (typeof raw === "object" && raw !== null) {
          wrappedNodes ??= wrapCollectionMap(raw, markStoreMutated);
          return wrappedNodes;
        }
        return raw;
      }
      if (property === "edges") {
        const raw = Reflect.get(target, property, target);
        if (typeof raw === "object" && raw !== null) {
          wrappedEdges ??= wrapCollectionMap(raw, markStoreMutated);
          return wrappedEdges;
        }
        return raw;
      }
      if (property === "identity") {
        const raw = Reflect.get(target, property, target);
        if (typeof raw === "object" && raw !== null) {
          wrappedIdentity ??= wrapMutatingObject(
            raw,
            IDENTITY_MUTATOR_METHODS,
            markStoreMutated,
          );
          return wrappedIdentity;
        }
        return raw;
      }
      if (property === "query") {
        const nativeQuery = Reflect.get(target, property, target) as (
          ...args: readonly unknown[]
        ) => unknown;
        return (...args: readonly unknown[]): unknown => {
          const builder = Reflect.apply(nativeQuery, target, args);
          if (typeof builder === "object" && builder !== null) {
            return wrapQueryBuilderWithReady(builder);
          }
          return builder;
        };
      }
      if (property === "batchOnce") {
        const nativeBatchOnce = Reflect.get(target, property, target) as (
          ...args: readonly unknown[]
        ) => Promise<unknown>;
        return async (...args: readonly unknown[]): Promise<unknown> => {
          await ready();
          return Reflect.apply(nativeBatchOnce, target, args);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value === "function") {
        const method = value as (...args: readonly unknown[]) => unknown;
        if (
          typeof property === "string" &&
          STORE_MUTATOR_METHODS.has(property)
        ) {
          return (...args: readonly unknown[]): unknown => {
            const result = Reflect.apply(method, target, args);
            if (result instanceof Promise) {
              return result.then((resolved: unknown) => {
                markStoreMutated();
                return resolved;
              });
            }
            markStoreMutated();
            return result;
          };
        }
        return (...args: readonly unknown[]): unknown =>
          Reflect.apply(method, target, args);
      }
      return value;
    },
  });

  return {
    store,
    accelerator,
    ready,
    persist,
    onAlarm,
    deleteSnapshot,
  };
}
