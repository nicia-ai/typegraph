/**
 * `createLocalSqliteStore`'s implementation body, loaded behind a dynamic
 * import from `./local-store.ts` so a missing `drizzle-orm` peer surfaces as
 * a typed refusal rather than a bare module-resolution stack (design §4.4b).
 *
 * This module owns every value import that reaches `drizzle-orm` for this
 * entrypoint. `local-store.ts` must hold no static reference to this module
 * — only the `import("./local-store-impl")` expression inside its factory —
 * so the dynamic import survives into its own chunk in both the ESM and CJS
 * shipped artifacts (I12).
 */
import { type GraphDef } from "../../core/define-graph";
import {
  type HistoryStore,
  type RecordedReadStore,
  type Store,
} from "../../store/store";
import { createSqliteTables } from "../drizzle/schema/sqlite";
import { openManagedStore } from "../managed-store";
import { createLocalSqliteBackend } from "./local";
import { refuseReadOnlySchemaManagement } from "./local-options";
// Type-only import: the option types are defined in `local-store.ts`, which
// is this module's ONLY caller. A static value import in the other direction
// would give `collectModuleEdges` a real edge from the store module to this
// one, turning I12's `load` verdict dirty; a type-only import is erased at
// runtime (no `verbatimModuleSyntax` in `tsconfig.base.json`), so this
// back-edge never becomes a value cycle — the same precedent documented at
// `src/errors/index.ts:26-29`.
import type { LocalSqliteStoreOptions } from "./local-store";

/** {@link createLocalSqliteStore}'s implementation body, verbatim from before the split. */
export async function createLocalSqliteStoreImpl<G extends GraphDef>(
  graph: G,
  options: LocalSqliteStoreOptions,
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>> {
  if (options.openMode === "read-only") {
    refuseReadOnlySchemaManagement(options.schemaManagement);
  }
  const tables =
    options.store?.schema === undefined ?
      undefined
    : createSqliteTables(options.store.schema.tables);
  const { backend } = createLocalSqliteBackend({
    ...(options.path === undefined ? {} : { path: options.path }),
    ...(options.openMode === undefined ? {} : { openMode: options.openMode }),
    ...(options.pragmas === undefined ? {} : { pragmas: options.pragmas }),
    ...(options.capabilities === undefined ?
      {}
    : { capabilities: options.capabilities }),
    ...(options.fulltext === undefined ? {} : { fulltext: options.fulltext }),
    ...(tables === undefined ? {} : { tables }),
  });
  return openManagedStore(graph, backend, options);
}
