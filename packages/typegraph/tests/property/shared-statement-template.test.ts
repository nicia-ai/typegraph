/**
 * Slow-path oracle for the shared statement templates
 * (`src/query/builder/statement-template.ts`).
 *
 * One Store runs every generated query through the templates queries of a
 * shape share. A second Store over the same database has no `executeRaw`, so
 * it has no template path at all: each query compiles from its own values, the
 * path a custom backend takes. Under a fixed clock both must send the same SQL
 * text with the same parameters and return the same result.
 *
 * Collisions are sought, not hoped for. Values come from pools chosen to be
 * confusable (LIKE metacharacters, numeric strings, `-0`, lists that differ
 * only in arity), structure from pools of near-identical neighbours, and one
 * Store serves a whole run, so each query meets the templates of all its
 * predecessors. The mutants at the end plant the defects a wrong key would
 * have and must be reported by the same comparison.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import fc from "fast-check";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";

import {
  count,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  expr,
  field,
  type GraphBackend,
  sum,
} from "../../src";
import {
  deriveBackend,
  projectBackendWithout,
} from "../../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import {
  type TransactionBackend,
  type TransactionOptions,
} from "../../src/backend/types";
import { type ComposableQuery } from "../../src/query/ast";
import type * as queryShape from "../../src/query/builder/query-shape";
import { renderSql } from "../../src/query/sql-fragment";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns, propertyTestTimeout } from "./run-budget";

type Mutant = "ignores-limit" | "ignores-pointer" | "rotates-values";
type Shape = queryShape.QueryShape;

const fault = vi.hoisted(() => ({ mutant: undefined as string | undefined }));

/** Rewrites every property `key` anywhere in the query, for a key that forgets it. */
function forget(query: ComposableQuery, key: string): ComposableQuery {
  return JSON.parse(
    JSON.stringify(query, (name: string, value: unknown) =>
      name === key ? undefined : value,
    ),
  ) as ComposableQuery;
}

vi.mock("../../src/query/builder/query-shape", async (importOriginal) => {
  const actual = await importOriginal<typeof queryShape>();
  return {
    ...actual,
    describeQueryShape(
      query: ComposableQuery,
      options: queryShape.QueryShapeOptions,
    ): Shape | undefined {
      const shape = actual.describeQueryShape(query, options);
      if (shape === undefined || fault.mutant === undefined) return shape;
      switch (fault.mutant as Mutant) {
        case "ignores-limit": {
          const key = actual.describeQueryShape(
            forget(query, "limit"),
            options,
          )?.key;
          return { ...shape, key: requireDefined(key) };
        }
        case "ignores-pointer": {
          const key = actual.describeQueryShape(
            forget(query, "jsonPointer"),
            options,
          )?.key;
          return { ...shape, key: requireDefined(key) };
        }
        case "rotates-values": {
          return {
            ...shape,
            values: [...shape.values.slice(1), ...shape.values.slice(0, 1)],
          };
        }
      }
    },
  };
});

const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    nick: z.string().optional(),
    age: z.number(),
    active: z.boolean(),
    born: z.date(),
    tags: z.array(z.string()),
    address: z.object({ city: z.string(), zip: z.string() }),
  }),
});
const Company = defineNode("Company", {
  schema: z.object({ name: z.string(), size: z.number() }),
});
const knows = defineEdge("knows", {
  schema: z.object({ since: z.number(), note: z.string() }),
});
const worksAt = defineEdge("worksAt", {
  schema: z.object({ role: z.string() }),
});

const graph = defineGraph({
  id: "shared_statement_template",
  nodes: { Person: { type: Person }, Company: { type: Company } },
  edges: {
    knows: { type: knows, from: [Person], to: [Person] },
    worksAt: { type: worksAt, from: [Person], to: [Company] },
  },
});

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const TEXTS = [
  "a",
  "b",
  "ab",
  "A",
  "%",
  "_",
  "a%",
  "\\",
  "1",
  "true",
  "",
  "O'Neil",
  "雪",
] as const;
const NUMBERS = [0, -0, 1, 2, 10, 1.5, -1] as const;
const DATES = [
  "2025-06-01T00:00:00.000Z",
  "2026-01-01T00:00:00.000Z",
  "1999-12-31T23:59:59.999Z",
] as const;

const text = fc.constantFrom(...TEXTS);
const numeric = fc.constantFrom(...NUMBERS);
const instant = fc.constantFrom(...DATES);
const date = instant.map((value) => new Date(value));

const nodePredicate = fc.oneof(
  fc.record({
    on: fc.constantFrom("name", "nick", "id", "city", "zip"),
    op: fc.constantFrom(
      "eq",
      "neq",
      "contains",
      "startsWith",
      "endsWith",
      "like",
      "ilike",
    ),
    value: text,
  }),
  fc.record({
    on: fc.constant("age"),
    op: fc.constantFrom("eq", "neq", "gt", "gte", "lt", "lte"),
    value: numeric,
  }),
  fc.record({
    on: fc.constant("age"),
    op: fc.constant("between"),
    value: numeric,
    upper: numeric,
  }),
  fc.record({
    on: fc.constant("active"),
    op: fc.constantFrom("eq", "neq"),
    value: fc.boolean(),
  }),
  fc.record({
    on: fc.constant("born"),
    op: fc.constantFrom("eq", "gt", "lte"),
    value: date,
  }),
  fc.record({
    on: fc.constantFrom("name", "id"),
    op: fc.constantFrom("in", "notIn"),
    value: fc.array(text, { maxLength: 4 }),
  }),
  fc.record({
    on: fc.constant("age"),
    op: fc.constantFrom("in", "notIn"),
    value: fc.array(numeric, { maxLength: 4 }),
  }),
  fc.record({
    on: fc.constant("tags"),
    op: fc.constantFrom("contains", "lengthGt", "lengthEq"),
    value: fc.constantFrom("a", "b", "1"),
    size: fc.constantFrom(0, 1, 2),
  }),
  fc.record({
    on: fc.constant("tags"),
    op: fc.constantFrom("containsAll", "containsAny"),
    value: fc.array(fc.constantFrom("a", "b", "1"), { maxLength: 3 }),
  }),
  fc.record({
    on: fc.constant("nick"),
    op: fc.constantFrom("isNull", "isNotNull"),
  }),
);
type NodePredicate = Readonly<{
  on: string;
  op: string;
  value?: unknown;
  upper?: unknown;
  size?: number;
}>;

const optional = <T>(arbitrary: fc.Arbitrary<T>) =>
  fc.option(arbitrary, { nil: undefined, freq: 2 });

const TERMINALS = [
  "fields",
  "nodes",
  "first",
  "count",
  "exists",
  "page",
  "nextPage",
  "backward",
  "batch",
  "union",
  "project",
  "projectCount",
  "aggregate",
] as const;

/** One predicate per operator, each matching at least one seeded person. */
const PREDICATE_CASES = [
  { on: "age", op: "between", value: 0, upper: 10 },
  { on: "name", op: "contains", value: "a" },
  { on: "tags", op: "containsAll", value: ["a"] },
  { on: "tags", op: "containsAny", value: ["a", "1"] },
  { on: "name", op: "endsWith", value: "b" },
  { on: "name", op: "eq", value: "a" },
  { on: "age", op: "gt", value: 0 },
  { on: "age", op: "gte", value: 0 },
  { on: "name", op: "ilike", value: "A" },
  { on: "name", op: "in", value: ["a", "b"] },
  { on: "nick", op: "isNotNull" },
  { on: "nick", op: "isNull" },
  { on: "tags", op: "lengthEq", value: "a", size: 1 },
  { on: "tags", op: "lengthGt", value: "a", size: 0 },
  { on: "name", op: "like", value: "a%" },
  { on: "age", op: "lt", value: 2 },
  { on: "age", op: "lte", value: 0 },
  { on: "name", op: "neq", value: "a" },
  { on: "name", op: "notIn", value: ["a"] },
  { on: "name", op: "startsWith", value: "a" },
] as const satisfies readonly NodePredicate[];
const HOPS = ["none", "knows", "optional", "recursive", "two"] as const;
const EXPRESSION_FORMS = ["text", "number", "boolean", "exists"] as const;

const spec = fc.record({
  terminal: fc.constantFrom(...TERMINALS),
  where: fc.array(nodePredicate, { maxLength: 2 }),
  joinedByOr: fc.boolean(),
  negated: fc.boolean(),
  hop: fc.constantFrom("none", ...HOPS),
  hopWhere: optional(nodePredicate),
  edgeSince: optional(numeric),
  expression: optional(
    fc.record({
      form: fc.constantFrom(...EXPRESSION_FORMS),
      text,
      number: numeric,
      flag: fc.boolean(),
    }),
  ),
  temporal: fc.constantFrom("current", "asOf", "includeEnded"),
  asOf: instant,
  order: fc.constantFrom("name", "age"),
  direction: fc.constantFrom("asc", "desc"),
  limit: optional(fc.constantFrom(0, 1, 2, 3)),
  offset: optional(fc.constantFrom(0, 1, 2)),
  maxHops: fc.constantFrom(1, 2),
  pageSize: fc.constantFrom(1, 2),
});
type Spec = Readonly<ReturnType<(typeof spec)["generate"]>["value"]>;

type Store = ReturnType<typeof createStore<typeof graph>>;

/** The structural slice of a field accessor the generated predicates use. */
type Predicate = Readonly<{
  and: (other: Predicate) => Predicate;
  or: (other: Predicate) => Predicate;
  not: () => Predicate;
}>;
type Accessor = Readonly<
  Record<string, Readonly<Record<string, (...args: unknown[]) => Predicate>>>
>;

function applyPredicate(accessor: unknown, predicate: NodePredicate) {
  const fields = accessor as Accessor;
  const target = requireDefined(
    predicate.on === "city" || predicate.on === "zip" ?
      (requireDefined(requireDefined(fields["address"])["get"])(
        predicate.on,
      ) as unknown as Accessor[string])
    : fields[predicate.on],
  );
  // Members are invoked on the accessor: they read their field from it.
  switch (predicate.op) {
    case "between": {
      return requireDefined(target["between"])(
        predicate.value,
        predicate.upper,
      );
    }
    case "lengthGt":
    case "lengthEq": {
      return requireDefined(target[predicate.op])(predicate.size);
    }
    case "isNull":
    case "isNotNull": {
      return requireDefined(target[predicate.op])();
    }
    default: {
      return requireDefined(target[predicate.op])(predicate.value);
    }
  }
}

function applyWhere(accessor: unknown, testCase: Spec): Predicate {
  const [first, ...rest] = testCase.where.map((predicate) =>
    applyPredicate(accessor, predicate),
  );
  let combined = requireDefined(first);
  for (const predicate of rest)
    combined =
      testCase.joinedByOr ? combined.or(predicate) : combined.and(predicate);
  return testCase.negated ? combined.not() : combined;
}

/** Every generated query starts here; terminals add their own selection. */
function start(store: Store, testCase: Spec) {
  let query = store.query().from("Person", "p");
  if (testCase.temporal === "asOf")
    query = query.temporal("asOf", testCase.asOf);
  else if (testCase.temporal === "includeEnded")
    query = query.temporal("includeEnded");
  if (testCase.where.length > 0)
    query = query.whereNode(
      "p",
      (person) => applyWhere(person, testCase) as never,
    );
  const { expression } = testCase;
  if (expression === undefined || testCase.hop === "recursive") return query;
  return query.where((expressions) => {
    switch (expression.form) {
      case "text": {
        return expr.or(
          expr.eq(expressions.p.name, expr.literal(expression.text)),
          expr.neq(expressions.p.address.city, expr.literal(expression.text)),
        );
      }
      case "number": {
        return expr.gt(
          expr.add(expressions.p.age, expr.literal(expression.number)),
          expr.literal(1),
        );
      }
      case "boolean": {
        return expr.eq(expressions.p.active, expr.literal(expression.flag));
      }
      case "exists": {
        return expressions.$exists((subquery, outer) =>
          subquery
            .from("Person", "other")
            .whereNode("other", (other) => other.name.contains(expression.text))
            .where((inner) => expr.neq(inner.other.id, outer.p.id))
            .project((inner) => ({ id: inner.other.id })),
        );
      }
    }
  });
}

type Runnable = Readonly<{ execute: () => Promise<readonly unknown[]> }>;

async function run(store: Store, testCase: Spec): Promise<unknown> {
  const root = start(store, testCase);
  const alias = "p" as const;
  const range = <Query>(query: Query): Query => {
    type Ranged = Readonly<{
      limit: (count: number) => Ranged;
      offset: (count: number) => Ranged;
    }>;
    let ranged = query as unknown as Ranged;
    if (testCase.limit !== undefined) ranged = ranged.limit(testCase.limit);
    if (testCase.offset !== undefined) ranged = ranged.offset(testCase.offset);
    return ranged as unknown as Query;
  };

  switch (testCase.terminal) {
    case "project": {
      return range(
        root
          .project((expressions) => ({
            name: expressions.p.name,
            next: expr.add(
              expressions.p.age,
              expr.literal(testCase.expression?.number ?? 1),
            ),
            nick: expr.coalesce(
              expressions.p.nick,
              expr.literal(testCase.expression?.text ?? "none"),
            ),
          }))
          .orderBy(
            (expressions) => expressions.p[testCase.order],
            testCase.direction,
          )
          .orderBy((expressions) => expressions.p.id),
      ).execute();
    }
    case "projectCount": {
      return root
        .project((expressions) => ({ name: expressions.p.name }))
        .count();
    }
    case "aggregate": {
      return root
        .groupBy("p", testCase.order === "age" ? "age" : "active")
        .aggregate({
          key: field("p", testCase.order === "age" ? "age" : "active"),
          people: count("p"),
          total: sum("p", "age"),
          ...(testCase.where.length === 0 ?
            {}
          : {
              matching: count("p", {
                where: (person) => applyWhere(person, testCase) as never,
              }),
            }),
        })
        .execute()
        .then((rows) =>
          rows
            .map((row) => JSON.stringify(row))
            .toSorted((left, right) => (left < right ? -1 : 1)),
        );
    }
    case "union": {
      const other = store
        .query()
        .from("Person", "p")
        .whereNode("p", (person) =>
          person.name.eq(testCase.expression?.text ?? "a"),
        )
        .select((ctx) => ({ name: ctx.p.name }));
      const left = root
        .select((ctx) => ({ name: ctx.p.name }))
        .orderBy("p", "name", testCase.direction);
      return range(left.union(other)).execute();
    }
    case "fields":
    case "nodes":
    case "first":
    case "count":
    case "exists":
    case "page":
    case "nextPage":
    case "backward":
    case "batch": {
      break;
    }
  }

  const { hopWhere, edgeSince } = testCase;
  const traversed = (() => {
    switch (testCase.hop) {
      case "none": {
        return root;
      }
      case "optional": {
        return root.optionalTraverse("knows", "k").to("Person", "f");
      }
      case "recursive": {
        return root
          .traverse("knows", "k")
          .recursive({ maxHops: testCase.maxHops })
          .to("Person", "f");
      }
      case "knows":
      case "two": {
        return knowsHop(root);
      }
    }
  })() as ReturnType<typeof knowsHop>;
  const hopped = testCase.hop !== "none";
  let narrowed = traversed;
  if (hopped && hopWhere !== undefined)
    narrowed = narrowed.whereNode(
      "f",
      (friend) => applyPredicate(friend, hopWhere) as never,
    );
  if (hopped && edgeSince !== undefined)
    narrowed = narrowed.whereEdge("k", (edge) => edge.since.gte(edgeSince));
  if (testCase.hop === "two")
    narrowed = narrowed
      .traverse("worksAt", "w")
      .to("Company", "c") as unknown as typeof narrowed;

  const selected =
    testCase.terminal === "nodes" ?
      narrowed.select((ctx) => ({ whole: ctx.p }))
    : narrowed.select((ctx) => ({
        name: ctx.p.name,
        city: ctx.p.address.city,
        ...(hopped ?
          { friend: (ctx.f as { name: string } | undefined)?.name }
        : {}),
      }));
  const ordered = selected
    .orderBy(alias, testCase.order, testCase.direction)
    .orderBy(alias, "id");
  const ranged = range(ordered);

  switch (testCase.terminal) {
    case "first": {
      return ranged.first();
    }
    case "count": {
      return ranged.count();
    }
    case "exists": {
      return ranged.exists();
    }
    case "page": {
      return ordered.paginate({ first: testCase.pageSize });
    }
    case "nextPage": {
      const page = await ordered.paginate({ first: testCase.pageSize });
      return page.nextCursor === undefined ?
          page
        : ordered.paginate({
            first: testCase.pageSize,
            after: page.nextCursor,
          });
    }
    case "backward": {
      const page = await ordered.paginate({ last: testCase.pageSize });
      return page.prevCursor === undefined ?
          page
        : ordered.paginate({
            last: testCase.pageSize,
            before: page.prevCursor,
          });
    }
    case "batch": {
      return store.batch(
        ranged as never,
        root.select((ctx) => ctx.p.name).orderBy("p", "id") as never,
      );
    }
    case "fields":
    case "nodes": {
      return (ranged as Runnable).execute();
    }
  }
}

function knowsHop(root: ReturnType<typeof start>) {
  return root.traverse("knows", "k").to("Person", "f");
}

type Statement = Readonly<{ sql: string; params: readonly unknown[] }>;

type Path = "portable" | "templated";

/** The two members a read reaches the driver through, recorded as it receives them. */
function recordingMembers(
  real: GraphBackend | TransactionBackend,
  statements: Statement[],
) {
  const { executeRaw } = real;
  return {
    ...(executeRaw === undefined ?
      {}
    : {
        executeRaw<T>(sql: string, params: readonly unknown[]) {
          statements.push({ sql, params: [...params] });
          return executeRaw<T>(sql, params);
        },
      }),
    execute<T>(query: Parameters<GraphBackend["execute"]>[0]) {
      const { sql, params } = renderSql(query, real.dialect);
      statements.push({ sql, params: [...params] });
      return real.execute<T>(query);
    },
  };
}

/** `real`, recorded; the portable path has no raw execution to template for. */
function recording(
  real: GraphBackend,
  statements: Statement[],
  path: Path,
): GraphBackend {
  const recorded = deriveBackend(real, {
    ...recordingMembers(real, statements),
    transaction<T>(
      body: (tx: TransactionBackend) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      return real.transaction((tx) => {
        const inner = deriveBackend(tx, recordingMembers(tx, statements));
        return body(
          path === "templated" ? inner : (
            projectBackendWithout(inner, ["executeRaw"])
          ),
        );
      }, options);
    },
  });
  return path === "templated" ? recorded : (
      projectBackendWithout(recorded, ["executeRaw"])
    );
}

async function seed(backend: GraphBackend): Promise<void> {
  const [store] = await createStoreWithSchema(graph, backend);
  const people = [];
  for (const [index, name] of ["a", "b", "ab", "A%", "O'Neil"].entries())
    people.push(
      await store.nodes.Person.create(
        {
          name,
          ...(index % 2 === 0 ? { nick: `n${index}` } : {}),
          age: index,
          active: index % 2 === 0,
          born: new Date(requireDefined(DATES[index % DATES.length])),
          tags: ["a", "b", "1"].slice(0, index % 4),
          address: { city: index < 2 ? "a" : "b", zip: String(index) },
        },
        { id: index === 0 ? "a" : `p${index}` },
      ),
    );
  const company = await store.nodes.Company.create({ name: "a", size: 1 });
  for (const [index, person] of people.entries()) {
    const next = requireDefined(people[(index + 1) % people.length]);
    await store.edges.knows.create(person, next, {
      since: index,
      note: "a",
    });
    if (index < 3)
      await store.edges.worksAt.create(person, company, { role: "a" });
  }
}

type Observation = Readonly<{ result: unknown; statements: Statement[] }>;

async function observe(
  store: Store,
  statements: Statement[],
  testCase: Spec,
): Promise<Observation> {
  statements.length = 0;
  let result: unknown;
  try {
    result = await run(store, testCase);
  } catch (error) {
    result = `${(error as Error).name}: ${(error as Error).message}`;
  }
  return { result, statements: [...statements] };
}

/** The generated features a case exercises; the hop only where it is applied. */
function features(testCase: Spec): readonly string[] {
  const rootOnly = new Set(["union", "project", "projectCount", "aggregate"]);
  return [
    testCase.terminal,
    ...(rootOnly.has(testCase.terminal) ? [] : [`hop:${testCase.hop}`]),
    ...(["limit", "offset", "hopWhere", "edgeSince"] as const).filter(
      (key) => testCase[key] !== undefined,
    ),
    ...testCase.where.map((predicate) => `op:${predicate.op}`),
    ...(testCase.expression === undefined || testCase.hop === "recursive" ?
      []
    : [`expression:${testCase.expression.form}`]),
  ];
}

/** Whether a terminal answered from stored rows, rather than with nothing. */
function holdsData(result: unknown): boolean {
  if (typeof result === "number") return result > 0;
  if (typeof result === "boolean") return result;
  if (Array.isArray(result)) return result.length > 0;
  if (typeof result !== "object" || result === null) return false;
  const { data } = result as Readonly<{ data?: readonly unknown[] }>;
  return data === undefined || data.length > 0;
}

const BACKENDS = [
  {
    name: "SQLite",
    open: () => Promise.resolve(createLocalSqliteBackend().backend),
  },
  {
    name: "PGlite",
    open: async () => {
      const { backend } = await createLocalPgliteBackend();
      return backend;
    },
  },
];

const BASE: Spec = {
  terminal: "fields",
  where: [],
  joinedByOr: false,
  negated: false,
  hop: "none",
  hopWhere: undefined,
  edgeSince: undefined,
  expression: undefined,
  temporal: "current",
  asOf: DATES[0],
  order: "name",
  direction: "asc",
  limit: undefined,
  offset: undefined,
  maxHops: 1,
  pageSize: 1,
};

/** A case for every feature the property must have compared on stored rows. */
const COVERING_CASES: readonly Spec[] = [
  ...TERMINALS.map((terminal) => ({ ...BASE, terminal })),
  ...HOPS.map((hop) => ({ ...BASE, hop })),
  ...PREDICATE_CASES.map((predicate) => ({
    ...BASE,
    where: [predicate] as unknown as Spec["where"],
  })),
  ...EXPRESSION_FORMS.map((form) => ({
    ...BASE,
    expression: { form, text: "a", number: 2, flag: true } as const,
  })),
  {
    ...BASE,
    hop: "knows",
    limit: 2,
    offset: 1,
    edgeSince: 0,
    hopWhere: { on: "age", op: "gte", value: 0 },
  },
];

describe.each(BACKENDS)("shared statement templates on $name", ({ open }) => {
  let real: GraphBackend;
  const templated: Statement[] = [];
  const portable: Statement[] = [];
  let compiles = 0;

  function templatedStore(): Store {
    return createStore(
      graph,
      deriveBackend(recording(real, templated, "templated"), {
        compileSql(query) {
          compiles += 1;
          return requireDefined(real.compileSql)(query);
        },
      }),
    );
  }
  function portableStore(): Store {
    return createStore(graph, recording(real, portable, "portable"));
  }

  /** The first query of `specs` the two paths answer differently. */
  async function firstDivergence(
    shared: Store,
    fresh: Store,
    specs: readonly Spec[],
  ): Promise<unknown> {
    for (const testCase of specs) {
      const actual = await observe(shared, templated, testCase);
      const expected = await observe(fresh, portable, testCase);
      if (expected.statements.length > 0 && holdsData(expected.result))
        for (const feature of features(testCase)) reached.add(feature);
      try {
        expect(actual).toEqual(expected);
      } catch (error) {
        return { testCase, actual, expected, error };
      }
    }
    return undefined;
  }

  beforeAll(async () => {
    real = await open();
    // Rows must be valid at the instant the queries read.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    await seed(real);
    vi.useRealTimers();
  }, 60_000);
  const reached = new Set<string>();

  afterAll(async () => {
    await real.close();
  });
  beforeEach(() => {
    fault.mutant = undefined;
    vi.useFakeTimers({ now: NOW + 86_400_000, toFake: ["Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it(
    "sends the portable path's SQL and parameters and returns its rows",
    async () => {
      const shared = templatedStore();
      const fresh = portableStore();
      reached.clear();
      await fc.assert(
        fc.asyncProperty(
          fc.array(spec, { minLength: 1, maxLength: 6 }),
          async (specs) => {
            const divergence = await firstDivergence(shared, fresh, specs);
            expect(divergence).toBeUndefined();
          },
        ),
        {
          examples: COVERING_CASES.map((testCase) => [[testCase]]),
          numRuns:
            COVERING_CASES.length + propertyRuns({ ci: 100, local: 100 }),
        },
      );
      // Two paths that refuse alike agree without comparing anything, so each
      // terminal, hop and expression must have sent a statement and answered from stored rows.
      expect([...reached].toSorted()).toEqual(
        [
          ...TERMINALS,
          "limit",
          "offset",
          "hopWhere",
          "edgeSince",
          ...PREDICATE_CASES.map(({ op }) => `op:${op}`),
          ...HOPS.map((hop) => `hop:${hop}`),
          ...EXPRESSION_FORMS.map((form) => `expression:${form}`),
        ].toSorted(),
      );
    },
    propertyTestTimeout(60_000),
  );

  it("compiles one shape once, whatever values its queries hold", async () => {
    const shared = templatedStore();
    const fresh = portableStore();
    const specs = TEXTS.flatMap((value): Spec[] =>
      (["fields", "nextPage", "count", "exists", "first"] as const).map(
        (terminal) => ({
          ...BASE,
          terminal,
          hop: "knows",
          where: [
            { on: "name", op: "neq", value },
            { on: "nick", op: "contains", value },
          ] as Spec["where"],
          joinedByOr: true,
        }),
      ),
    );
    compiles = 0;
    expect(await firstDivergence(shared, fresh, specs)).toBeUndefined();
    // Two selections of a page (first, after a cursor) and one statement each
    // for the other terminals. The fixture's names give the cursor one type.
    expect(compiles).toBe(6);
  });

  it.each([
    {
      mutant: "ignores-limit",
      specs: [
        { ...BASE, limit: 1 },
        { ...BASE, limit: 2 },
      ],
    },
    {
      mutant: "ignores-pointer",
      specs: [
        { ...BASE, where: [{ on: "name", op: "eq", value: "a" }] },
        { ...BASE, where: [{ on: "nick", op: "eq", value: "a" }] },
      ],
    },
    {
      mutant: "rotates-values",
      specs: [
        {
          ...BASE,
          where: [
            { on: "name", op: "eq", value: "a" },
            { on: "zip", op: "neq", value: "b" },
          ],
        },
      ],
    },
  ] as readonly Readonly<{ mutant: Mutant; specs: Spec[] }>[])(
    "reports a key that $mutant",
    async ({ mutant, specs }) => {
      expect(
        await firstDivergence(templatedStore(), portableStore(), specs),
      ).toBeUndefined();
      fault.mutant = mutant;
      expect(
        await firstDivergence(templatedStore(), portableStore(), specs),
      ).toBeDefined();
    },
  );
});
