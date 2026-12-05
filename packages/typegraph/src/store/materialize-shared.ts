/**
 * Shared building blocks for schema-management and materialization verbs.
 * Each status-backed operation lazily bootstraps its per-deployment table;
 * this module centralizes focused bootstrap dispatch plus the bucketed
 * orchestration used by index materialization.
 */
import {
  dispatch,
  hasStatement,
  type KeyedSource,
} from "../backend/statements";
import { type GraphBackend } from "../backend/types";
import { settleAll } from "../utils/settle-all";
import { rootAdmitsConcurrentCalls } from "./root-savepoint-units";

/** What a status-table ensure goes through: the focused ensures and the full bootstrap. */
type StatusTableSource = KeyedSource<
  | "ensureKindRemovalsTable"
  | "ensureIndexMaterializationsTable"
  | "bootstrapTables"
>;

/**
 * Idempotently ensure a per-verb status table exists, preferring the
 * focused `ensure*Table` primitive when available and falling back to
 * the full `bootstrapTables` for legacy backends.
 *
 * Why focused: `bootstrapTables` issues 20+ `CREATE TABLE / CREATE
 * INDEX IF NOT EXISTS` statements covering every base table. Two
 * concurrent callers (e.g. two replicas of the same `schema_doc` both
 * starting up) deadlock on Postgres SHARE locks. Restricting the
 * ensure-step to a single table eliminates the cross-table lock cycle.
 * Backends still own any dialect-specific same-table race handling; the
 * PostgreSQL focused ensures retry their catalog uniqueness race.
 */
export async function ensureFocusedStatusTable(
  source: StatusTableSource,
  key: "ensureKindRemovalsTable" | "ensureIndexMaterializationsTable",
): Promise<void> {
  switch (key) {
    case "ensureKindRemovalsTable": {
      if (hasStatement(source, "ensureKindRemovalsTable")) {
        await dispatch(source, "ensureKindRemovalsTable");
        return;
      }
      break;
    }
    case "ensureIndexMaterializationsTable": {
      if (hasStatement(source, "ensureIndexMaterializationsTable")) {
        await dispatch(source, "ensureIndexMaterializationsTable");
        return;
      }
      break;
    }
  }
  if (hasStatement(source, "bootstrapTables")) {
    await dispatch(source, "bootstrapTables");
  }
}

/**
 * Bucketed orchestration for index-materialization runners.
 *
 * `stopOnError === true` runs sequentially in input order and
 * short-circuits after the first `failed` entry (returning the partial
 * results). On a `backend` that admits one call at a time
 * (`rootAdmitsConcurrentCalls`: an engine built over a caller's
 * transaction), items run sequentially in input order too, every item
 * included: a second bucket's build would otherwise be refused beside the
 * first. Otherwise items are grouped by `bucketKey` and the groups run
 * concurrently with each group sequential — the shape Postgres requires
 * for `CREATE INDEX CONCURRENTLY` (one in-flight build per relation).
 * Results always come back in input order regardless of how the buckets
 * resolved.
 */
export async function runBucketedMaterialization<
  TItem,
  TEntry extends { status: string },
>(
  backend: GraphBackend,
  items: readonly TItem[],
  options: Readonly<{ stopOnError?: boolean }>,
  bucketKey: (item: TItem) => string,
  runOne: (item: TItem) => Promise<TEntry>,
): Promise<readonly TEntry[]> {
  const stopOnError = options.stopOnError === true;
  if (stopOnError || !rootAdmitsConcurrentCalls(backend)) {
    const results: TEntry[] = [];
    for (const item of items) {
      const entry = await runOne(item);
      results.push(entry);
      if (stopOnError && entry.status === "failed") break;
    }
    return results;
  }

  const buckets = new Map<string, [number, TItem][]>();
  for (const [index, item] of items.entries()) {
    const key = bucketKey(item);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [[index, item]]);
    else bucket.push([index, item]);
  }

  const results: TEntry[] = Array.from({ length: items.length });
  await settleAll(
    [...buckets.values()].map((group) => async () => {
      for (const [index, item] of group) {
        results[index] = await runOne(item);
      }
    }),
  );
  return results;
}
