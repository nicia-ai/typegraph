/**
 * The last step of every batteries-included Store factory, which has just
 * built the backend it owns: create the Store over it, or close it on failure.
 */
import { type GraphDef } from "../core/define-graph";
import { type SchemaManagerOptions } from "../schema/manager";
import {
  createStoreWithSchema,
  createVerifiedStore,
  type HistoryStore,
  type RecordedReadStore,
  type Store,
} from "../store/store";
import { type StoreOptions } from "../store/types";
import { isReadOnlyBackend } from "./read-only-backend";
import { closeAfterFailure, type GraphBackend } from "./types";

/**
 * Drops a smuggled `schema` from the nested schema-management options: the
 * effective `SqlSchema` has exactly one source (`store.schema`), which also
 * drives physical table provisioning in the factory. The option type already
 * excludes `schema`; the runtime strip guards untyped callers.
 */
function withoutSchemaOverride(
  schemaManagement: Omit<SchemaManagerOptions, "schema"> | undefined,
): Omit<SchemaManagerOptions, "schema"> {
  if (schemaManagement === undefined) return {};
  const { schema: smuggled, ...rest } =
    schemaManagement as SchemaManagerOptions;
  void smuggled;
  return rest;
}

/** Creates the Store over an owned backend: verified, not migrated, when it is read-only. */
export async function openManagedStore<G extends GraphDef>(
  graph: G,
  backend: GraphBackend,
  options: Readonly<{
    store?: StoreOptions;
    schemaManagement?: Omit<SchemaManagerOptions, "schema">;
  }>,
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>> {
  try {
    if (isReadOnlyBackend(backend)) {
      const [store] = await createVerifiedStore(graph, backend, options.store);
      return store;
    }
    const [store] = await createStoreWithSchema(graph, backend, {
      ...options.store,
      ...withoutSchemaOverride(options.schemaManagement),
    });
    return store;
  } catch (error) {
    return closeAfterFailure(backend, error);
  }
}
