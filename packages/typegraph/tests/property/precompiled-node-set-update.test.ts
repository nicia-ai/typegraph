/**
 * The precompiled uniqueness claim, uniqueness probe and compare-and-set
 * render each statement shape once. The portable builders they stand in for
 * are the oracle: for any parameters, both must send the same text and the
 * same parameters in the same order.
 */
import { isDeepStrictEqual } from "node:util";

import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  buildCompareAndSetRead,
  buildUpdateNodeSet,
  nodeSetUpdateFragmentsFor,
} from "../../src/backend/drizzle/operations/nodes";
import {
  createPrecompiledCompareAndSetRead,
  createPrecompiledNodeSetUpdate,
} from "../../src/backend/drizzle/operations/precompiled-node-set-update";
import { createPrecompiledUniques } from "../../src/backend/drizzle/operations/precompiled-unique";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import {
  buildCheckUnique,
  buildInsertUnique,
} from "../../src/backend/drizzle/operations/uniques";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import type {
  CompareAndSetNodeParams,
  InsertUniqueParams,
  NodePropertyExpectation,
  UpdateNodeSetParams,
} from "../../src/backend/types";
import {
  createSqlTemplate,
  type RenderedSql,
  sql as portableSql,
} from "../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../src/query/sql-intent";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "./run-budget";

const NAMES = { nodes: 'nodes_"?β', uniques: "uniques_$1_雪" };
const SETUPS = [
  {
    dialect: "sqlite",
    tables: createSqliteTables(NAMES) as Tables,
    compile: (query: SQL): RenderedSql =>
      new SQLiteSyncDialect().sqlToQuery(query),
  },
  {
    dialect: "postgres",
    tables: createPostgresTables(NAMES) as Tables,
    compile: (query: SQL): RenderedSql => new PgDialect().sqlToQuery(query),
  },
] as const;
type Setup = (typeof SETUPS)[number];
type Compile = Setup["compile"];

const textArb = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 12 }),
  fc.constantFrom("", "?", "$1", "'\"", "0", "🦊"),
);
// Few names, so calls repeat a shape with other values.
const propertyArb = fc.constantFrom("a", "b", "$1", "'\"?", "a.b", "雪");
const scalarArb = fc.oneof(
  textArb,
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.boolean(),
  // eslint-disable-next-line unicorn/no-null -- a JSON null expectation
  fc.constant(null),
);
const expectationArb: fc.Arbitrary<NodePropertyExpectation> = fc.oneof(
  scalarArb.map((value) => ({ kind: "value" as const, value })),
  fc.constant({ kind: "absent" as const }),
);

// The candidate query the Store sends is a bound template; a direct port
// caller may write any fragment, with values no driver binds as themselves.
const candidateTemplate = createSqlTemplate<string>(
  (slot) =>
    portableSql`SELECT id AS n_id FROM nodes WHERE kind = ${"K"} AND id = ${slot((id) => id)} AND deleted_at IS NULL`,
);
const candidateIdsArb = fc.oneof(
  textArb.map((id) => candidateTemplate.bind(id)),
  fc
    .array(fc.oneof(textArb, fc.integer(), fc.boolean()), {
      minLength: 1,
      maxLength: 3,
    })
    .map(
      (ids) =>
        portableSql`SELECT id AS n_id FROM nodes WHERE id IN (${portableSql.join(
          ids.map((id) => portableSql`${id}`),
          portableSql`, `,
        )})`,
    ),
);

const setUpdateArb = fc
  .record({
    graphId: textArb,
    kind: textArb,
    patch: fc.dictionary(
      propertyArb,
      fc.oneof(scalarArb, fc.constantFrom([1, "x"], { deep: { n: 1 } })),
      { maxKeys: 4 },
    ),
    unsetProperties: fc.uniqueArray(propertyArb, { maxLength: 2 }),
    expected: fc.dictionary(propertyArb, expectationArb, { maxKeys: 3 }),
    candidateIds: candidateIdsArb.map((query) => asCompiledRowsSql(query)),
    candidateIdColumn: fc.constantFrom("n_id", "n_id_2"),
    compareAndSet: fc.boolean(),
  })
  .map(
    ({
      compareAndSet,
      expected,
      ...common
    }): CompareAndSetNodeParams | UpdateNodeSetParams =>
      compareAndSet ?
        { ...common, operation: "compareAndSet", expected }
      : { ...common, operation: "updateWhere" },
  );

const claimArb: fc.Arbitrary<InsertUniqueParams> = fc.record({
  graphId: textArb,
  nodeKind: textArb,
  constraintName: textArb,
  key: textArb,
  nodeId: textArb,
  concreteKind: textArb,
});

const inputsArb = fc.record({
  claim: claimArb,
  includeDeleted: fc.constantFrom(true, false, undefined),
  setUpdate: setUpdateArb,
  timestamp: textArb,
});
type Inputs =
  typeof inputsArb extends fc.Arbitrary<infer Value> ? Value : never;
type Builders = (inputs: Inputs) => readonly SQL[];

/** The read of the generated set update, as a compare-and-set. */
function readOf({ setUpdate }: Inputs): CompareAndSetNodeParams {
  return setUpdate.operation === "compareAndSet" ?
      setUpdate
    : { ...setUpdate, operation: "compareAndSet", expected: {} };
}

function fenceOf({ claim, timestamp }: Inputs) {
  return { graphId: claim.graphId, expectedVersion: timestamp.length };
}

function probeOf({ claim, includeDeleted }: Inputs) {
  const { graphId, nodeKind, constraintName, key } = claim;
  return {
    graphId,
    nodeKind,
    constraintName,
    key,
    ...(includeDeleted === undefined ? {} : { includeDeleted }),
  };
}

function precompiled({ tables, dialect }: Setup, compile: Compile): Builders {
  const uniques = createPrecompiledUniques(tables, dialect, compile);
  const setUpdate = createPrecompiledNodeSetUpdate(tables, dialect, compile);
  const read = createPrecompiledCompareAndSetRead(tables, dialect, compile);
  return (inputs) => [
    uniques.buildInsertUnique(inputs.claim),
    uniques.buildCheckUnique(probeOf(inputs)),
    setUpdate(inputs.setUpdate, inputs.timestamp),
    read(readOf(inputs), fenceOf(inputs)),
  ];
}

function portable({ tables, dialect }: Setup): Builders {
  return (inputs) => [
    buildInsertUnique(tables, dialect, inputs.claim),
    buildCheckUnique(tables, probeOf(inputs)),
    buildUpdateNodeSet(tables, dialect, inputs.setUpdate, inputs.timestamp),
    buildCompareAndSetRead(
      tables,
      dialect,
      readOf(inputs),
      nodeSetUpdateFragmentsFor(tables, dialect, readOf(inputs)),
      fenceOf(inputs),
    ),
  ];
}

function value(scalar: number): NodePropertyExpectation {
  return { kind: "value", value: scalar };
}

function compareAndSet(
  id: string,
  patch: CompareAndSetNodeParams["patch"],
  expected: CompareAndSetNodeParams["expected"],
): CompareAndSetNodeParams {
  return {
    operation: "compareAndSet",
    graphId: "graph",
    kind: "Person",
    candidateIds: asCompiledRowsSql(candidateTemplate.bind(id)),
    candidateIdColumn: "n_id",
    patch,
    expected,
  };
}

describe.each(SETUPS)(
  "precompiled $dialect claims and set updates",
  (setup) => {
    const { compile, dialect, tables } = setup;

    it("sends what the portable builders send, for every shape and value", () => {
      const cached = precompiled(setup, compile);
      fc.assert(
        fc.property(inputsArb, (inputs) => {
          const expected = portable(setup)(inputs);
          for (const [index, query] of cached(inputs).entries()) {
            const oracle = requireDefined(expected[index]);
            expect(compile(query)).toEqual(compile(oracle));
            // Composition leaves the template and rebuilds the bound statement.
            expect(compile(sql`${query} -- ${1}`)).toEqual(
              compile(sql`${oracle} -- ${1}`),
            );
          }
        }),
        { numRuns: propertyRuns({ ci: 500, local: 300 }) },
      );
    });

    it("renders one compare-and-set shape once, and a new shape again", () => {
      let compilations = 0;
      const build = createPrecompiledNodeSetUpdate(tables, dialect, (query) => {
        compilations += 1;
        return compile(query);
      });
      build(compareAndSet("a", { plan: "x" }, { step: value(1) }), "t1");
      build(compareAndSet("b", { plan: "y" }, { step: value(2) }), "t2");
      expect(compilations).toBe(1);
      const shapes = [
        compareAndSet("a", { other: "x" }, { step: value(1) }),
        compareAndSet("a", { plan: "x" }, { other: value(1) }),
        compareAndSet("a", { plan: "x" }, { step: { kind: "absent" } }),
        compareAndSet("a", { plan: "x" }, {}),
      ];
      for (const params of shapes) {
        expect(compile(build(params, "t"))).toEqual(
          compile(buildUpdateNodeSet(tables, dialect, params, "t")),
        );
      }
    });

    it("reports a template with a missing guard or swapped slots", () => {
      const mutants: Readonly<Record<string, Compile>> = {
        droppedTombstoneGuard: (query) => {
          const rendered = compile(query);
          return {
            ...rendered,
            sql: rendered.sql.replaceAll(/ IS (NOT )?NULL/g, ""),
          };
        },
        swappedSlots: (query) => {
          const rendered = compile(query);
          const [first, second, ...rest] = rendered.params;
          return { ...rendered, params: [second, first, ...rest] };
        },
      };
      function disagreements(mutant: Compile): readonly boolean[] {
        const disagreed = [false, false, false, false];
        const cached = precompiled(setup, mutant);
        for (const inputs of fc.sample(inputsArb, { numRuns: 100, seed: 1 })) {
          const expected = portable(setup)(inputs);
          for (const [index, query] of cached(inputs).entries()) {
            disagreed[index] ||= !isDeepStrictEqual(
              compile(query),
              compile(requireDefined(expected[index])),
            );
          }
        }
        return disagreed;
      }
      expect(disagreements(compile)).toEqual([false, false, false, false]);
      for (const mutant of Object.values(mutants))
        expect(disagreements(mutant)).toEqual([true, true, true, true]);
    });
  },
);
