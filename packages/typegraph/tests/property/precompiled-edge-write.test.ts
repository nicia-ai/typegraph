/**
 * The precompiled edge writes render each statement shape once. The portable
 * builders they stand in for are the oracle: for any parameters, both must
 * send the same text and the same parameters in the same order.
 */
/* eslint-disable unicorn/no-null -- null is an explicit validity and expected-preimage state. */
import { isDeepStrictEqual } from "node:util";

import { type SQL, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { StatementCompiler } from "../../src/backend/drizzle/operations/bound-statement";
import {
  buildLockEdgeClaimGuarded,
  edgeClaimValues,
} from "../../src/backend/drizzle/operations/edge-claims";
import {
  buildDeleteEdge,
  buildHardDeleteEdge,
  buildInsertEdge,
  buildInsertEdgeIfEndpointsLive,
  buildInsertEdgeIfEndpointsLiveWithSchemaFence,
  buildUpdateEdge,
  edgeInsertStoredValues,
  edgeUpdateShape,
  edgeUpdateValues,
  liveEndpointLockOrder,
} from "../../src/backend/drizzle/operations/edges";
import { createPrecompiledEdgeWrites } from "../../src/backend/drizzle/operations/precompiled-edge-write";
import type { Tables } from "../../src/backend/drizzle/operations/shared";
import { NODE_ROW_LOCK_CLAUSES } from "../../src/backend/drizzle/operations/strategy";
import { createPostgresTables } from "../../src/backend/drizzle/schema/postgres";
import { createSqliteTables } from "../../src/backend/drizzle/schema/sqlite";
import type {
  ClaimEdgeCardinalityParams,
  CompositionClaimScope,
  InsertEdgeParams,
  UpdateEdgeParams,
} from "../../src/backend/types";
import type { EdgeCardinalityAxisRef } from "../../src/store/claims/edge-claims";
import { propertyRuns } from "./run-budget";

const NAMES = { nodes: 'nodes_"?β', edges: "edges_$1_雪" };
const SETUPS = [
  {
    dialect: "sqlite",
    tables: createSqliteTables(NAMES) as Tables,
    compile: (query: SQL) => new SQLiteSyncDialect().sqlToQuery(query),
    schemaLock: () => sql.raw(""),
  },
  {
    dialect: "postgres",
    tables: createPostgresTables(NAMES) as Tables,
    compile: (query: SQL) => new PgDialect().sqlToQuery(query),
    schemaLock: () => sql.raw("FOR SHARE"),
  },
] as const;
type Setup = (typeof SETUPS)[number];

const textArb = fc.oneof(
  fc.string({ unit: "grapheme", maxLength: 12 }),
  fc.constantFrom("", "?", "$1", "'\"", "0", "🦊"),
);
const instantArb = fc.constantFrom(
  "2026-12-16T12:34:56.789Z",
  "2026-12-20T12:34:56.789Z",
);
const propsArb = fc.dictionary(textArb, fc.jsonValue(), { maxKeys: 4 });
const insertArb: fc.Arbitrary<InsertEdgeParams> = fc
  .tuple(
    fc.record({
      graphId: textArb,
      id: textArb,
      kind: textArb,
      fromKind: textArb,
      fromId: textArb,
      toKind: textArb,
      toId: textArb,
      props: propsArb,
    }),
    fc.record(
      {
        matchIdentity: fc.record({ name: textArb, key: textArb }),
        validFrom: fc.option(instantArb, { nil: null }),
        validTo: instantArb,
      },
      { requiredKeys: [] },
    ),
  )
  .map(([required, optional]) => ({ ...required, ...optional }));
const updateArb = fc
  .tuple(
    fc.record({ graphId: textArb, id: textArb, props: propsArb }),
    fc.record(
      {
        kind: textArb,
        fromKind: textArb,
        fromId: textArb,
        toKind: textArb,
        toId: textArb,
        validFrom: fc.option(instantArb, { nil: null }),
        validTo: instantArb,
        clearValidTo: fc.boolean(),
        clearDeleted: fc.boolean(),
        expectedValidFrom: fc.option(instantArb, { nil: null }),
        expectedValidTo: fc.option(instantArb, { nil: null }),
      },
      { requiredKeys: [] },
    ),
  )
  .map(
    ([required, optional]) =>
      ({ ...required, ...optional }) as UpdateEdgeParams,
  );
const axisArb: fc.Arbitrary<EdgeCardinalityAxisRef> = fc.constantFrom(
  { direction: "source", cardinality: "one" },
  { direction: "source", cardinality: "unique" },
  { direction: "source", cardinality: "oneActive" },
  { direction: "target", cardinality: "one" },
  { direction: "target", cardinality: "oneActive" },
);
// A composition scope belongs to an endpoint axis: it names the part's side.
const scopeArb: fc.Arbitrary<CompositionClaimScope> = fc.record({
  kind: fc.constant("composition" as const),
  holders: fc.array(
    fc.record({
      edgeKind: textArb,
      partSide: fc.constantFrom("from" as const, "to" as const),
    }),
    { minLength: 1, maxLength: 3 },
  ),
});
const claimAxisArb = fc
  .tuple(axisArb, fc.option(scopeArb, { nil: undefined }))
  .map(([axis, scope]) =>
    scope === undefined || axis.cardinality === "unique" ?
      axis
    : { ...axis, scope },
  );
const callArb = fc.record({
  insert: insertArb,
  claimAxis: claimAxisArb,
  update: updateArb,
  timestamp: instantArb,
  fence: fc.record({ graphId: textArb, expectedVersion: fc.nat() }),
});
type Call = typeof callArb extends fc.Arbitrary<infer Value> ? Value : never;

/** Every precompiled statement beside the portable one, for one call. */
function statementPairs(
  setup: Setup,
  cached: ReturnType<typeof createPrecompiledEdgeWrites>,
  { insert, claimAxis, update, timestamp, fence }: Call,
): Readonly<Record<string, readonly [SQL, SQL]>> {
  const { tables, dialect } = setup;
  const lock = NODE_ROW_LOCK_CLAUSES[dialect].edgeEndpoint;
  const values = edgeInsertStoredValues(insert, timestamp);
  const order = liveEndpointLockOrder(insert);
  const claim: ClaimEdgeCardinalityParams = {
    ...claimAxis,
    graphId: insert.graphId,
    edgeId: insert.id,
    edgeKind: insert.kind,
    fromKind: insert.fromKind,
    fromId: insert.fromId,
    toKind: insert.toKind,
    toId: insert.toId,
  };
  const target = { graphId: update.graphId, id: update.id, kind: update.kind };
  return {
    insert: [
      cached.buildInsertEdge(insert, timestamp),
      buildInsertEdge(tables, values),
    ],
    insertLive: [
      cached.buildInsertEdgeIfEndpointsLive(insert, timestamp, lock),
      buildInsertEdgeIfEndpointsLive(tables, values, lock(order)),
    ],
    insertLiveFenced: [
      cached.buildInsertEdgeIfEndpointsLiveWithSchemaFence(
        insert,
        timestamp,
        fence,
        setup.schemaLock(),
        lock,
      ),
      buildInsertEdgeIfEndpointsLiveWithSchemaFence(
        tables,
        values,
        fence,
        setup.schemaLock(),
        lock(order),
      ),
    ],
    claim: [
      cached.buildLockEdgeClaimGuarded(claim, timestamp),
      buildLockEdgeClaimGuarded(
        tables,
        claim,
        edgeClaimValues(claim, timestamp),
      ),
    ],
    update: [
      cached.buildUpdateEdge(update, timestamp),
      buildUpdateEdge(
        tables,
        edgeUpdateValues(update, timestamp),
        edgeUpdateShape(update),
      ),
    ],
    delete: [
      cached.buildDeleteEdge(update, timestamp),
      buildDeleteEdge(tables, target, timestamp),
    ],
    hardDelete: [
      cached.buildHardDeleteEdge(update),
      buildHardDeleteEdge(tables, target),
    ],
  };
}

/** The first statement whose cached and fresh renderings differ. */
function firstDivergence(
  setup: Setup,
  cached: ReturnType<typeof createPrecompiledEdgeWrites>,
  call: Call,
): string | undefined {
  for (const [name, [fast, slow]] of Object.entries(
    statementPairs(setup, cached, call),
  )) {
    if (!isDeepStrictEqual(setup.compile(fast), setup.compile(slow)))
      return name;
  }
  return undefined;
}

function precompiledFor(
  setup: Setup,
  compile: StatementCompiler = setup.compile,
): ReturnType<typeof createPrecompiledEdgeWrites> {
  return createPrecompiledEdgeWrites(
    setup.tables,
    compile,
    NODE_ROW_LOCK_CLAUSES[setup.dialect].edgeEndpoint,
  );
}

describe("precompiled edge writes", () => {
  it.each(SETUPS)(
    "$dialect sends what the portable builders send, for any sequence of calls",
    (setup) => {
      fc.assert(
        fc.property(
          fc.array(callArb, { minLength: 1, maxLength: 8 }),
          (calls) => {
            const cached = precompiledFor(setup);
            for (const call of calls)
              expect(firstDivergence(setup, cached, call)).toBeUndefined();
          },
        ),
        { numRuns: propertyRuns({ ci: 200, local: 100 }) },
      );
    },
  );

  it.each(SETUPS)(
    "$dialect renders a repeated shape once, whatever its values",
    (setup) => {
      let renders = 0;
      const cached = precompiledFor(setup, (query) => {
        renders += 1;
        return setup.compile(query);
      });
      const insert = {
        graphId: "g",
        kind: "knows",
        fromKind: "Person",
        fromId: "a",
        toKind: "Person",
        toId: "b",
        props: {},
      };
      for (const id of ["1", "2", "3"])
        cached.buildInsertEdgeIfEndpointsLive(
          { ...insert, id, props: { id } },
          "2026-12-16T12:34:56.789Z",
          NODE_ROW_LOCK_CLAUSES[setup.dialect].edgeEndpoint,
        );
      expect(renders).toBe(1);
    },
  );

  // The oracle's own mutation check: a template that binds one value from the
  // wrong input.
  it("reports a template that binds two values the wrong way round", () => {
    const setup = SETUPS[0];
    const cached = precompiledFor(setup, (query) => {
      const { params, ...text } = setup.compile(query);
      const [first, second, ...rest] = params;
      return { ...text, params: [second, first, ...rest] };
    });
    const call: Call = {
      insert: {
        graphId: "g",
        id: "e",
        kind: "knows",
        fromKind: "Person",
        fromId: "a",
        toKind: "Person",
        toId: "b",
        props: {},
      },
      claimAxis: { direction: "source", cardinality: "one" },
      update: { graphId: "g", id: "e", props: {} },
      timestamp: "2026-12-16T12:34:56.789Z",
      fence: { graphId: "g", expectedVersion: 1 },
    };
    expect(firstDivergence(setup, cached, call)).toBe("insert");
  });

  it("builds the statement for the call when it is given another lock", () => {
    const setup = SETUPS[1];
    const cached = precompiledFor(setup);
    const insert = {
      graphId: "g",
      id: "e",
      kind: "knows",
      fromKind: "Person",
      fromId: "a",
      toKind: "Person",
      toId: "b",
      props: {},
    };
    const { sql: text } = setup.compile(
      cached.buildInsertEdgeIfEndpointsLive(
        insert,
        "2026-12-16T12:34:56.789Z",
        () => sql.raw("FOR SHARE SKIP LOCKED"),
      ),
    );
    expect(text).toContain("FOR SHARE SKIP LOCKED");
  });
});
