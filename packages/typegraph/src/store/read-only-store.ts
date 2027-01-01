/**
 * The Store's half of a read-only backend.
 *
 * The backend refuses every write member (`../backend/read-only-backend.ts`),
 * which is what guarantees that nothing is written. Several Store writes read
 * first, though, and some of them end without writing (a delete of a missing
 * node, a get-or-create that finds its row, a best-effort maintenance verb).
 * These refusals make every write verb fail the same way, before any
 * statement, whatever the database holds.
 */
import { readOnlyBackendRefusal } from "../backend/read-only-backend";

/**
 * Every write verb on the Store itself. `store.transaction()` is absent: the
 * backend admits it with `accessMode: "read_only"` and refuses it otherwise.
 * `tests/backends/sqlite/local-read-only.test.ts` requires each Store method
 * to be listed here or named there as a read.
 */
export const STORE_WRITE_METHOD_NAMES = [
  "clear",
  "deprecateKinds",
  "erase",
  "evolve",
  "materializeIndexes",
  "materializeRemovals",
  "materializeSystemIndexes",
  "pruneRecordedInstants",
  "rebuildContribution",
  "rebuildIdentityClosure",
  "reembedVectorField",
  "refreshStatistics",
  "removeKinds",
  "repairContributions",
  "rotateAllocationOwner",
  "undeprecateKinds",
  "withEvolvedTransaction",
  "withRecordedTransaction",
] as const;

type WriteMethods<Name extends string> = Readonly<
  Record<Name, (...args: never[]) => Promise<unknown>>
>;

function refuseWriteMethods<const Name extends string>(
  target: WriteMethods<Name>,
  names: readonly Name[],
  surface: string,
): void {
  for (const name of names) {
    Object.defineProperty(target, name, {
      configurable: true,
      value: () =>
        Promise.reject(readOnlyBackendRefusal(`${surface}.${name}()`)),
    });
  }
}

/** Replaces every write verb of `store` with its refusal. */
export function refuseStoreWrites(
  store: WriteMethods<(typeof STORE_WRITE_METHOD_NAMES)[number]>,
): void {
  refuseWriteMethods(store, STORE_WRITE_METHOD_NAMES, "store");
}

/** Replaces the write verb of the Store's search facade with its refusal. */
export function refuseSearchWrites(
  search: WriteMethods<"rebuildFulltext">,
): void {
  refuseWriteMethods(search, ["rebuildFulltext"], "store.search");
}

/**
 * The write gate of a read-only Store's collections and identity facade: the
 * one a transaction puts in front of the same writes, refusing all of them.
 */
export const READ_ONLY_STORE_WRITE_GATE = {
  assertWritable(operation: string): never {
    throw readOnlyBackendRefusal(operation.replace(/^tx\./, "store."));
  },
} as const;
