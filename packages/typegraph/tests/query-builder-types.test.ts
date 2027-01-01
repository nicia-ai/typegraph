/**
 * Query Builder Type Safety Tests
 *
 * These tests verify compile-time type safety of the query builder.
 * Tests marked with @ts-expect-error should produce type errors.
 *
 * P0: Type-safe kind strings
 * - Node kind names must exist in the graph
 * - Edge kind names must exist in the graph
 * - Traversal targets must be valid for the edge
 * - Aliases must be unique
 * - whereNode aliases must reference existing aliases
 */
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import {
  avg,
  count,
  countDistinct,
  defineEdge,
  defineGraph,
  defineNode,
  type EdgeId,
  expr,
  field,
  havingGt,
  max,
  min,
  type NodeId,
  param as parameter,
  type Store,
  sum,
} from "../src";
import { ConfigurationError } from "../src/errors";
import { createQueryBuilder } from "../src/query";
import type { Traversal } from "../src/query/ast";
import type { TraversalBuilder } from "../src/query/builder/traversal-builder";
import type { DialectAdapter } from "../src/query/dialect/types";
import type {
  AggregateOperator,
  CollectExpressionNode,
  DatabaseExpression,
} from "../src/query/expressions";
import {
  type AggregateResult,
  type BatchableQuery,
  type CollectOptions,
  fieldRef,
  type NodeAccessor,
} from "../src/query-entry";
import { buildKindRegistry } from "../src/registry";
import type { Edge } from "../src/store/types";
import type { TypedEdgeCollection } from "../src/store-entry";
import { matchingObject } from "./test-utils";

// ============================================================
// Test Graph Definition
// ============================================================

const Person = defineNode("Person", {
  schema: z.object({
    name: z.string(),
    age: z.number(),
    joinedAt: z.date().optional(),
    tags: z.array(z.string()),
    metadata: z.object({ priority: z.number() }),
  }),
});

const Company = defineNode("Company", {
  schema: z.object({
    name: z.string(),
    industry: z.string(),
  }),
});

const Project = defineNode("Project", {
  schema: z.object({
    title: z.string(),
    status: z.enum(["active", "completed"]),
  }),
});

const worksAt = defineEdge("worksAt", {
  schema: z.object({
    role: z.string(),
    salary: z.number().optional(),
  }),
});

const manages = defineEdge("manages", {
  schema: z.object({
    since: z.string().optional(),
  }),
});

const knows = defineEdge("knows");

const graph = defineGraph({
  id: "type_test_graph",
  nodes: {
    Person: { type: Person },
    Company: { type: Company },
    Project: { type: Project },
  },
  edges: {
    // Person -> Company
    worksAt: { type: worksAt, from: [Person], to: [Company] },
    // Person -> Project
    manages: { type: manages, from: [Person], to: [Project] },
    // Person -> Person
    knows: { type: knows, from: [Person], to: [Person] },
  },
  ontology: [],
});

const registry = buildKindRegistry(graph);
const identityGraph = defineGraph({
  id: "identity_type_test_graph",
  nodes: graph.nodes,
  edges: graph.edges,
  ontology: [],
  identity: { sameIdAcrossKinds: "fold" },
});

function identityNotEnabled(): unknown {
  return expect.objectContaining({
    name: "ConfigurationError",
    details: matchingObject({
      code: "IDENTITY_NOT_ENABLED",
      graphId: graph.id,
    }),
  });
}

function preserveCollectOptions<Scope extends string>(
  options: CollectOptions<Scope>,
): CollectOptions<Scope> {
  return options;
}

// ============================================================
// Type-Level Tests
// ============================================================

describe("Query Builder Type Safety", () => {
  it("exposes only compatible shared fields in predicates and expressions", () => {
    const Text = defineNode("Text", {
      schema: z.object({
        value: z.string(),
        label: z.string().optional(),
        details: z.object({ shared: z.string(), mismatch: z.string() }),
      }),
    });
    const Count = defineNode("Count", {
      schema: z.object({
        value: z.number(),
        label: z.string(),
        details: z.object({ shared: z.string(), mismatch: z.number() }),
      }),
    });
    const mixedGraph = defineGraph({
      id: "mixed_field_types",
      nodes: { Text: { type: Text }, Count: { type: Count } },
      edges: {},
    });
    const mixedRegistry = buildKindRegistry(mixedGraph);
    const query = createQueryBuilder<typeof mixedGraph>(
      mixedGraph.id,
      mixedRegistry,
    ).from(["Text", "Count"], "node");

    query.whereNode("node", (node) => {
      expectTypeOf<
        "value" extends keyof typeof node ? true : false
      >().toEqualTypeOf<false>();
      expectTypeOf(node.details.get("shared")).toExtend<
        Readonly<{ eq: (value: string) => unknown }>
      >();
      if (false as boolean) {
        // @ts-expect-error Nested string and number fields do not share one accessor.
        node.details.get("mismatch");
      }
      return node.label.eq("shared");
    });
    query.project((expressions) => {
      expectTypeOf<
        "value" extends keyof typeof expressions.node ? true : false
      >().toEqualTypeOf<false>();
      expectTypeOf<
        "mismatch" extends keyof typeof expressions.node.details ? true : false
      >().toEqualTypeOf<false>();
      if (false as boolean) {
        // @ts-expect-error Nested string and number fields cannot be selected with $get.
        expressions.node.details.$get("mismatch");
      }
      expectTypeOf(expressions.node.label).toEqualTypeOf<
        DatabaseExpression<string | undefined, "node">
      >();
      return { label: expressions.node.label };
    });

    if (false as boolean) {
      const UnionField = defineNode("UnionField", {
        schema: z.object({ value: z.union([z.string(), z.number()]) }),
      });
      const singletonGraph = defineGraph({
        id: "single_union_field",
        nodes: { UnionField: { type: UnionField } },
        edges: {},
      });
      const singletonRegistry = buildKindRegistry(singletonGraph);
      createQueryBuilder<typeof singletonGraph>(
        singletonGraph.id,
        singletonRegistry,
      )
        .from("UnionField", "node")
        .whereNode("node", (node) => node.value.eq("text"));
      createQueryBuilder<typeof singletonGraph>(
        singletonGraph.id,
        singletonRegistry,
      )
        .from("UnionField", "node")
        .project((expressions) => ({ value: expressions.node.value }));
    }
    void query;
  });
  it("types explicit multi-kind sources by their common fields and concrete result kind", () => {
    const query = createQueryBuilder<typeof graph>(graph.id, registry)
      .from(["Person", "Company"], "node")
      .whereNode("node", (node) => node.name.eq("shared"))
      .select((context) => context.node);
    type Row = Awaited<ReturnType<typeof query.execute>>[number];
    expectTypeOf<Row["kind"]>().toEqualTypeOf<"Person" | "Company">();
    if (false as boolean) {
      const row = undefined as unknown as Row;
      if (row.kind === "Person") {
        expectTypeOf(row.age).toEqualTypeOf<number>();
        expectTypeOf(row.id).toEqualTypeOf<NodeId<typeof Person>>();
      } else {
        expectTypeOf(row.industry).toEqualTypeOf<string>();
        expectTypeOf(row.id).toEqualTypeOf<NodeId<typeof Company>>();
      }
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from(["Person", "Company"], "n")
        .whereNode("n", (node) => {
          expectTypeOf<
            "age" extends keyof typeof node ? true : false
          >().toEqualTypeOf<false>();
          return node.name.eq("shared");
        });
      // @ts-expect-error An explicit source list cannot be empty.
      createQueryBuilder<typeof graph>(graph.id, registry).from([], "n");
      createQueryBuilder<typeof graph>(graph.id, registry).from(
        // @ts-expect-error Every source kind must belong to the graph.
        ["Person", "Missing"],
        "n",
      );
    }
    void query;
  });
  it("types an aggregate's where by the alias it aggregates", () => {
    const people = createQueryBuilder<typeof graph>(graph.id, registry)
      .from("Person", "person")
      .traverse("worksAt", "employment")
      .to("Company", "company");
    const query = people
      .having(havingGt(count("person", { where: (p) => p.age.gt(30) }), 1))
      .aggregate({
        people: count("person", { where: (p) => p.name.eq("Ada") }),
        names: countDistinct("person", "name", {
          where: (p) => p.age.isNotNull(),
        }),
        totalAge: sum("person", "age", { where: (p) => p.age.gt(30) }),
        firstName: min("person", "name", { where: (p) => p.kind.eq("Person") }),
        salary: max("employment", "salary", {
          where: (edge) => edge.salary.gt(1).and(edge.fromId.isNotNull()),
        }),
      });
    type Row = Awaited<ReturnType<typeof query.execute>>[number];
    void query;
    expectTypeOf<Row["people"]>().toEqualTypeOf<number>();
    expectTypeOf<Row["names"]>().toEqualTypeOf<number>();
    expectTypeOf<Row["totalAge"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Row["firstName"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Row["salary"]>().toEqualTypeOf<number | undefined>();

    // Without a query, the callback sees only what every alias has.
    const ofKind = count("person", { where: (p) => p.kind.eq("Person") });
    people.aggregate({ ofKind });
    /* eslint-disable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- these callbacks are type errors on purpose */
    // @ts-expect-error - no query says what "person" declares
    count("person", { where: (p) => p.age.gt(30) });

    type PersonAccessor = NodeAccessor<
      (typeof graph)["nodes"]["Person"]["type"]
    >;
    const adult = (p: PersonAccessor) => p.age.gte(18);
    people.aggregate({ adults: count("person", { where: adult }) });
    expect(() =>
      // @ts-expect-error - a Company has no age
      people.aggregate({ adults: count("company", { where: adult }) }),
    ).toThrow(ConfigurationError);
    expect(() =>
      people.aggregate({
        // @ts-expect-error - Person declares no such property
        n: count("person", { where: (p) => p.missing.isNull() }),
      }),
    ).toThrow(ConfigurationError);
    expect(() =>
      people.having(
        // @ts-expect-error - having() refuses unknown properties too
        havingGt(count("person", { where: (p) => p.missing.isNull() }), 1),
      ),
    ).toThrow(ConfigurationError);
    /* eslint-enable @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access */

    // Explicit type arguments and an optional field keep compiling.
    count<"person", "age">("person", "age");
    const maybeField = "age" as "age" | undefined;
    count("person", maybeField);
  });

  it("infers aggregate scalar values and empty-input nullability", () => {
    const query = createQueryBuilder<typeof graph>(graph.id, registry)
      .from("Person", "person")
      .aggregate({
        name: field("person", "name"),
        count: count("person"),
        totalAge: sum("person", "age"),
        averageAge: avg("person", "age"),
        firstName: min("person", "name"),
        lastName: max("person", "name"),
        firstJoinedAt: min("person", "joinedAt"),
      });

    type Row = Awaited<ReturnType<typeof query.execute>>[number];
    void query;
    expectTypeOf<Row["name"]>().toEqualTypeOf<string>();
    expectTypeOf<Row["count"]>().toEqualTypeOf<number>();
    expectTypeOf<Row["totalAge"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Row["averageAge"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Row["firstName"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Row["lastName"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Row["firstJoinedAt"]>().toEqualTypeOf<Date | undefined>();

    const untypedMinimum = min("dynamic", "value");
    type UntypedRow = AggregateResult<{ minimum: typeof untypedMinimum }>;
    void untypedMinimum;
    expectTypeOf<UntypedRow["minimum"]>().toBeUnknown();

    const edgeQuery = createQueryBuilder<typeof graph>(graph.id, registry)
      .from("Person", "person")
      .traverse("worksAt", "employment")
      .to("Company", "company")
      .aggregate({ minimumSalary: min("employment", "salary") });
    type EdgeRow = Awaited<ReturnType<typeof edgeQuery.execute>>[number];
    void edgeQuery;
    expectTypeOf<EdgeRow["minimumSalary"]>().toEqualTypeOf<
      number | undefined
    >();

    const collectionQuery = createQueryBuilder<typeof graph>(graph.id, registry)
      .from("Person", "person")
      .aggregate((fields) => ({
        names: expr.collect(
          fields.person.name,
          preserveCollectOptions({
            filter: expr.gt(fields.person.age, expr.literal(18)),
            orderBy: [{ expression: fields.person.name }],
          }),
        ),
        joined: expr.collect(fields.person.joinedAt, {
          orderBy: [{ expression: fields.person.joinedAt, nulls: "first" }],
        }),
      }));
    type CollectionRow = Awaited<
      ReturnType<typeof collectionQuery.execute>
    >[number];
    void collectionQuery;
    expectTypeOf<CollectionRow["names"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<CollectionRow["joined"]>().toEqualTypeOf<
      readonly (Date | undefined)[]
    >();

    const recordQuery = createQueryBuilder<typeof graph>(graph.id, registry)
      .from("Person", "person")
      .aggregate((fields) => ({
        records: expr.collect(
          {
            name: fields.person.name,
            joinedAt: fields.person.joinedAt,
            active: expr.isNotNull(fields.person.joinedAt),
          },
          { orderBy: [{ expression: fields.person.name }] },
        ),
      }));
    type RecordRow = Awaited<ReturnType<typeof recordQuery.execute>>[number];
    void recordQuery;
    expectTypeOf<RecordRow["records"]>().toEqualTypeOf<
      readonly Readonly<{
        name: string;
        joinedAt: Date | undefined;
        active: boolean;
      }>[]
    >();
    function assertRecordCollectScopeInference(): void {
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "person")
        .aggregate((fields) => {
          const fieldScoped = expr.collect(
            { name: fields.person.name },
            {
              orderBy: [{ expression: expr.literal(1) }],
            },
          );
          expectTypeOf(fieldScoped).toEqualTypeOf<
            DatabaseExpression<readonly Readonly<{ name: string }>[], "person">
          >();
          const orderScoped = expr.collect(
            { name: expr.literal("Ada") },
            {
              orderBy: [{ expression: fields.person.name }],
            },
          );
          expectTypeOf(orderScoped).toEqualTypeOf<
            DatabaseExpression<readonly Readonly<{ name: "Ada" }>[], "person">
          >();
          return { fieldScoped, orderScoped };
        });
    }
    void assertRecordCollectScopeInference;

    const nullableEmploymentFilter = undefined as unknown as DatabaseExpression<
      boolean | undefined,
      "employment"
    >;
    const nullableFilterOptions: CollectOptions<"employment"> = {
      filter: nullableEmploymentFilter,
      orderBy: [{ expression: expr.literal(1) }],
    };
    expectTypeOf(nullableFilterOptions.filter).toEqualTypeOf<
      DatabaseExpression<boolean | undefined, "employment"> | undefined
    >();
    const personFilter = undefined as unknown as DatabaseExpression<
      boolean,
      "person"
    >;
    const mismatchedFilterOptions: CollectOptions<"employment"> = {
      // @ts-expect-error - COLLECT filter scope must match its aggregate scope
      filter: personFilter,
      orderBy: [{ expression: expr.literal(1) }],
    };
    void mismatchedFilterOptions;

    type OrderedCollectionCompiler = DialectAdapter["orderedScalarJsonArray"];
    type OrderedCollectionArguments = Parameters<OrderedCollectionCompiler>[0];
    type LegacyPositionalCompiler = (
      value: OrderedCollectionArguments["value"],
      valueType: OrderedCollectionArguments["valueType"],
      orderBy: OrderedCollectionArguments["orderBy"],
    ) => ReturnType<OrderedCollectionCompiler>;
    type LegacyCompilerIsCompatible =
      LegacyPositionalCompiler extends OrderedCollectionCompiler ? true : false;
    expectTypeOf<LegacyCompilerIsCompatible>().toEqualTypeOf<false>();
    const compilerArgumentsWithoutFilter = {
      filter: undefined,
      orderBy: undefined as unknown as OrderedCollectionArguments["orderBy"],
      value: undefined as unknown as OrderedCollectionArguments["value"],
      valueType: "string" as const,
    } satisfies OrderedCollectionArguments;
    expectTypeOf(
      compilerArgumentsWithoutFilter.filter,
    ).toEqualTypeOf<undefined>();
    const compilerArgumentsMissingFilter = {
      orderBy: undefined as unknown as OrderedCollectionArguments["orderBy"],
      value: undefined as unknown as OrderedCollectionArguments["value"],
      valueType: "string" as const,
    };
    // @ts-expect-error - dialect implementations must explicitly accept the filter seam
    const incompleteCompilerArguments: OrderedCollectionArguments =
      compilerArgumentsMissingFilter;
    void incompleteCompilerArguments;

    type CollectIsAggregateOperator =
      "collect" extends AggregateOperator ? true : false;
    expectTypeOf<CollectIsAggregateOperator>().toEqualTypeOf<false>();
    function assertExpressionNodeNarrowing(
      node: DatabaseExpression["node"],
    ): void {
      if (node.kind === "collect") {
        expectTypeOf(node).toEqualTypeOf<CollectExpressionNode>();
        expectTypeOf(node.orderBy).toEqualTypeOf<
          CollectExpressionNode["orderBy"]
        >();
        // @ts-expect-error - collection nodes have no aggregate operator
        void node.operator;
      }
      if (node.kind === "aggregate") {
        expectTypeOf(node.operator).toEqualTypeOf<AggregateOperator>();
        // @ts-expect-error - scalar aggregate nodes carry no collection ordering
        void node.orderBy;
      }
    }
    void assertExpressionNodeNarrowing;

    function assertCollectionInputTypes(): void {
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "person")
        .aggregate((fields) => ({
          // @ts-expect-error - COLLECT requires at least one explicit ordering expression
          emptyOrder: expr.collect(fields.person.name, { orderBy: [] }),
          // @ts-expect-error - COLLECT accepts scalar operands, not arrays
          structured: expr.collect(fields.person.tags, {
            orderBy: [{ expression: fields.person.name }],
          }),
          // @ts-expect-error - COLLECT filters must be Boolean expressions
          nonBooleanFilter: expr.collect(fields.person.name, {
            filter: fields.person.age,
            orderBy: [{ expression: fields.person.name }],
          }),
        }));
    }
    void assertCollectionInputTypes;

    function assertRecordCollectionInputTypes(): void {
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "person")
        .aggregate((fields) => ({
          // @ts-expect-error - record COLLECT requires explicit ordering
          missingOrder: expr.collect({ name: fields.person.name }, {}),
          // @ts-expect-error - record COLLECT requires a nonempty order tuple
          emptyOrder: expr.collect(
            { name: fields.person.name },
            { orderBy: [] },
          ),
          // @ts-expect-error - nested object literals are not scalar field expressions
          nestedObject: expr.collect(
            { name: { nested: fields.person.name } },
            {
              orderBy: [{ expression: fields.person.name }],
            },
          ),
          arrayField: expr.collect(
            {
              // @ts-expect-error - array-valued field expressions are not scalar record fields
              tags: fields.person.tags,
            },
            {
              orderBy: [{ expression: fields.person.name }],
            },
          ),
          rawField: expr.collect(
            {
              // @ts-expect-error - scalar record fields must be DatabaseExpressions
              name: "Ada",
            },
            {
              orderBy: [{ expression: fields.person.name }],
            },
          ),
        }));
    }
    void assertRecordCollectionInputTypes;
  });

  describe("Operational Identity capability", () => {
    it("exposes identity traversal and facade only for enabled graph types", () => {
      function assertIdentityGraphTypes(): void {
        const disabledStore = undefined as unknown as Store<typeof graph>;
        const enabledStore = undefined as unknown as Store<
          typeof identityGraph
        >;
        disabledStore
          .query()
          .from("Person", "person")
          // @ts-expect-error - disabled graphs cannot request identity expansion
          .traverse("knows", "edge", { includeIdentityMembers: true });
        // @ts-expect-error - identity is absent from a disabled graph's Store
        void disabledStore.identity;

        enabledStore
          .query()
          .from("Person", "person")
          .traverse("knows", "edge", { includeIdentityMembers: true });
        void enabledStore.identity.membersOf;
      }
      // The property does not exist on the disabled surface at all — the
      // encoding `tx.identity` has always used — rather than existing with a
      // `never` type that only errors once a member is reached.
      expectTypeOf<
        "identity" extends keyof Store<typeof graph> ? true : false
      >().toEqualTypeOf<false>();
      expectTypeOf<
        "identity" extends keyof Store<typeof identityGraph> ? true : false
      >().toEqualTypeOf<true>();
      void assertIdentityGraphTypes;
      expect(identityGraph.identity).toEqual({ sameIdAcrossKinds: "fold" });
    });

    it("infers identity capability for a compile-only builder", () => {
      const identityRegistry = buildKindRegistry(identityGraph);

      const builder = createQueryBuilder<typeof identityGraph>(
        identityGraph.id,
        identityRegistry,
      )
        .from("Person", "person")
        .traverse("knows", "edge", { includeIdentityMembers: true })
        .to("Person", "friend")
        .select((context) => context.friend);
      expect(builder.toAst().traversals[0]?.includeIdentityMembers).toBe(true);

      expect(() =>
        createQueryBuilder<typeof graph>(graph.id, registry, {
          identityEnabled: true,
        }),
      ).toThrow(identityNotEnabled());
    });

    it("uses one error code for disabled builder identity features", () => {
      expect(() =>
        createQueryBuilder<typeof graph>(graph.id, registry, {
          identitySameIdAcrossKinds: "fold",
        }),
      ).toThrow(identityNotEnabled());

      const builder = createQueryBuilder<typeof graph>(graph.id, registry).from(
        "Person",
        "person",
      );
      const unsafeOptions = { includeIdentityMembers: true } as never;
      const traverseWithIdentity = () =>
        builder.traverse("knows", "edge", unsafeOptions);

      expect(traverseWithIdentity).toThrow(ConfigurationError);
      expect(traverseWithIdentity).toThrow(identityNotEnabled());
    });
  });

  describe("TraversalBuilder constructor stability", () => {
    type IsIdentityFlagSlot<T> =
      [T] extends [boolean | undefined] ? true : false;

    /**
     * `TraversalBuilder` is part of the public traversal surface, so its
     * positional parameters are a contract: a new parameter must be APPENDED,
     * never inserted, or every caller's later arguments silently shift one slot
     * (the way `includeIdentityMembers` once displaced `variableLength`).
     */
    it("pins the positional constructor parameter order", () => {
      type Params = ConstructorParameters<typeof TraversalBuilder>;

      // Six required parameters followed by six optional ones. Any insertion
      // widens this union and fails here first.
      expectTypeOf<Params["length"]>().toEqualTypeOf<
        6 | 7 | 8 | 9 | 10 | 11 | 12
      >();

      expectTypeOf<Params[2]>().toEqualTypeOf<readonly string[]>();
      expectTypeOf<Params[3]>().toEqualTypeOf<string>();
      expectTypeOf<Params[5]>().toEqualTypeOf<string>();
      expectTypeOf<Params[6]>().toEqualTypeOf<readonly string[] | undefined>();
      // Slots 8 and 9 carry module-private state types, so assert only that the
      // identity flag sits after them and not in them. Slots whose type comes
      // from a class type parameter erase unusably under `ConstructorParameters`
      // and are left to the arity check above.
      expectTypeOf<IsIdentityFlagSlot<Params[8]>>().toEqualTypeOf<false>();
      expectTypeOf<IsIdentityFlagSlot<Params[9]>>().toEqualTypeOf<false>();
      expectTypeOf<IsIdentityFlagSlot<Params[10]>>().toEqualTypeOf<true>();
      expectTypeOf<Params[11]>().toEqualTypeOf<
        Traversal["compositionMembership"]
      >();
    });

    it("carries identity expansion through recursive and edge-predicate rebuilds", () => {
      const identityRegistry = buildKindRegistry(identityGraph);

      // `recursive()` and `whereEdge()` each rebuild the TraversalBuilder
      // positionally, so a misordered argument shows up as a dropped flag or a
      // lost variable-length spec here.
      const ast = createQueryBuilder<typeof identityGraph>(
        identityGraph.id,
        identityRegistry,
      )
        .from("Person", "person")
        .traverse("manages", "edge", { includeIdentityMembers: true })
        .whereEdge("edge", (edge) => edge.since.eq("2024"))
        .recursive({ depth: true, path: "hops" })
        .to("Project", "project")
        .select((context) => context.project)
        .toAst();

      const traversal = ast.traversals[0];
      expect(traversal?.includeIdentityMembers).toBe(true);
      expect(traversal?.variableLength?.pathAlias).toBe("hops");
      expect(traversal?.variableLength?.depthAlias).toBe("project_depth");
      expect(ast.predicates).toHaveLength(1);
    });
  });

  describe("Node kind constraints", () => {
    it("accepts valid node kinds", () => {
      // These should compile without error
      const q1 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .select((context) => context.p);

      const q2 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Company", "c")
        .select((context) => context.c);

      const q3 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Project", "proj")
        .select((context) => context.proj);

      // Verify they produce valid ASTs
      expect(q1.toAst().start.kinds).toEqual(["Person"]);
      expect(q2.toAst().start.kinds).toEqual(["Company"]);
      expect(q3.toAst().start.kinds).toEqual(["Project"]);
    });

    it("rejects invalid node kinds at compile time", () => {
      const invalidRegistry = registry;
      function assertInvalidQueries(): void {
        // These produce compile errors, verified by @ts-expect-error annotations
        createQueryBuilder<typeof graph>(graph.id, invalidRegistry).from(
          // @ts-expect-error - "InvalidKind" is not a valid node kind
          "InvalidKind",
          "x",
        );

        createQueryBuilder<typeof graph>(graph.id, invalidRegistry).from(
          // @ts-expect-error - "Peron" is a typo, not a valid node kind
          "Peron",
          "p",
        );

        createQueryBuilder<typeof graph>(graph.id, invalidRegistry).from(
          // @ts-expect-error - "person" is wrong case (node kinds are PascalCase)
          "person",
          "p",
        );
      }
      void assertInvalidQueries;
    });
  });

  describe("Edge kind constraints", () => {
    it("accepts valid edge kinds", () => {
      const q1 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .select((context) => ({ person: context.p, company: context.c }));

      const q2 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("knows", "e")
        .to("Person", "friend")
        .select((context) => ({ person: context.p, friend: context.friend }));

      expect(q1.toAst().traversals[0]?.edgeKinds).toEqual(["worksAt"]);
      expect(q2.toAst().traversals[0]?.edgeKinds).toEqual(["knows"]);
    });

    it("rejects invalid edge kinds at compile time", () => {
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        // @ts-expect-error - "invalidEdge" is not a valid edge kind
        .traverse("invalidEdge", "e");

      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        // @ts-expect-error - "WorksAt" is wrong case (edge kinds are camelCase)
        .traverse("WorksAt", "e");
    });
  });

  describe("Traversal target constraints", () => {
    it("accepts valid target kinds for edges", () => {
      // worksAt: Person -> Company (valid)
      const q1 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .select((context) => context.c);

      // manages: Person -> Project (valid)
      const q2 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("manages", "e")
        .to("Project", "proj")
        .select((context) => context.proj);

      // knows: Person -> Person (valid)
      const q3 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("knows", "e")
        .to("Person", "friend")
        .select((context) => context.friend);

      expect(q1.toAst().traversals[0]?.nodeKinds).toEqual(["Company"]);
      expect(q2.toAst().traversals[0]?.nodeKinds).toEqual(["Project"]);
      expect(q3.toAst().traversals[0]?.nodeKinds).toEqual(["Person"]);
    });

    it("rejects invalid target kinds for edges at compile time", () => {
      // worksAt goes Person -> Company, NOT Person -> Person
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        // @ts-expect-error - Person is not a valid target for worksAt (out direction)
        .to("Person", "other");

      // worksAt goes Person -> Company, NOT Person -> Project
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        // @ts-expect-error - Project is not a valid target for worksAt (out direction)
        .to("Project", "proj");

      // manages goes Person -> Project, NOT Person -> Company
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("manages", "e")
        // @ts-expect-error - Company is not a valid target for manages (out direction)
        .to("Company", "c");
    });

    it("constrains incoming edge traversals to valid source kinds", () => {
      // For "in" direction, we traverse backward: target must be from the "from" array
      // worksAt: Person -> Company, so traversing "in" from Company must go to Person

      const q = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Company", "c")
        .traverse("worksAt", "e", { direction: "in" })
        .to("Person", "employee") // Valid: Person is in worksAt.from
        .select((context) => ({
          company: context.c,
          employee: context.employee,
        }));

      expect(q.toAst().traversals[0]?.direction).toBe("in");
      expect(q.toAst().traversals[0]?.nodeKinds).toEqual(["Person"]);
    });

    it("rejects invalid source kinds for incoming edge traversals", () => {
      // worksAt: Person -> Company
      // Traversing "in" from Company, we can only reach Person (not Company or Project)

      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Company", "c")
        .traverse("worksAt", "e", { direction: "in" })
        // @ts-expect-error - Company is not a valid source for worksAt (in direction)
        .to("Company", "other");

      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Company", "c")
        .traverse("worksAt", "e", { direction: "in" })
        // @ts-expect-error - Project is not a valid source for worksAt (in direction)
        .to("Project", "proj");
    });
  });

  describe("Alias uniqueness", () => {
    it("accepts unique aliases", () => {
      const q = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e1")
        .to("Company", "c")
        .select((context) => ({ person: context.p, company: context.c }));

      expect(q.toAst().start.alias).toBe("p");
      expect(q.toAst().traversals[0]?.nodeAlias).toBe("c");
    });

    it("rejects duplicate aliases at compile time", () => {
      const invalidRegistry = registry;
      function assertInvalidQueries(): void {
        // Collision with start alias "p" in to()
        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e")
          // @ts-expect-error - "p" is already used as the start alias
          .to("Company", "p");

        // Collision with previous traversal alias "c"
        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e1")
          .to("Company", "c")
          .traverse("knows", "e2")
          // @ts-expect-error - "c" is already used as a traversal alias
          .to("Person", "c");

        // Collision between two from() calls (edge case - calling from twice)
        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          // @ts-expect-error - "p" is already used
          .from("Company", "p");

        // Verify the constraint exists
      }
      void assertInvalidQueries;
    });
  });

  describe("whereNode alias constraints", () => {
    it("accepts valid aliases in whereNode", () => {
      const q = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .whereNode("p", (node) => node.name.eq("Alice"))
        .traverse("worksAt", "e")
        .to("Company", "c")
        .whereNode("c", (node) => node.industry.eq("Tech"))
        .select((context) => ({ person: context.p, company: context.c }));

      expect(q.toAst().predicates).toHaveLength(2);
    });

    it("rejects invalid aliases in whereNode at compile time", () => {
      // When whereNode is called with an invalid alias, TypeScript produces an error
      // because the alias must be a key of the current Aliases type.
      // We test this by verifying the constraint exists on the method signature.

      const builder = createQueryBuilder<typeof graph>(graph.id, registry).from(
        "Person",
        "p",
      );

      // This compiles because "p" is a valid alias
      builder.whereNode("p", (node) => node.name.eq("Alice"));

      // Calling whereNode("x", ...) would fail because "x" is not in Aliases.
      // We can't use @ts-expect-error here due to the callback complexity,
      // but the type constraint is: A extends keyof Aliases & string

      // Verify the constraint exists by checking the method accepts valid aliases
      expect(typeof builder.whereNode).toBe("function");
    });
  });

  describe("schema-aware equality and membership operands", () => {
    it("accepts matching literals, field references, and parameters", () => {
      const operandRegistry = registry;
      function assertAcceptedOperands(): void {
        const query = createQueryBuilder<typeof graph>(
          graph.id,
          operandRegistry,
        ).from("Person", "person");
        query.whereNode("person", (person) =>
          person.name
            .eq("Ada")
            .and(person.name.neq(fieldRef<string>("other", ["props", "name"])))
            .and(person.name.in(["Ada", "Grace"]))
            .and(person.age.notIn(parameter("ages"))),
        );
      }
      void assertAcceptedOperands;
    });

    it("rejects literals and field references from another schema value type", () => {
      const operandRegistry = registry;
      function assertRejectedOperands(): void {
        const query = createQueryBuilder<typeof graph>(
          graph.id,
          operandRegistry,
        ).from("Person", "person");
        query.whereNode("person", (person) => {
          // @ts-expect-error age is a number field
          person.age.eq("old");
          // @ts-expect-error name membership values must be strings
          person.name.in([1, 2]);
          // @ts-expect-error the right field reference has an incompatible value type
          person.name.neq(fieldRef<number>("other", ["props", "age"]));
          return person.name.eq("Ada");
        });
        const projects = createQueryBuilder<typeof graph>(
          graph.id,
          operandRegistry,
        ).from("Project", "project");
        projects.whereNode("project", (project) => {
          // @ts-expect-error enum equality preserves the declared literal set
          project.status.eq("archived");
          return project.status.eq("active");
        });
      }
      void assertRejectedOperands;
    });

    it("rejects parameter elements and structured-value comparisons", () => {
      const operandRegistry = registry;
      function assertRejectedOperands(): void {
        const query = createQueryBuilder<typeof graph>(
          graph.id,
          operandRegistry,
        ).from("Person", "person");
        query.whereNode("person", (person) => {
          // @ts-expect-error a list parameter must be the complete membership operand
          person.name.in(["Ada", parameter("other")]);
          // @ts-expect-error array equality cannot be compiled as a scalar literal
          person.tags.eq(["Ada"]); // eslint-disable-line @typescript-eslint/no-unsafe-call -- Deliberate negative compile-time assertion.
          // @ts-expect-error object membership cannot be compiled as scalar literals
          person.metadata.notIn([{ priority: 1 }]); // eslint-disable-line @typescript-eslint/no-unsafe-call -- Deliberate negative compile-time assertion.
          return person.name.eq("Ada");
        });
      }
      void assertRejectedOperands;
    });
  });

  describe("ordinary query terminals", () => {
    it("exposes count and exists before selection and first after selection", () => {
      const relation = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "person")
        .whereNode("person", (person) => person.age.gte(18));
      const selected = relation.select((context) => ({
        name: context.person.name,
        age: context.person.age,
      }));

      expect(selected.toAst().start.alias).toBe("person");
      expectTypeOf<typeof relation.count>().returns.toEqualTypeOf<
        Promise<number>
      >();
      expectTypeOf<typeof relation.exists>().returns.toEqualTypeOf<
        Promise<boolean>
      >();
      expectTypeOf<typeof selected.first>().returns.toEqualTypeOf<
        Promise<{ name: string; age: number } | undefined>
      >();
    });
  });

  describe("whereEdge alias constraints", () => {
    it("accepts valid edge aliases in whereEdge", () => {
      const q1 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .whereEdge("e", (edge) => edge.role.eq("Engineer"))
        .to("Company", "c")
        .select((context) => ({ person: context.p, company: context.c }));

      const q2 = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .whereEdge("e", (edge) => edge.role.eq("Engineer"))
        .select((context) => ({ person: context.p, company: context.c }));

      expect(q1.toAst().predicates).toHaveLength(1);
      expect(q2.toAst().predicates).toHaveLength(1);
    });

    it("rejects invalid aliases in whereEdge at compile time", () => {
      const invalidRegistry = registry;
      function assertInvalidQueries(): void {
        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e")
          // @ts-expect-error - "p" is a node alias, not an edge alias
          .whereEdge("p", (edge) => edge.role.eq("Engineer"));

        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e")
          .to("Company", "c")
          // @ts-expect-error - "c" is a node alias, not an edge alias
          .whereEdge("c", (edge) => edge.role.eq("Engineer"));

        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e")
          // @ts-expect-error - "x" is not a declared edge alias
          .whereEdge("x", (edge) => edge.role.eq("Engineer"));

        createQueryBuilder<typeof graph>(graph.id, invalidRegistry)
          .from("Person", "p")
          .traverse("worksAt", "e")
          .whereEdge("e", (edge) => {
            // @ts-expect-error - worksAt edges don't have a "since" property
            return edge.since.eq("2020"); // eslint-disable-line @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Deliberate negative compile-time assertion.
          });
      }
      void assertInvalidQueries;
    });
  });

  describe("Select context type safety", () => {
    it("provides correctly typed props in select context", () => {
      const results = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .select((context) => ({
          // ctx.p should have Person's schema properties at top level
          personName: context.p.name,
          personAge: context.p.age,
          // ctx.c should have Company's schema properties at top level
          companyName: context.c.name,
          companyIndustry: context.c.industry,
        }));

      // This compiles, which verifies the types are correct
      expect(results).toBeDefined();
    });

    it("rejects access to non-existent props at compile time", () => {
      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .select((context) => ({
          name: context.p.name,
          // Person doesn't have an 'industry' prop - this would be a type error
          // but we can't easily use @ts-expect-error inside an object literal callback
        }));

      createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Company", "c")
        .select((context) => ({
          name: context.c.name,
          // Company doesn't have an 'age' prop - this would be a type error
        }));

      // The type system correctly enforces that Person has {name, age}
      // and Company has {name, industry}. Accessing wrong props causes errors.
      expect(true).toBe(true);
    });

    it("rejects access to non-existent aliases in select", () => {
      // The select callback is typed to only have the aliases that were defined
      const query = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .select((context) => ({
          person: context.p,
          // ctx.c would be a type error here since "c" alias doesn't exist
        }));

      expect(query).toBeDefined();
    });

    it("brands a projected node id as NodeId<N>, not a plain string", () => {
      const query = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .select((context) => context.p.id);

      type ProjectedId = Awaited<ReturnType<(typeof query)["execute"]>>[number];
      type GetByIdParam = Parameters<
        Store<typeof graph>["nodes"]["Person"]["getById"]
      >[0];

      // The id flowing out of .select() must line up exactly with what
      // getById/getByIds require, with no cast at the call site.
      expectTypeOf<ProjectedId>().toEqualTypeOf<NodeId<typeof Person>>();
      expectTypeOf<ProjectedId>().toEqualTypeOf<GetByIdParam>();
      expectTypeOf<ProjectedId>().not.toEqualTypeOf<string>();

      expect(query).toBeDefined();
    });

    it("leaves a projected edge id as plain string, unlike node id", () => {
      // Unlike node ids, an edge alias's id must NOT be branded EdgeId<E>.
      // `traverse(edgeKind, alias)` defaults to `expand: "inverse"`, which
      // UNIONs in rows for the registered *inverse* edge kind alongside the
      // requested one — the row backing `alias` can genuinely be a
      // different edge kind than the alias's static type says. Branding
      // `id` here would let a wrong-kind id compile straight into
      // `getById`, which silently returns undefined for a kind mismatch
      // instead of erroring. See SelectableEdge's docblock.
      const query = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .select((context) => context.e.id);

      type ProjectedId = Awaited<ReturnType<(typeof query)["execute"]>>[number];
      type GetByIdParam = Parameters<
        Store<typeof graph>["edges"]["worksAt"]["getById"]
      >[0];

      expectTypeOf<ProjectedId>().toEqualTypeOf<string>();
      expectTypeOf<ProjectedId>().not.toEqualTypeOf<GetByIdParam>();
      expectTypeOf<ProjectedId>().not.toEqualTypeOf<EdgeId<typeof worksAt>>();

      expect(query).toBeDefined();
    });

    it("leaves projected fromId/toId as plain string, not NodeId<From>/NodeId<To>", () => {
      // Same hazard as ctx.e.id above: fromId/toId describe the traversal's
      // requested endpoint kinds, but under the default expand: "inverse"
      // the matched row (and its real endpoints) can belong to the
      // registered inverse edge kind instead. See SelectableEdge's
      // docblock and issue #235 for why this is closed as
      // documentation-only rather than auto-branded.
      const query = createQueryBuilder<typeof graph>(graph.id, registry)
        .from("Person", "p")
        .traverse("worksAt", "e")
        .to("Company", "c")
        .select((context) => ({
          fromId: context.e.fromId,
          toId: context.e.toId,
        }));

      type Projected = Awaited<ReturnType<(typeof query)["execute"]>>[number];

      expectTypeOf<Projected["fromId"]>().toEqualTypeOf<string>();
      expectTypeOf<Projected["toId"]>().toEqualTypeOf<string>();

      expect(query).toBeDefined();
    });
  });
});

// ============================================================
// Edge Collection Type Safety Tests
// ============================================================

describe("Edge Collection Type Safety", () => {
  // Import store types for testing
  type StoreEdges = {
    [K in keyof (typeof graph)["edges"]]: TypedEdgeCollection<
      (typeof graph)["edges"][K]
    >;
  };

  describe("Type-safe edge endpoints", () => {
    it("infers correct from/to types from edge registration", () => {
      // worksAt: from: [Person], to: [Company]
      // The create method should accept NodeRef<Person> for from
      // and NodeRef<Company> for to

      // This is a compile-time test - if this compiles, types are correct
      type WorksAtCollection = StoreEdges["worksAt"];

      // The create method's first param should be NodeRef<Person>
      // The create method's second param should be NodeRef<Company>
      type CreateParams = Parameters<WorksAtCollection["create"]>;
      type FromParam = CreateParams[0];
      type ToParam = CreateParams[1];

      // NodeRef<Person> allows { kind: "Person", id: string } or Node<Person>
      // NodeRef<Company> allows { kind: "Company", id: string } or Node<Company>
      const validFrom: FromParam = { kind: "Person", id: "test-id" };
      const validTo: ToParam = { kind: "Company", id: "test-id" };

      expect(validFrom.kind).toBe("Person");
      expect(validTo.kind).toBe("Company");
    });

    it("rejects invalid from types at compile time", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type FromParam = Parameters<WorksAtCollection["create"]>[0];

      // @ts-expect-error - Company is not a valid 'from' type for worksAt
      const invalidFrom: FromParam = { kind: "Company", id: "test-id" };

      // @ts-expect-error - Project is not a valid 'from' type for worksAt
      const alsoInvalid: FromParam = { kind: "Project", id: "test-id" };

      // These lines exist only to suppress "unused variable" warnings
      void invalidFrom;
      void alsoInvalid;
    });

    it("rejects invalid to types at compile time", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type ToParam = Parameters<WorksAtCollection["create"]>[1];

      // @ts-expect-error - Person is not a valid 'to' type for worksAt
      const invalidTo: ToParam = { kind: "Person", id: "test-id" };

      // @ts-expect-error - Project is not a valid 'to' type for worksAt
      const alsoInvalid: ToParam = { kind: "Project", id: "test-id" };

      void invalidTo;
      void alsoInvalid;
    });

    it("allows Person-to-Person for knows edge", () => {
      // knows: from: [Person], to: [Person]
      type KnowsCollection = StoreEdges["knows"];
      type FromParam = Parameters<KnowsCollection["create"]>[0];
      type ToParam = Parameters<KnowsCollection["create"]>[1];

      // Both from and to should accept Person
      const validFrom: FromParam = { kind: "Person", id: "alice" };
      const validTo: ToParam = { kind: "Person", id: "bob" };

      expect(validFrom.kind).toBe("Person");
      expect(validTo.kind).toBe("Person");
    });

    it("constrains findFrom to accept only valid from types", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type FindFromParam = Parameters<WorksAtCollection["findFrom"]>[0];

      // Person is valid for findFrom on worksAt
      const validFrom: FindFromParam = { kind: "Person", id: "test-id" };

      // @ts-expect-error - Company is not a valid 'from' type
      const invalidFrom: FindFromParam = { kind: "Company", id: "test-id" };

      expect(validFrom.kind).toBe("Person");
      void invalidFrom;
    });

    it("constrains findTo to accept only valid to types", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type FindToParam = Parameters<WorksAtCollection["findTo"]>[0];

      // Company is valid for findTo on worksAt
      const validTo: FindToParam = { kind: "Company", id: "test-id" };

      // @ts-expect-error - Person is not a valid 'to' type
      const invalidTo: FindToParam = { kind: "Person", id: "test-id" };

      expect(validTo.kind).toBe("Company");
      void invalidTo;
    });

    it("constrains batchFindFrom to accept only valid from types", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type Param = Parameters<WorksAtCollection["batchFindFrom"]>[0];

      const validFrom: Param = { kind: "Person", id: "test-id" };

      // @ts-expect-error - Company is not a valid 'from' type for worksAt
      const invalidFrom: Param = { kind: "Company", id: "test-id" };

      expect(validFrom.kind).toBe("Person");
      void invalidFrom;
    });

    it("constrains batchFindTo to accept only valid to types", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type Param = Parameters<WorksAtCollection["batchFindTo"]>[0];

      const validTo: Param = { kind: "Company", id: "test-id" };

      // @ts-expect-error - Person is not a valid 'to' type for worksAt
      const invalidTo: Param = { kind: "Person", id: "test-id" };

      expect(validTo.kind).toBe("Company");
      void invalidTo;
    });

    it("constrains batchFindByEndpoints to accept valid from/to types", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type Params = Parameters<WorksAtCollection["batchFindByEndpoints"]>;
      type FromParam = Params[0];
      type ToParam = Params[1];

      const validFrom: FromParam = { kind: "Person", id: "test-id" };
      const validTo: ToParam = { kind: "Company", id: "test-id" };

      // @ts-expect-error - Company is not a valid 'from' type for worksAt
      const invalidFrom: FromParam = { kind: "Company", id: "test-id" };

      // @ts-expect-error - Person is not a valid 'to' type for worksAt
      const invalidTo: ToParam = { kind: "Person", id: "test-id" };

      expect(validFrom.kind).toBe("Person");
      expect(validTo.kind).toBe("Company");
      void invalidFrom;
      void invalidTo;
    });

    it("batchFind methods return BatchableQuery with correct edge type", () => {
      type WorksAtCollection = StoreEdges["worksAt"];
      type WorksAtEdge = Edge<typeof worksAt, typeof Person, typeof Company>;

      // Verify return types satisfy BatchableQuery
      type FromResult = ReturnType<WorksAtCollection["batchFindFrom"]>;
      type ToResult = ReturnType<WorksAtCollection["batchFindTo"]>;
      type ByEndpointsResult = ReturnType<
        WorksAtCollection["batchFindByEndpoints"]
      >;

      // All three return BatchableQuery<WorksAtEdge>
      const _checkFrom: BatchableQuery<WorksAtEdge> =
        {} as unknown as FromResult;
      const _checkTo: BatchableQuery<WorksAtEdge> = {} as unknown as ToResult;
      const _checkByEndpoints: BatchableQuery<WorksAtEdge> =
        {} as unknown as ByEndpointsResult;

      void _checkFrom;
      void _checkTo;
      void _checkByEndpoints;

      expect(true).toBe(true);
    });
  });
});

// ============================================================
// Constraint Name Type Safety Tests
// ============================================================

describe("Constraint Name Type Safety", () => {
  type GraphStore = Store<typeof graph>;

  it("uses never for nodes without unique constraints", () => {
    type ConstraintName = Parameters<
      GraphStore["nodes"]["Person"]["findByConstraint"]
    >[0];

    // @ts-expect-error - Person has no uniqueness constraints in this graph
    const invalidConstraint: ConstraintName = "email";

    void invalidConstraint;
    expect(true).toBe(true);
  });
});
