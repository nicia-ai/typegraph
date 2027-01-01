import { type GraphDef } from "../../core/define-graph";
import { createSqliteTables } from "../drizzle/schema/sqlite";
import { openManagedStore } from "../managed-store";
import { refuseReadOnlySchemaManagement } from "../sqlite/local-options";
import { createDoltliteBackend } from "./index";
import { type DoltliteStoreOptions } from "./store";

export async function createDoltliteStoreImpl<G extends GraphDef>(
  graph: G,
  options: DoltliteStoreOptions,
) {
  const { store, schemaManagement, ...backendOptions } = options;
  if (options.openMode === "read-only")
    refuseReadOnlySchemaManagement(schemaManagement);
  const { backend } = await createDoltliteBackend({
    ...backendOptions,
    ...(store?.schema === undefined ?
      {}
    : { tables: createSqliteTables(store.schema.tables) }),
  });
  return openManagedStore(graph, backend, options);
}
