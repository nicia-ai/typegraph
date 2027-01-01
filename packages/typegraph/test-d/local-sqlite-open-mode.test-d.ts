import { expectError, expectType } from "tsd";
import { z } from "zod";

import { defineGraph, defineNode, type Store } from "..";
import {
  createLocalSqliteBackend,
  type LocalSqliteOpenMode as BackendOpenMode,
} from "../dist/backend/sqlite/local";
import {
  createLocalSqliteStore,
  type LocalSqliteOpenMode,
} from "../dist/backend/sqlite/local-store";
import {
  type HistoryStore,
  type RecordedReadStore,
  type RecordedReadStoreOptions,
} from "../dist/store-entry";

const Claim = defineNode("Claim", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "local_open_mode_types",
  nodes: { Claim: { type: Claim } },
  edges: {},
});

declare const openMode: LocalSqliteOpenMode;
declare const recordedRead: RecordedReadStoreOptions["recordedRead"];
expectType<BackendOpenMode>(openMode);
expectType<"create" | "existing" | "read-only">(openMode);

const options = { path: "./graph.db", openMode };
expectType<Promise<Store<typeof graph>>>(
  createLocalSqliteStore(graph, options),
);
expectType<Promise<HistoryStore<typeof graph>>>(
  createLocalSqliteStore(graph, { ...options, store: { history: true } }),
);
expectType<Promise<RecordedReadStore<typeof graph>>>(
  createLocalSqliteStore(graph, { ...options, store: { recordedRead } }),
);

expectType<Promise<Store<typeof graph>>>(
  createLocalSqliteStore(graph, { path: "./graph.db", openMode: "read-only" }),
);
expectError(createLocalSqliteBackend({ openMode: "readonly" }));
expectError(createLocalSqliteStore(graph, { openMode: "readonly" }));
