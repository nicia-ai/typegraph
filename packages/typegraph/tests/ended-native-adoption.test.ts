import { PGlite } from "@electric-sql/pglite";
import { createClient } from "@libsql/client";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLibsqlBackend } from "../src/backend/sqlite/libsql";
import type { AdapterBackend } from "../src/backend/types";
import { TransactionClosedError } from "../src/errors";
import {
  recordLibsqlClient,
  recordPgliteDriver,
  type WriteShapeEvent,
} from "./helpers/write-shape-recorder";

const Item = defineNode("Item", { schema: z.object({ label: z.string() }) });
const graph = defineGraph({
  id: "ended_native_adoption",
  nodes: { Item: { type: Item } },
  edges: {},
});

type Lane = Readonly<{
  backend: AdapterBackend<unknown>;
  external: <T>(body: (native: unknown) => Promise<T>) => Promise<T>;
  events: WriteShapeEvent[];
  close: () => Promise<void>;
}>;

function noFault(): undefined {
  return;
}

async function openPGlite(): Promise<Lane> {
  const client = await PGlite.create();
  const events: WriteShapeEvent[] = [];
  recordPgliteDriver(client, (event) => events.push(event), noFault);
  const database = drizzlePglite(client);
  const backend = createPostgresBackend(database) as AdapterBackend<unknown>;
  await backend.bootstrapTables?.();
  return {
    backend,
    external: (body) => database.transaction(body),
    events,
    close: () => client.close(),
  };
}

async function openLibsql(): Promise<Lane> {
  const client = createClient({ url: "file::memory:" });
  const events: WriteShapeEvent[] = [];
  recordLibsqlClient(client, (event) => events.push(event), noFault);
  const { backend, db } = await createLibsqlBackend(client);
  return {
    backend: backend as AdapterBackend<unknown>,
    external: (body) => db.transaction(body),
    events,
    close: () => {
      client.close();
      return Promise.resolve();
    },
  };
}

describe.each([
  { driver: "libSQL", open: openLibsql, schemaWriteAdoption: false },
  { driver: "PGlite", open: openPGlite, schemaWriteAdoption: true },
])("ended native adoption on $driver", ({ open, schemaWriteAdoption }) => {
  it.each(["external", "owned"] as const)(
    "refuses a closed %s handle before SQL and adopts the next generation",
    async (origin) => {
      const { backend, external, events, close } = await open();
      try {
        const [store] = await createAdapterStoreWithSchema(graph, backend);
        const openTransaction =
          origin === "external" ? external : (
            <T>(body: (native: unknown) => Promise<T>) =>
              backend.transactionWithNative((_target, native) => body(native))
          );
        const ended = await openTransaction((native) =>
          Promise.resolve(native),
        );
        const adoptSchema = backend.adoptSchemaWriteTransaction;
        expect(adoptSchema !== undefined).toBe(schemaWriteAdoption);

        const start = events.length;
        const outcomes = await Promise.allSettled([
          Promise.resolve().then(() => backend.adoptTransaction(ended)),
          ...(adoptSchema === undefined ?
            []
          : [adoptSchema(ended, graph.id, { waitBudgetMs: 1000 })]),
        ]);
        expect(
          outcomes.map(
            (outcome) =>
              outcome.status === "rejected" &&
              outcome.reason instanceof TransactionClosedError,
          ),
        ).toEqual(schemaWriteAdoption ? [true, true] : [true]);
        expect(events.slice(start)).toEqual([]);

        await openTransaction(async (native) => {
          const liveSchema = await adoptSchema?.(native, graph.id, {
            waitBudgetMs: 1000,
          });
          const schemaVersion = liveSchema?.activeSchema?.version;
          expect(schemaVersion).toBe(schemaWriteAdoption ? 1 : undefined);
          const adopted = store.withTransaction(native);
          await adopted.nodes.Item.create({ label: "next generation" });
          expect(await adopted.nodes.Item.count()).toBe(1);
        });
        expect(await store.nodes.Item.count()).toBe(1);
      } finally {
        await close();
      }
    },
  );
});
