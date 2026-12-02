import { expectError, expectType } from "tsd";
import { z } from "zod";

import { defineGraph, defineNode, type Store } from "..";
import { openLocalSqliteStoreFromInterchange } from "../dist/backend/sqlite/local-store";

const Claim = defineNode("Claim", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "local_interchange_loader_types",
  nodes: { Claim: { type: Claim } },
  edges: {},
});
declare const decodedJson: unknown;

expectType<Promise<Store<typeof graph>>>(
  openLocalSqliteStoreFromInterchange(graph, decodedJson),
);
expectType<Promise<Store<typeof graph>>>(
  openLocalSqliteStoreFromInterchange(graph, decodedJson, {
    onUnknownProperty: "strip",
  }),
);
expectError(
  openLocalSqliteStoreFromInterchange(graph, decodedJson, {
    onConflict: "error",
    onStreamChunkError: "continue",
  }),
);
