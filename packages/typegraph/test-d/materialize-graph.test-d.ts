import { expectError, expectType } from "tsd";
import { z } from "zod";

import {
  defineEdge,
  defineGraph,
  defineNode,
  type EdgeInGraph,
  type MaterializedGraph,
  materializeGraph,
  type Node,
  type NodeId,
  type Store,
} from "..";

const Author = defineNode("Author", { schema: z.object({ name: z.string() }) });
const Article = defineNode("Article", {
  schema: z.object({ publishedAt: z.date() }),
});
const wrote = defineEdge("wrote", { schema: z.object({ rank: z.number() }) });

const graph = defineGraph({
  id: "materialize_graph_type_test",
  nodes: { Author: { type: Author }, Article: { type: Article } },
  edges: { wrote: { type: wrote, from: [Author], to: [Article] } },
});

declare const store: Store<typeof graph>;
const graphRows = await materializeGraph(store);

expectType<MaterializedGraph<typeof graph>>(graphRows);
expectType<readonly Node<typeof Author>[]>(graphRows.nodes.Author);
expectType<readonly Node<typeof Article>[]>(graphRows.nodes.Article);
expectType<Date | undefined>(graphRows.nodes.Article[0]?.publishedAt);
expectType<
  readonly EdgeInGraph<
    typeof graph,
    typeof wrote,
    typeof Author,
    typeof Article
  >[]
>(graphRows.edges.wrote);
expectType<NodeId<typeof Author> | undefined>(graphRows.edges.wrote[0]?.fromId);
expectType<NodeId<typeof Article> | undefined>(graphRows.edges.wrote[0]?.toId);
expectType<number | undefined>(graphRows.edges.wrote[0]?.rank);

const filtered = await materializeGraph(store, {
  nodeKinds: ["Article"],
  maxRecords: 10,
});
expectType<readonly Node<typeof Author>[]>(filtered.nodes.Author);
expectError(materializeGraph(store, { nodeKinds: ["Missing"] }));
expectError(materializeGraph(store, { edgeKinds: ["Article"] }));
expectError(filtered.nodes.Article.pop());
expectError(filtered.edges.wrote.push());
