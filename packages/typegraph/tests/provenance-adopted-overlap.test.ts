import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { generateSqliteDDL } from "../src/backend/drizzle/ddl";
import { createSqliteBackend } from "../src/backend/drizzle/sqlite";
import { tables } from "../src/backend/sqlite";
import { createRetractionCapability } from "../src/provenance";
import type { AdapterHistoryStore } from "../src/store/store";
import { recordTransactionCalls } from "./helpers/provenance-transaction-calls";

const Source = defineNode("Source", {
  schema: z.object({
    label: z.string(),
    retracted: z.boolean().default(false),
  }),
});
const Fact = defineNode("Fact", { schema: z.object({ label: z.string() }) });
const Justification = defineNode("Justification", {
  schema: z.object({ label: z.string() }),
});
const premiseOf = defineEdge("premiseOf");
const derives = defineEdge("derives");
const graph = defineGraph({
  id: "provenance_adopted_overlap",
  nodes: {
    Source: { type: Source },
    Fact: { type: Fact },
    Justification: { type: Justification },
  },
  edges: {
    premiseOf: { type: premiseOf, from: [Source], to: [Justification] },
    derives: { type: derives, from: [Justification], to: [Fact] },
  },
});
const config = {
  source: { kind: "Source" },
  justification: { kind: "Justification" },
  fact: { kinds: ["Fact"] },
  premiseOf: { kind: "premiseOf" },
  derives: { kind: "derives" },
} as const;

type OverlapStore = AdapterHistoryStore<typeof graph, never>;
type AdoptedTransaction = Parameters<
  Parameters<OverlapStore["withRecordedTransaction"]>[1]
>[0];

const closers: (() => void)[] = [];

afterEach(() => {
  for (const close of closers.splice(0)) close();
});

it.each(["same", "separate"] as const)(
  "refuses overlapping raw SQLite adoption on the %s Drizzle wrapper and admits the next transaction",
  async (wrapper) => {
    const connection = new Database(":memory:");
    closers.push(() => {
      connection.close();
    });
    for (const statement of generateSqliteDDL(tables))
      connection.exec(statement);
    const connectionDb = drizzle(connection);
    const backend = createSqliteBackend(connectionDb, {
      executionProfile: { isSync: true },
      tables,
    });
    const recorded = recordTransactionCalls(backend);
    const [created] = await createAdapterStoreWithSchema(
      graph,
      recorded.backend,
      {
        history: true,
      },
    );
    const store = created as unknown as OverlapStore;
    for (const id of ["a", "b"]) {
      await store.nodes.Source.create({ label: id, retracted: false }, { id });
      await store.nodes.Fact.create(
        { label: `${id}-only` },
        { id: `${id}-only` },
      );
    }
    await store.nodes.Fact.create({ label: "shared" }, { id: "shared" });
    for (const [justification, source, fact] of [
      ["a-only-j", "a", "a-only"],
      ["b-only-j", "b", "b-only"],
      ["shared-a-j", "a", "shared"],
      ["shared-b-j", "b", "shared"],
    ] as const) {
      await store.nodes.Justification.create(
        { label: justification },
        { id: justification },
      );
      await store.edges.premiseOf.create(
        { kind: "Source", id: source },
        { kind: "Justification", id: justification },
        {},
      );
      await store.edges.derives.create(
        { kind: "Justification", id: justification },
        { kind: "Fact", id: fact },
        {},
      );
    }
    const provenance = createRetractionCapability(store, config);

    const other = wrapper === "same" ? connectionDb : drizzle(connection);
    connection.exec("BEGIN");
    const parked = recorded.park("updateNode");
    const first = store.withRecordedTransaction(
      connectionDb as never,
      (tx: AdoptedTransaction) =>
        provenance.retract({ kind: "Source", id: "a" }, tx),
    );
    try {
      await Promise.race([
        parked.reached,
        first.then(() => {
          throw new Error("The first retraction settled before it parked");
        }),
      ]);
      const issuedBefore = recorded.calls.length;
      let entered = false;
      await expect(
        store.withRecordedTransaction(other as never, (tx) => {
          entered = true;
          return provenance.retract({ kind: "Source", id: "b" }, tx);
        }),
      ).rejects.toMatchObject({
        name: "TransactionCallRefusedError",
        code: "TRANSACTION_CALL_REFUSED",
        details: { reason: "recorded-capture-active" },
      });
      expect(entered).toBe(false);
      expect(recorded.calls.slice(issuedBefore)).toEqual([]);
    } finally {
      parked.release();
      await first;
    }
    connection.exec("COMMIT");
    const live = await store.nodes.Fact.find();
    expect(live.map((fact) => fact.id).toSorted()).toEqual([
      "b-only",
      "shared",
    ]);
    expect(await store.verifyConstraintFences()).toEqual([]);
    connection.exec("BEGIN");
    await store.withRecordedTransaction(
      other as never,
      (tx: AdoptedTransaction) =>
        provenance.retract({ kind: "Source", id: "b" }, tx),
    );
    connection.exec("COMMIT");
    expect(await store.nodes.Fact.find()).toEqual([]);
    expect(await provenance.holding()).toEqual([]);
    expect(await store.verifyConstraintFences()).toEqual([]);
  },
);
