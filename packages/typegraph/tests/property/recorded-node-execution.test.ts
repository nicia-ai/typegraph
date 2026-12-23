import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../src";
import { RECORDED_MAX_REVISION } from "../../src/core/temporal";
import * as writeTouch from "../../src/store/recorded-capture/write-touch";
import type {
  AdapterHistoryStore,
  MeasurableAdapterHistoryTransactionContext,
} from "../../src/store-entry";
import { propertyRuns } from "./run-budget";

const ids = vi.hoisted(() => ({ next: 0 }));
vi.mock("nanoid", () => ({
  nanoid: () => `oracle-${String(++ids.next).padStart(14, "0")}`,
}));

const Note = defineNode("Note", {
  schema: z.object({ body: z.string(), rank: z.number().int() }),
});
const graph = defineGraph({
  id: "recorded_node_execution",
  nodes: { Note: { type: Note } },
  edges: {},
});

type Native = Parameters<
  ReturnType<typeof createLocalSqliteBackend>["backend"]["adoptTransaction"]
>[0];
type Store = AdapterHistoryStore<typeof graph, Native>;
type Writer = Pick<Store, "nodes">;
type Scope = "root" | "owned" | "adopted";
type Mode = "bundled" | "portable" | "dropped-history";

const title = fc.constantFrom("", "two  spaces", "quoted '雪' ?");
const props = fc.record({ body: title, rank: fc.integer({ min: 0, max: 9 }) });
const operation = fc.record({
  kind: fc.constantFrom("create", "update"),
  id: fc.constantFrom("shared", "second", "missing"),
  props,
});
const inputs = fc.record({
  first: props,
  second: props,
  third: props,
  operations: fc.array(operation, { maxLength: 5 }),
});
type Inputs = Readonly<ReturnType<(typeof inputs)["generate"]>["value"]>;

const CLOCK_ORIGIN = Date.parse("2026-01-01T00:00:00.000Z");
const ROLLBACK = new Error("rollback marker");

/** Preserve result rows and the public classification of failures. */
async function settle<T>(run: () => Promise<T>) {
  try {
    return { result: await run() };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return {
      error: {
        name: error.name,
        code: "code" in error ? error.code : undefined,
        message: error.message,
      },
    };
  }
}

async function runScope(
  store: Store,
  native: Native,
  client: Database.Database,
  scope: Scope,
  values: Inputs,
  dispatchCount: () => number,
) {
  const sharedId = asNodeId<typeof Note>("shared");
  const outcomes: unknown[] = [];
  let retained: Writer | undefined;

  async function write(writer: Writer) {
    retained = writer;
    outcomes.push(
      await writer.nodes.Note.create(values.first, { id: sharedId }),
      await settle(() =>
        writer.nodes.Note.create(values.second, { id: sharedId }),
      ),
      await writer.nodes.Note.update(sharedId, values.second),
      await writer.nodes.Note.update(sharedId, values.third),
    );
    const generated = await writer.nodes.Note.create(values.third);
    outcomes.push(generated, await writer.nodes.Note.getById(generated.id));
    for (const { kind, id, props } of values.operations) {
      outcomes.push(
        await settle(() =>
          kind === "create" ?
            writer.nodes.Note.create(props, { id })
          : writer.nodes.Note.update(asNodeId<typeof Note>(id), props),
        ),
      );
    }
    return writer.nodes.Note.getById(sharedId);
  }

  async function writeInTransaction(
    writer: MeasurableAdapterHistoryTransactionContext<typeof graph, Native>,
  ) {
    const result = await write(writer);
    const receipts = await Promise.all([
      writer.measure((sibling) =>
        sibling.nodes.Note.create(values.first, { id: "sibling-create" }),
      ),
      writer.measure((sibling) =>
        sibling.nodes.Note.update(sharedId, values.second),
      ),
    ]);
    expect(receipts.map(({ receipt }) => receipt.writes.total)).toEqual([1, 1]);
    return { result, receipts };
  }

  async function refuseRetained() {
    if (retained === undefined) throw new Error("writer was never issued");
    const writer = retained;
    const pastDispatches = dispatchCount();
    const create = await settle(() =>
      writer.nodes.Note.create(values.first, { id: "late" }),
    );
    const update = await settle(() =>
      writer.nodes.Note.update(sharedId, values.first),
    );
    expect(create).toHaveProperty("error");
    expect(update).toHaveProperty("error");
    expect(dispatchCount()).toBe(pastDispatches);
    outcomes.push(create, update);
  }

  async function rollBack(writer: Writer): Promise<never> {
    outcomes.push(
      await writer.nodes.Note.create(values.second, { id: "rolled-back" }),
      await writer.nodes.Note.update(sharedId, values.first),
    );
    throw ROLLBACK;
  }

  switch (scope) {
    case "root": {
      outcomes.push(await write(store));
      break;
    }
    case "owned": {
      outcomes.push(await store.transactionWithReceipt(writeInTransaction));
      await refuseRetained();
      await expect(store.transaction(rollBack)).rejects.toBe(ROLLBACK);
      break;
    }
    case "adopted": {
      client.exec("BEGIN IMMEDIATE");
      outcomes.push(
        await store.withRecordedTransaction(native, writeInTransaction),
      );
      await refuseRetained();
      client.exec("COMMIT");
      client.exec("BEGIN IMMEDIATE");
      await expect(
        store.withRecordedTransaction(native, rollBack),
      ).rejects.toBe(ROLLBACK);
      client.exec("ROLLBACK");
      break;
    }
  }
  return outcomes;
}

const tables = [
  "typegraph_nodes",
  "typegraph_recorded_nodes",
  "typegraph_recorded_clock",
  "typegraph_recorded_anchors",
  "typegraph_revision_origins",
] as const;

type Statement = Readonly<{ sql: string; params: readonly unknown[] }>;

/** Observe cached native statements without replacing the connection's prepare. */
function recordStatements(database: Database.Database, sent: Statement[]) {
  const methods = ["run", "all", "get", "iterate"] as const;
  const prototype = Object.getPrototypeOf(
    database.prepare("select 1"),
  ) as Record<(typeof methods)[number], (...params: unknown[]) => unknown>;
  function append(sql: string, params: readonly unknown[]): void {
    sent.push({ sql: sql.replaceAll(/\s+/gu, " ").trim(), params });
  }
  const taps = methods.map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(function (
      this: Database.Statement<unknown[]>,
      ...params: unknown[]
    ) {
      if (this.database === database) append(this.source, params);
      return original.apply(this, params);
    });
  });
  const exec = database.exec.bind(database);
  const execTap = vi.spyOn(database, "exec").mockImplementation((sql) => {
    append(sql, []);
    return exec(sql);
  });
  return () => {
    for (const tap of taps) tap.mockRestore();
    execTap.mockRestore();
  };
}

async function observe(scope: Scope, values: Inputs, mode: Mode) {
  vi.setSystemTime(CLOCK_ORIGIN);
  ids.next = 0;
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  const sent: Statement[] = [];
  const stopRecording = recordStatements(client, sent);
  const overlay = vi.spyOn(writeTouch, "buildRecordedWriteMembers");
  // Exercise the ordinary fallback with the same bundled transaction and
  // leave its update and savepoint eligibility untouched.
  const resolveSurface = vi.spyOn(writeTouch, "resolveRecordedWriteSurface");
  if (mode === "portable") resolveSurface.mockReturnValue(undefined);
  try {
    const [store] = await createAdapterStoreWithSchema(graph, backend, {
      history: true,
    });
    if (mode === "dropped-history") {
      client.exec(`
        CREATE TRIGGER omit_history BEFORE INSERT ON typegraph_recorded_nodes
        WHEN NEW.id = 'shared' BEGIN SELECT RAISE(IGNORE); END;
      `);
    }

    sent.length = 0;
    overlay.mockClear();
    const outcomes = await runScope(
      store,
      db,
      client,
      scope,
      values,
      () => sent.length,
    );
    expect(client.inTransaction).toBe(false);
    expect(overlay.mock.calls.length > 0).toBe(mode === "portable");
    const statements = [...sent];
    const state = Object.fromEntries(
      tables.map((table) => [
        table,
        client
          .prepare(`SELECT * FROM ${table}`)
          .all()
          .map((row) => JSON.stringify(row))
          .toSorted(),
      ]),
    );
    expect(
      state["typegraph_nodes"]?.some((row) =>
        row.includes('"id":"rolled-back"'),
      ),
    ).toBe(false);
    // This workload has no successful deletes. The portable and bundled
    // paths share the touch decision, so compare open history directly to
    // live rows as well. Neither implementation gets to define completeness.
    const currentIds = client
      .prepare(
        "SELECT id FROM typegraph_recorded_nodes WHERE recorded_to = ? ORDER BY id",
      )
      .all(RECORDED_MAX_REVISION);
    const liveIds = client
      .prepare("SELECT id FROM typegraph_nodes ORDER BY id")
      .all();
    return { statements, outcomes, state, currentIds, liveIds };
  } finally {
    stopRecording();
    resolveSurface.mockRestore();
    overlay.mockRestore();
    if (client.inTransaction) client.exec("ROLLBACK");
    await backend.close();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

it.each(["root", "owned", "adopted"] as const)(
  "matches portable recorded node outcomes, SQL and state for %s writes",
  async (scope) => {
    await fc.assert(
      fc.asyncProperty(inputs, async (values) => {
        const portable = await observe(scope, values, "portable");
        const bundled = await observe(scope, values, "bundled");
        expect(bundled.currentIds).toEqual(bundled.liveIds);
        expect(bundled).toEqual(portable);
      }),
      { seed: 77, numRuns: propertyRuns({ ci: 30, local: 20 }) },
    );
  },
);

it("detects omitted history even when statements, results and live rows agree", async () => {
  const values = {
    first: { body: "", rank: 1 },
    second: { body: "two  spaces", rank: 2 },
    third: { body: "quoted '雪' ?", rank: 3 },
    operations: [],
  } satisfies Inputs;
  const portable = await observe("owned", values, "portable");
  const mutant = await observe("owned", values, "dropped-history");
  expect(portable.currentIds).toEqual(portable.liveIds);
  expect(mutant.currentIds).not.toEqual(mutant.liveIds);
  expect(mutant.statements).toEqual(portable.statements);
  expect(mutant.outcomes).toEqual(portable.outcomes);
  expect(mutant.state["typegraph_nodes"]).toEqual(
    portable.state["typegraph_nodes"],
  );
  expect(portable.state["typegraph_recorded_nodes"]).toHaveLength(3);
  expect(mutant.state["typegraph_recorded_nodes"]).toHaveLength(2);
});
