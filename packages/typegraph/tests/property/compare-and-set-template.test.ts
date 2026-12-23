import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStore,
  defineGraph,
  defineNode,
} from "../../src";
import { decorateBackend } from "../../src/backend/derive-backend";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import * as compiler from "../../src/query/compiler";
import { createSqlSchema } from "../../src/query-entry";
import { propertyRuns } from "./run-budget";

const schema = z.object({ value: z.number().int() });
const Item = defineNode("Item", { schema });
const Note = defineNode("Note", { schema });
const graph = defineGraph({
  id: "compare_and_set_template",
  nodes: { Item: { type: Item }, Note: { type: Note } },
  edges: {},
});

const CLOCK_ORIGIN = Date.parse("2026-01-01T00:00:00.000Z");
const WINDOW_START = 100;
const WINDOW_END = 200;
const MISSING_ID = "missing?$1雪";
const step = fc.record({
  kind: fc.constantFrom("Item", "Note"),
  id: fc.constantFrom("window", "live", "note", "deleted", MISSING_ID),
  offset: fc.integer({ min: 1, max: 300 }),
  expected: fc.integer({ min: 0, max: 2 }),
  patch: fc.integer({ min: 0, max: 2 }),
  scope: fc.constantFrom("root", "owned", "adopted"),
});
type Step = Readonly<ReturnType<(typeof step)["generate"]>["value"]>;

function boundary(
  id: Step["id"],
  offset: number,
  expected: number,
  patch: number,
  kind: Step["kind"] = "Item",
  scope: Step["scope"] = "root",
): Step {
  return { id, offset, expected, patch, kind, scope };
}

const boundaries: readonly Step[] = [
  boundary("window", WINDOW_START - 1, 0, 1),
  boundary("window", WINDOW_START, 0, 1),
  boundary("live", WINDOW_START + 1, 0, 1),
  boundary("note", WINDOW_START + 2, 0, 1, "Note"),
  boundary("window", WINDOW_END - 1, 1, 2),
  boundary("window", WINDOW_END, 2, 0),
  boundary("deleted", WINDOW_END + 1, 0, 1, "Item", "owned"),
  boundary(MISSING_ID, WINDOW_END + 2, 0, 1),
  boundary("note", WINDOW_END + 3, 1, 2, "Note", "adopted"),
];

type Statement = Readonly<{ sql: string; params: readonly unknown[] }>;

/** Observe execution even when the native prepared statement is reused. */
function recordStatements(
  database: Database.Database,
  statements: Statement[],
  wrongId: boolean,
) {
  const methods = ["run", "all", "get", "iterate"] as const;
  const prototype = Object.getPrototypeOf(
    database.prepare("select 1"),
  ) as Record<(typeof methods)[number], (...params: unknown[]) => unknown>;
  function record(sql: string, params: readonly unknown[]): void {
    statements.push({ sql: sql.replaceAll(/\s+/gu, " ").trim(), params });
  }
  const taps = methods.map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(function (
      this: Database.Statement<unknown[]>,
      ...params: unknown[]
    ) {
      if (this.database === database) {
        if (wrongId && this.source.includes("compare_and_set_candidate")) {
          const index = params.indexOf(MISSING_ID);
          if (index !== -1) params[index] = "different-missing-id";
        }
        record(this.source, params);
      }
      return original.apply(this, params);
    });
  });
  const exec = database.exec.bind(database);
  const execTap = vi.spyOn(database, "exec").mockImplementation((sql) => {
    record(sql, []);
    return exec(sql);
  });
  return () => {
    for (const tap of taps) tap.mockRestore();
    execTap.mockRestore();
  };
}

async function observe(
  mode: "reuse" | "fresh" | "wrong-id",
  nodeTable: string,
  steps: readonly Step[],
  history = false,
) {
  vi.setSystemTime(CLOCK_ORIGIN);
  const { backend, db } = createLocalSqliteBackend({
    tables: createSqliteTables({ nodes: nodeTable }),
  });
  const database = Reflect.get(db, "$client") as unknown;
  try {
    if (!(database instanceof Database))
      throw new Error("Expected better-sqlite3");
    const options =
      mode === "fresh" ? { schema: createSqlSchema(backend.tableNames) } : {};
    const fixture =
      history ?
        ({
          history: true,
          store: createAdapterStore(graph, backend, {
            ...options,
            history: true,
          }),
        } as const)
      : ({
          history: false,
          store: createAdapterStore(graph, backend, options),
        } as const);
    const { store } = fixture;
    await store.nodes.Item.create(
      { value: 0 },
      {
        id: "window",
        validFrom: new Date(CLOCK_ORIGIN + WINDOW_START).toISOString(),
        validTo: new Date(CLOCK_ORIGIN + WINDOW_END).toISOString(),
      },
    );
    await store.nodes.Item.create({ value: 0 }, { id: "live" });
    await store.nodes.Note.create({ value: 0 }, { id: "note" });
    const deleted = await store.nodes.Item.create(
      { value: 0 },
      { id: "deleted" },
    );
    await store.nodes.Item.delete(deleted.id);

    type Writer = Pick<typeof store, "nodes">;
    const statements: Statement[] = [];
    const outcomes: boolean[] = [];
    const stop = recordStatements(database, statements, mode === "wrong-id");
    try {
      for (const { kind, id, offset, expected, patch, scope } of steps) {
        vi.setSystemTime(CLOCK_ORIGIN + offset);
        function compare(writer: Writer): Promise<boolean> {
          const params = {
            expected: { value: expected },
            patch: { value: patch },
          };
          return kind === "Item" ?
              writer.nodes.Item.compareAndSet(asNodeId<typeof Item>(id), params)
            : writer.nodes.Note.compareAndSet(
                asNodeId<typeof Note>(id),
                params,
              );
        }
        if (scope === "root") {
          outcomes.push(await compare(store));
        } else if (scope === "owned") {
          outcomes.push(await store.transaction(compare));
        } else {
          database.exec("BEGIN");
          try {
            if (fixture.history) {
              const recorded = await fixture.store.withRecordedTransaction(
                db,
                compare,
              );
              outcomes.push(recorded.result);
            } else {
              outcomes.push(await compare(fixture.store.withTransaction(db)));
            }
            database.exec(
              history && offset === WINDOW_END - 1 ? "ROLLBACK" : "COMMIT",
            );
          } catch (error) {
            if (database.inTransaction) database.exec("ROLLBACK");
            throw error;
          }
        }
      }
    } finally {
      stop();
    }
    const state = database
      .prepare(`SELECT * FROM "${nodeTable}" ORDER BY graph_id, id`)
      .all();
    return {
      outcomes,
      statements:
        history ?
          statements.filter(({ sql }) =>
            sql.includes("compare_and_set_candidate"),
          )
        : statements,
      state,
    };
  } finally {
    await backend.close();
  }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});

it.each(["typegraph_nodes", "cas_template_nodes"])(
  "matches fresh compare-and-set SQL, bindings, outcomes, and rows in %s",
  async (nodeTable) => {
    const generatedSteps = fc.array(step, { minLength: 4, maxLength: 12 });
    await fc.assert(
      fc.asyncProperty(generatedSteps, async (generated) => {
        const steps = [...boundaries, ...generated];
        const fresh = await observe("fresh", nodeTable, steps);
        const reused = await observe("reuse", nodeTable, steps);
        expect(reused).toEqual(fresh);
        expect(reused.outcomes.slice(0, boundaries.length).join(",")).toBe(
          "false,true,true,true,true,false,false,false,true",
        );
        expect(
          reused.statements.filter(({ sql }) =>
            sql.includes("compare_and_set_candidate"),
          ),
        ).toHaveLength(steps.length);
      }),
      { numRuns: propertyRuns({ ci: 24, local: 12 }) },
    );
  },
);

it("detects a wrong native candidate bind even when both writes miss", async () => {
  const fresh = await observe("fresh", "typegraph_nodes", boundaries);
  const broken = await observe("wrong-id", "typegraph_nodes", boundaries);
  expect(broken.outcomes).toEqual(fresh.outcomes);
  expect(broken.state).toEqual(fresh.state);
  expect(broken.statements).not.toEqual(fresh.statements);
});

it("compiles one reusable SELECT per kind for root and transaction callers", async () => {
  const compile = vi.spyOn(compiler, "compileNameCheckedQuery");
  try {
    await observe("reuse", "typegraph_nodes", boundaries);
    expect(compile.mock.calls.map(([ast]) => ast.start.alias)).toEqual([
      "compare_and_set_candidate",
      "compare_and_set_candidate",
    ]);
    compile.mockClear();
    await observe("fresh", "typegraph_nodes", boundaries);
    expect(compile).toHaveBeenCalledTimes(boundaries.length);
  } finally {
    compile.mockRestore();
  }
});

it("resolves the current clock inside the enclosing batch even after warmup", async () => {
  vi.setSystemTime(CLOCK_ORIGIN);
  const { backend } = createLocalSqliteBackend();
  try {
    const store = createAdapterStore(graph, backend);
    const validFrom = new Date(CLOCK_ORIGIN + WINDOW_START);
    const item = await store.nodes.Item.create(
      { value: 0 },
      { id: "Item", validFrom: validFrom.toISOString() },
    );
    function compare() {
      return store.nodes.Item.compareAndSet(item.id, {
        expected: { value: 0 },
        patch: { value: 1 },
      });
    }
    expect(await compare()).toBe(false);
    let pinned: Promise<boolean> | undefined;
    await expect(
      store.batchOnce(() => {
        vi.setSystemTime(validFrom);
        pinned = compare();
        throw new Error("end the batch before dispatch");
      }),
    ).rejects.toThrow("end the batch");
    expect(await pinned).toBe(false);
    expect(await compare()).toBe(true);
  } finally {
    await backend.close();
  }
});

it("preserves compiler option refusals on a decorated backend", async () => {
  const { backend } = createLocalSqliteBackend();
  try {
    let refuse = false;
    const decorated = decorateBackend(backend, {
      get vectorStrategy() {
        if (refuse) throw new Error("compiler configuration changed");
        return backend.vectorStrategy;
      },
    });
    const store = createAdapterStore(graph, decorated);
    const item = await store.nodes.Item.create({ value: 0 });
    const compare = () =>
      store.nodes.Item.compareAndSet(item.id, {
        expected: { value: 0 },
        patch: { value: 1 },
      });
    expect(await compare()).toBe(true);
    refuse = true;
    await expect(compare()).rejects.toThrow("compiler configuration changed");
  } finally {
    await backend.close();
  }
});

it.each([true, false])(
  "keeps a transformed candidate separate from a normal query (limited first = %s)",
  async (limitedFirst) => {
    const { backend } = createLocalSqliteBackend();
    try {
      const store = createAdapterStore(graph, backend);
      const item = await store.nodes.Item.create({ value: 0 });
      const original = store.query.bind(store);
      const override = vi.spyOn(store, "query");
      let next = 0;
      async function compare(limited: boolean) {
        override.mockImplementation(() =>
          limited ? original().limit(0) : original(),
        );
        const applied = await store.nodes.Item.compareAndSet(item.id, {
          expected: { value: next },
          patch: { value: next + 1 },
        });
        expect(applied).toBe(!limited);
        if (applied) next += 1;
      }
      await compare(limitedFirst);
      await compare(!limitedFirst);
      override.mockRestore();
      const stored = await store.nodes.Item.getById(item.id);
      expect(stored?.value).toBe(1);
    } finally {
      await backend.close();
    }
  },
);

it("honors inherited candidate restrictions after a normal lookup", async () => {
  const { backend } = createLocalSqliteBackend();
  try {
    const store = createAdapterStore(graph, backend);
    const item = await store.nodes.Item.create({ value: 0 });
    const compare = (value: number) =>
      store.nodes.Item.compareAndSet(item.id, {
        expected: { value },
        patch: { value: value + 1 },
      });
    expect(await compare(0)).toBe(true);
    const query = store.query();
    const fromDynamic = query.fromDynamic.bind(query);
    const inherited = {
      fromDynamic: () =>
        fromDynamic("Item", "compare_and_set_candidate", {
          expansion: "exact",
        }).limit(0),
    };
    Reflect.setPrototypeOf(inherited, Reflect.getPrototypeOf(query));
    Reflect.setPrototypeOf(query, inherited);
    vi.spyOn(store, "query").mockReturnValue(query);
    expect(await compare(1)).toBe(false);
    const stored = await store.nodes.Item.getById(item.id);
    expect(stored?.value).toBe(1);
  } finally {
    await backend.close();
  }
});

it("revalidates an explicit schema on every candidate lookup", async () => {
  const { backend } = createLocalSqliteBackend();
  try {
    let refuse = false;
    const explicit = new Proxy(createSqlSchema(backend.tableNames), {
      get(target, property, receiver): unknown {
        if (refuse && property === "edgesTable")
          throw new Error("schema refused");
        return Reflect.get(target, property, receiver);
      },
    });
    const store = createAdapterStore(graph, backend, { schema: explicit });
    const item = await store.nodes.Item.create({ value: 0 });
    const compare = (value: number) =>
      store.nodes.Item.compareAndSet(item.id, {
        expected: { value },
        patch: { value: value + 1 },
      });
    expect(await compare(0)).toBe(true);
    refuse = true;
    await expect(compare(1)).rejects.toThrow("schema refused");
    refuse = false;
    const stored = await store.nodes.Item.getById(item.id);
    expect(stored?.value).toBe(1);
  } finally {
    await backend.close();
  }
});

it("uses the same selector across recorded adoptions, including a rolled back write", async () => {
  const compile = vi.spyOn(compiler, "compileNameCheckedQuery");
  const count = () =>
    compile.mock.calls.filter(
      ([ast]) => ast.start.alias === "compare_and_set_candidate",
    ).length;
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.array(step, { minLength: 2, maxLength: 6 }),
        async (generated) => {
          const steps = [
            ...boundaries,
            boundary("window", WINDOW_END - 1, 1, 2),
            ...generated,
          ].map((entry) => ({
            ...entry,
            scope: "adopted" as const,
          }));
          compile.mockClear();
          const fresh = await observe("fresh", "typegraph_nodes", steps, true);
          expect(count()).toBe(steps.length);
          compile.mockClear();
          const reused = await observe("reuse", "typegraph_nodes", steps, true);
          expect(reused).toEqual(fresh);
          expect(reused.statements).toHaveLength(steps.length);
          expect(reused.outcomes[4]).toBe(true);
          expect(reused.outcomes[boundaries.length]).toBe(true);
          expect(count()).toBe(2);
        },
      ),
      { numRuns: propertyRuns({ ci: 8, local: 4 }) },
    );
  } finally {
    compile.mockRestore();
  }
});
