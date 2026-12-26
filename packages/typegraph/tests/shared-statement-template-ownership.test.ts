/**
 * What owns a shared statement template, and which queries may have one
 * (`src/query/builder/statement-template.ts`). That a shared template is the
 * statement the portable path compiles is the oracle's subject
 * (`property/shared-statement-template.test.ts`); these tests hold the cache
 * to its owner and count the compiles it saves.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { sql as drizzleSql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStore,
  defineGraph,
  defineNode,
  param as parameter,
  subClassOf,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { type GraphBackend } from "../src/backend/types";
import { type QueryAst } from "../src/query/ast";
import { type CandidateQueryInputs } from "../src/query/builder";
import { createInternalQueryBuilder } from "../src/query/builder";
import {
  resolveSharedTemplate,
  rowsStatement,
} from "../src/query/builder/statement-template";
import { type QueryBuilderConfig } from "../src/query/builder/types";
import type * as compiler from "../src/query/compiler/index";
import { createSqlSchema } from "../src/query-entry";
import { buildKindRegistry } from "../src/registry";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const compiles = vi.hoisted(() => ({ count: 0 }));

vi.mock("../src/query/compiler/index", async (importOriginal) => {
  const actual = await importOriginal<typeof compiler>();
  return {
    ...actual,
    compileNameCheckedQuery(
      ...args: Parameters<typeof actual.compileNameCheckedQuery>
    ) {
      compiles.count += 1;
      return actual.compileNameCheckedQuery(...args);
    },
  };
});

const Person = defineNode("Person", {
  schema: z.object({ name: z.string(), age: z.number() }),
});
const graph = defineGraph({
  id: "template_ownership",
  nodes: { Person: { type: Person } },
  edges: {},
});

type Overrides = Partial<
  Pick<QueryBuilderConfig, "backend" | "graphId" | "registry" | "schema">
>;

describe("shared statement template ownership", () => {
  let backend: GraphBackend;
  const registry = buildKindRegistry(graph);

  beforeEach(() => {
    backend = createTestBackend();
    compiles.count = 0;
  });

  /** The template a name lookup resolves to under `overrides`. */
  function templateFor(name: string, overrides: Overrides = {}) {
    const inputs: CandidateQueryInputs = {};
    const query = createInternalQueryBuilder<typeof graph>(
      overrides.graphId ?? graph.id,
      overrides.registry ?? registry,
      {
        backend: overrides.backend ?? backend,
        dialect: "sqlite",
        ...(overrides.schema === undefined ? {} : { schema: overrides.schema }),
      },
      inputs,
    )
      .from("Person", "p")
      .whereNode("p", (person) => person.name.eq(name))
      .select((ctx) => ctx.p.name);
    return requireDefined(
      resolveSharedTemplate(
        rowsStatement(requireDefined(inputs.config), query.toAst()),
      ),
    );
  }

  it("compiles one statement for two queries that differ in a value", () => {
    const first = templateFor("Alice");
    const second = templateFor("Bob");
    expect(second.params).toBe(first.params);
    expect(Object.values(first.bindings)).toEqual(["Alice"]);
    expect(Object.values(second.bindings)).toEqual(["Bob"]);
    expect(compiles.count).toBe(1);
  });

  it("reads the registered kinds once, not once per query", () => {
    const counted = buildKindRegistry(graph);
    let walks = 0;
    const count =
      <Arguments extends readonly unknown[], Result>(
        walk: (...args: Arguments) => Result,
      ) =>
      (...args: Arguments) => {
        walks += 1;
        return walk(...args);
      };
    const { nodeKinds } = counted;
    Object.assign(nodeKinds, {
      keys: count(() => Map.prototype.keys.call(nodeKinds)),
      values: count(() => Map.prototype.values.call(nodeKinds)),
      entries: count(() => Map.prototype.entries.call(nodeKinds)),
      [Symbol.iterator]: count(() => Map.prototype.entries.call(nodeKinds)),
    });
    const first = templateFor("Alice", { registry: counted });
    expect(walks).toBeGreaterThan(0);
    walks = 0;
    expect(templateFor("Bob", { registry: counted }).params).toBe(first.params);
    expect(walks).toBe(0);
  });

  it("never crosses registries, schemas, graphs, renderers or capabilities", () => {
    const base = templateFor("Alice");
    const others = [
      { registry: buildKindRegistry(graph) },
      { schema: createSqlSchema({ nodes: "other_nodes" }) },
      { graphId: "other_graph" },
      {
        backend: deriveBackend(backend, {
          compileSql: (query) => ({
            ...requireDefined(backend.compileSql)(query),
          }),
        }),
      },
      {
        backend: deriveBackend(backend, {
          capabilities: { ...backend.capabilities, windowFunctions: false },
        }),
      },
    ].map((overrides) => templateFor("Alice", overrides));

    const distinct = new Set([base, ...others].map(({ params }) => params));
    expect(distinct.size).toBe(others.length + 1);
    expect(requireDefined(others[1]).sql).toContain("other_nodes");
    expect(requireDefined(others[2]).params).toContain("other_graph");
    // Returning to the first environment finds its template still there.
    expect(templateFor("Bob").params).toBe(base.params);
  });

  it("bounds the environments a registry retains", () => {
    const base = templateFor("Alice");
    for (let index = 0; index < 8; index += 1)
      templateFor("Alice", {
        schema: createSqlSchema({ nodes: `nodes_${index}` }),
      });
    expect(templateFor("Alice").params).not.toBe(base.params);
  });

  it("keeps the environment in use while others are minted", () => {
    const base = templateFor("Alice");
    for (let index = 0; index < 20; index += 1) {
      templateFor("Alice", {
        backend: deriveBackend(backend, {
          compileSql: (query) => requireDefined(backend.compileSql)(query),
        }),
      });
      expect(templateFor("Alice").params).toBe(base.params);
    }
  });

  it("bounds the templates an environment retains", () => {
    const options = { registry: buildKindRegistry(graph) };
    const base = templateFor("Alice", options);
    const inputs: CandidateQueryInputs = {};
    const source = createInternalQueryBuilder<typeof graph>(
      graph.id,
      options.registry,
      { backend, dialect: "sqlite" },
      inputs,
    ).from("Person", "p");
    for (let limit = 1; limit <= 256; limit += 1)
      resolveSharedTemplate(
        rowsStatement(
          requireDefined(inputs.config),
          source
            .select((ctx) => ctx.p.name)
            .limit(limit)
            .toAst(),
        ),
      );
    expect(templateFor("Alice", options).params).not.toBe(base.params);
  });

  it("refuses queries whose statement a value may shape", () => {
    const inputs: CandidateQueryInputs = {};
    const source = createInternalQueryBuilder<typeof graph>(
      graph.id,
      registry,
      { backend, dialect: "sqlite" },
      inputs,
    ).from("Person", "p");
    const ast = source.select((ctx) => ctx.p.name).toAst();
    function resolve(query: QueryAst) {
      return resolveSharedTemplate(
        rowsStatement(requireDefined(inputs.config), query),
      );
    }
    expect(resolve(ast)).toBeDefined();
    expect(
      resolve(
        source
          .whereNode("p", (person) => person.name.eq(parameter("name")))
          .select((ctx) => ctx.p.name)
          .toAst(),
      ),
    ).toBeUndefined();
    expect(resolve({ ...ast, recordedAsOf: "2026" })).toBeUndefined();
    // An `IN` list is one bound value here, so only its size is unbounded.
    expect(
      resolve(
        source
          .whereNode("p", (person) =>
            person.name.in(
              Array.from({ length: 1000 }, (_, index) => `${index}`),
            ),
          )
          .select((ctx) => ctx.p.name)
          .toAst(),
      ),
    ).toBeDefined();
  });
});

describe("shared statement template keys", () => {
  it("tells one long kind name from a list of short ones", async () => {
    // `[19` + `3:Far…` and `[1` + `93:…` are the same text unless the list's
    // count is terminated: the odd kind's name spells out the other list.
    const schema = z.object({ name: z.string() });
    const define = (name: string) => defineNode(name, { schema });
    const parts = Array.from(
      { length: 18 },
      (_, index) => `K${String.fromCodePoint(97 + index)}z`,
    );
    const oddName = `Far${parts.map((part) => `3:${part}`).join("")}`;
    expect(oddName).toHaveLength(93);
    const Far = define("Far");
    const children = parts.map((part) => define(part));
    const kinds = [Far, ...children, define(oddName)];
    const wide = defineGraph({
      id: "template_keys",
      nodes: Object.fromEntries(kinds.map((type) => [type.kind, { type }])),
      edges: {},
      ontology: children.map((child) => subClassOf(child, Far)),
    });
    const store = createAdapterStore(wide, createTestBackend());
    await requireDefined(store.nodes["Far"]).create({ name: "far" });
    await requireDefined(store.nodes[oddName]).create({ name: "odd" });
    const namesOf = (kind: string) =>
      store
        .query()
        .from(kind, "p", { expansion: "subclasses" })
        .select((ctx) => (ctx.p as unknown as { name: string }).name)
        .execute();
    expect(await namesOf("Far")).toEqual(["far"]);
    expect(await namesOf(oddName)).toEqual(["odd"]);
  });
});

describe("shared statement templates across execution scopes", () => {
  it.each([{ history: false }, { history: true }])(
    "compiles once at the root and once for every transaction (history: $history)",
    async ({ history }) => {
      const { backend, db } = createLocalSqliteBackend();
      const store =
        history ?
          createAdapterStore(graph, backend, { history: true })
        : createAdapterStore(graph, backend);
      await store.nodes.Person.create({ name: "Alice", age: 1 });
      await store.nodes.Person.create({ name: "Bob", age: 2 });
      function names(reader: Pick<typeof store, "query">, name: string) {
        return reader
          .query()
          .from("Person", "p")
          .whereNode("p", (person) => person.name.eq(name))
          .select((ctx) => ctx.p.name)
          .execute();
      }
      expect(await names(store, "Alice")).toEqual(["Alice"]);
      compiles.count = 0;

      expect(await names(store, "Bob")).toEqual(["Bob"]);
      for (const name of ["Alice", "Bob"])
        expect(
          await store.transaction((tx) => names(tx as never, name)),
        ).toEqual([name]);
      db.run(drizzleSql`BEGIN`);
      const adopted =
        "withTransaction" in store && !history ?
          await names(store.withTransaction(db), "Alice")
        : await store.withRecordedTransaction(db, (tx) =>
            names(tx as never, "Alice"),
          );
      expect(adopted).toMatchObject(
        history ? { result: ["Alice"] } : ["Alice"],
      );
      db.run(drizzleSql`COMMIT`);
      // The root backend renders through its own function and every bundled
      // transaction binding through one: two identities, however many
      // transactions run.
      expect(compiles.count).toBe(1);
      await backend.close();
    },
  );
});
