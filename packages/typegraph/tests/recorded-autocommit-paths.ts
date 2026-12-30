/**
 * The two paths of a history store's write over one PGlite database: the
 * statement that commits itself, and the transaction every custom backend's
 * write opens, which is its oracle. A decorated backend takes the second.
 */
import type { PGlite } from "@electric-sql/pglite";

import {
  createStoreWithSchema,
  type GraphDef,
  type Store,
  TypeGraphError,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphBackend } from "../src/backend/types";

const COMPARED_RELATIONS = [
  "edges",
  "node_fulltext",
  "node_uniques",
  "nodes",
  "recorded_edges",
  "recorded_nodes",
  "recorded_anchors",
  "recorded_clock",
  "revision_origins",
] as const;

const NO_EMBEDDINGS = { embeddings: false } as const;

export type RecordedPaths<
  Fused extends GraphDef,
  Portable extends GraphDef,
> = Readonly<{
  backend: GraphBackend;
  client: PGlite;
  fused: Store<Fused>;
  portable: Store<Portable>;
  /** Deletes every row the paths compare. */
  clear: () => Promise<void>;
  /** Changes what the client sends from now on. */
  rewriteWith: (rewrite: (text: string) => string) => void;
  /** What `run` sent outside and inside transactions, and how many it opened. */
  traffic: (run: () => Promise<unknown>) => Promise<
    Readonly<{
      statements: readonly string[];
      inTransactions: readonly string[];
      transactions: number;
    }>
  >;
}>;

export async function openRecordedPaths<
  Fused extends GraphDef,
  Portable extends GraphDef,
>(
  fusedGraph: Fused,
  portableGraph: Portable,
  { embeddings }: Readonly<{ embeddings: boolean }> = NO_EMBEDDINGS,
): Promise<RecordedPaths<Fused, Portable>> {
  const { backend, client } = await createLocalPgliteBackend(
    embeddings ? {} : { vector: false },
  );
  let statements: string[] = [];
  let inTransactions: string[] = [];
  let transactions = 0;
  let rewrite: ((text: string) => string) | undefined;
  const transaction = client.transaction.bind(client);
  client.transaction = (run) => {
    transactions += 1;
    return transaction((session) => {
      const send = session.query.bind(session);
      session.query = ((text: string, ...rest: readonly unknown[]) => {
        inTransactions.push(text);
        return Reflect.apply(send, session, [
          rewrite?.(text) ?? text,
          ...rest,
        ]) as unknown;
      }) as typeof session.query;
      return run(session);
    });
  };
  const query = client.query.bind(client);
  client.query = ((text: string, ...rest: readonly unknown[]) => {
    statements.push(text);
    return Reflect.apply(query, client, [
      rewrite?.(text) ?? text,
      ...rest,
    ]) as unknown;
  }) as typeof client.query;
  const history = { history: true } as const;
  const [fused] = await createStoreWithSchema(fusedGraph, backend, history);
  const [portable] = await createStoreWithSchema(
    portableGraph,
    deriveBackend(backend, {}),
    history,
  );
  return {
    backend,
    client,
    fused,
    portable,
    clear: async () => {
      await client.exec(
        COMPARED_RELATIONS.map((name) => `DELETE FROM typegraph_${name};`).join(
          "\n",
        ),
      );
    },
    rewriteWith: (next) => {
      rewrite = next;
    },
    traffic: async (run) => {
      statements = [];
      inTransactions = [];
      transactions = 0;
      await Promise.allSettled([run()]);
      return { statements, inTransactions, transactions };
    },
  };
}

/** What `run` returned, or the public error it was refused with. */
export async function settledOutcome(
  run: () => Promise<unknown>,
): Promise<unknown> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof TypeGraphError)) throw error;
    const { name, code, message, details } = error;
    return { name, code, message, details };
  }
}

/**
 * An update that opens the next interval without closing the last one. It has to
 * open it regardless, since the statement otherwise notices.
 */
export function withoutClosing(text: string): string {
  return text
    .replace("WHERE stored.", "WHERE FALSE AND stored.")
    .replace(/ON EXISTS \(\s*SELECT 1 FROM \S+\)/, "ON TRUE");
}

/** `value` with a name in place of the graph's id and each generated one. */
export function withoutGeneratedValues(
  value: unknown,
  graphId: string,
  generated: readonly string[],
): unknown {
  let text = JSON.stringify(value).replaceAll(graphId, "graph");
  for (const [index, id] of generated.entries())
    text = text.replaceAll(id, `generated ${index}`);
  return JSON.parse(text);
}
