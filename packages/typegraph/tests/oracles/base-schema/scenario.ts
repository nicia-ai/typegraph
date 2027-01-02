/** Opens an existing database the way a zero-DDL worker does and uses every
 * kind of base-owned row: nodes, edges, unique claims, history and the clock.
 * The runtime is injected so the published release can run it in its own process.
 */
import { z } from "zod";

import type * as Core from "../../../src";
import type { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import type { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type { createVerifiedStore } from "../../../src/schema";

export type BaseSchemaRuntime = Readonly<{
  core: Pick<
    typeof Core,
    "createStoreWithSchema" | "defineEdge" | "defineGraph" | "defineNode"
  >;
  createVerifiedStore: typeof createVerifiedStore;
  sqlite: typeof createLocalSqliteBackend;
  pglite: typeof createLocalPgliteBackend;
}>;

/** A SQLite file or a PGlite data directory. */
export type DatabaseLocation = Readonly<{
  dialect: "pglite" | "sqlite";
  path: string;
}>;

export type WorkerOutcome =
  | Readonly<{ opened: true; people: readonly string[] }>
  | Readonly<{ opened: false; reason: unknown }>;

export type WorkerRequest = DatabaseLocation &
  Readonly<{ task: "provision" | "work"; writer: string }>;

function graphFor({
  defineEdge,
  defineGraph,
  defineNode,
}: BaseSchemaRuntime["core"]) {
  const Person = defineNode("Person", {
    schema: z.object({ email: z.string(), name: z.string() }),
  });
  const knows = defineEdge("knows", {
    schema: z.object({ since: z.string() }),
  });
  return defineGraph({
    id: "base_schema_compatibility",
    nodes: {
      Person: {
        type: Person,
        onDelete: "cascade",
        unique: [
          {
            name: "email",
            fields: ["email"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: { knows: { type: knows, from: [Person], to: [Person] } },
  });
}

/**
 * The managed factory. It runs the fresh-installation DDL before anything else,
 * so it also adds tables and indexes that an adoption step forgot.
 */
export async function openBackend(
  runtime: BaseSchemaRuntime,
  at: DatabaseLocation,
) {
  return at.dialect === "sqlite" ?
      runtime.sqlite({ path: at.path })
    : await runtime.pglite({ dataDir: at.path, vector: false });
}

/**
 * The privileged open: creates an empty database with this release's own DDL,
 * and migrates one an earlier release left behind.
 */
export async function migrate(
  runtime: BaseSchemaRuntime,
  backend: Core.GraphBackend,
) {
  const [store] = await runtime.core.createStoreWithSchema(
    graphFor(runtime.core),
    backend,
    { history: true },
  );
  return store;
}

/** Creates the database at `at` and puts one person in it. */
export async function provision(
  runtime: BaseSchemaRuntime,
  at: DatabaseLocation,
): Promise<void> {
  const { backend } = await openBackend(runtime, at);
  try {
    const store = await migrate(runtime, backend);
    await store.nodes.Person.create({ email: "first", name: "first" });
  } finally {
    await backend.close();
  }
}

/** The zero-DDL open of a worker. */
export async function openWorker(
  runtime: BaseSchemaRuntime,
  backend: Core.GraphBackend,
) {
  const [store] = await runtime.createVerifiedStore(
    graphFor(runtime.core),
    backend,
    { history: true },
  );
  return store;
}
type WorkerStore = Awaited<ReturnType<typeof openWorker>>;

/** Everyone in the graph, as `email=name`. */
export async function listPeople(
  store: WorkerStore,
): Promise<readonly string[]> {
  const people = await store.nodes.Person.find();
  return people.map((person) => `${person.email}=${person.name}`).toSorted();
}

/** Writes and reads as `writer`, and returns everyone in the graph. */
export async function useStore(
  store: WorkerStore,
  writer: string,
): Promise<readonly string[]> {
  const anchor = await store.recordedNow();
  if (anchor === undefined) throw new Error("The database has no history");

  const created = await store.nodes.Person.create({
    email: `${writer}-created`,
    name: "before",
  });
  await store.nodes.Person.update(created.id, { name: writer });
  const reread = await store.nodes.Person.getById(created.id);
  if (reread?.name !== writer) throw new Error(`Lost the update of ${writer}`);
  const batch = await store.nodes.Person.bulkCreate(
    ["kept", "deleted"].map((name) => ({
      props: { email: `${writer}-${name}`, name: writer },
    })),
  );
  await store.transaction(async (tx) => {
    for (const person of batch)
      await tx.edges.knows.create(created, person, { since: writer });
  });
  const deleted = batch[1];
  if (deleted === undefined) throw new Error("bulkCreate returned one row");
  await store.nodes.Person.delete(deleted.id);
  // The unique claim of a deleted person is free again.
  await store.nodes.Person.create({
    email: `${writer}-deleted`,
    name: "again",
  });

  const before = await store.asOfRecorded(anchor).nodes.Person.scan();
  const emails = before.data.map((person) => person.email);
  if (
    !emails.includes("first") ||
    emails.some((email) => email.startsWith(writer))
  )
    throw new Error(`Wrong history before ${writer}: ${emails.join(", ")}`);
  const edges = await store.edges.knows.find();
  if (edges.filter((edge) => edge.since === writer).length !== 1)
    throw new Error(`Expected one edge of ${writer}`);
  return listPeople(store);
}

/** Opens the database without DDL, then uses it as `writer`. */
export async function work(
  runtime: BaseSchemaRuntime,
  at: DatabaseLocation,
  writer: string,
): Promise<WorkerOutcome> {
  let backend: Core.GraphBackend | undefined;
  try {
    // The managed SQLite factory reads the marker itself and may refuse here.
    ({ backend } = await openBackend(runtime, at));
    const store = await openWorker(runtime, backend);
    return { opened: true, people: await useStore(store, writer) };
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "BaseSchemaMigrationError")
      throw error;
    return {
      opened: false,
      reason: (error as Error & { details?: { reason?: unknown } }).details
        ?.reason,
    };
  } finally {
    await backend?.close();
  }
}

/** The changes a minor version may make to each base table, and a new table. */
export function additions(tables: readonly string[]): readonly string[] {
  return [
    ...tables.map(
      (table) => `CREATE INDEX "${table}_added_idx" ON "${table}" ((1))`,
    ),
    'CREATE TABLE "typegraph_added" ("graph_id" TEXT PRIMARY KEY NOT NULL)',
  ];
}
