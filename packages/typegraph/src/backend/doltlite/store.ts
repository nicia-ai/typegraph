import { type GraphDef } from "../../core/define-graph";
import {
  type HistoryStore,
  type RecordedReadStore,
  type Store,
} from "../../store/store";
import {
  type HistoryStoreOptions,
  type RecordedReadStoreOptions,
  type StoreOptions,
  type UnboundLiveStoreOptions,
} from "../../store/types";
import {
  DOLTLITE_INSTALL_SPECIFIER,
  loadDrizzleBackedModule,
} from "../missing-peer-ledger";
import { type LocalSqliteStoreOptions } from "../sqlite/local-store";
import { type DoltliteConnectionOptions } from "./options";

export type { DoltliteConnectionOptions } from "./options";

export type DoltliteStoreOptions<T extends StoreOptions = StoreOptions> = Pick<
  LocalSqliteStoreOptions<T>,
  "store" | "schemaManagement" | "fulltext" | "capabilities"
> &
  DoltliteConnectionOptions;

export function createDoltliteStore<G extends GraphDef>(
  graph: G,
  options?: DoltliteStoreOptions<UnboundLiveStoreOptions>,
): Promise<Store<G>>;
export function createDoltliteStore<G extends GraphDef>(
  graph: G,
  options: DoltliteStoreOptions<HistoryStoreOptions> &
    Readonly<{ store: HistoryStoreOptions }>,
): Promise<HistoryStore<G>>;
export function createDoltliteStore<G extends GraphDef>(
  graph: G,
  options: DoltliteStoreOptions<RecordedReadStoreOptions> &
    Readonly<{ store: RecordedReadStoreOptions }>,
): Promise<RecordedReadStore<G>>;
export function createDoltliteStore<G extends GraphDef>(
  graph: G,
  options: DoltliteStoreOptions,
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>>;
export async function createDoltliteStore<G extends GraphDef>(
  graph: G,
  options: DoltliteStoreOptions = {},
): Promise<Store<G> | HistoryStore<G> | RecordedReadStore<G>> {
  const module = await loadDrizzleBackedModule(
    "./doltlite",
    () => import("./store-impl"),
    { "@dolthub/doltlite": DOLTLITE_INSTALL_SPECIFIER },
  );
  return module.createDoltliteStoreImpl(graph, options);
}
