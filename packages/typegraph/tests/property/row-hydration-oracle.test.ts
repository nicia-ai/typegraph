/**
 * Hydration spreads stored props straight onto an entity and compiles each
 * alias's column names once per statement. The mapping it replaced (rebuild
 * the props bag key by key, spell every column per row) is kept here verbatim
 * as the oracle, over well-formed rows, corrupt rows, and the value types
 * custom backends hand back.
 */
/* eslint-disable unicorn/no-null -- database rows carry null */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  normalizeRequiredRowTimestamp,
  normalizeRowTimestamp,
} from "../../src/backend/row-mappers";
import { type Traversal } from "../../src/query/ast";
import { mapResults } from "../../src/query/execution/result-mapper";
import {
  containsSelectableAliasObject,
  SELECTABLE_ALIAS_MARKER,
} from "../../src/query/execution/selectable-alias";
import { mapSelectiveResults } from "../../src/query/execution/selective-result-mapper";
import {
  type EdgeRow,
  type NodeRow,
  rowToEdge,
  rowToNode,
} from "../../src/store/row-mappers";
import { propertyRuns } from "./run-budget";

type Bag = Record<string, unknown>;
type Row = Readonly<Bag>;

function oracleKeep(props: Bag, reserved: readonly string[]): Bag {
  const kept = Object.create(null) as Bag;
  for (const [key, value] of Object.entries(props)) {
    if (!reserved.includes(key)) kept[key] = value;
  }
  return kept;
}

function parsed(props: unknown): Bag {
  return (typeof props === "string" ? JSON.parse(props) : props) as Bag;
}

const NODE_RESERVED = ["id", "kind", "meta"];
const EDGE_RESERVED = [
  ...NODE_RESERVED,
  "fromKind",
  "fromId",
  "toKind",
  "toId",
];

function oracleStoreMeta(row: Row): Bag {
  return {
    validFrom: row["valid_from"] ?? undefined,
    validTo: row["valid_to"] ?? undefined,
    createdAt: row["created_at"],
    updatedAt: row["updated_at"],
    deletedAt: row["deleted_at"] ?? undefined,
  };
}

function oracleStoreNode(row: Row): unknown {
  const props = oracleKeep(parsed(row["props"]), NODE_RESERVED);
  return {
    kind: row["kind"],
    id: row["id"],
    meta: { version: row["version"], ...oracleStoreMeta(row) },
    ...props,
  };
}

function oracleStoreEdge(row: Row): unknown {
  const props = oracleKeep(parsed(row["props"]), EDGE_RESERVED);
  return {
    id: row["id"],
    kind: row["kind"],
    fromKind: row["from_kind"],
    fromId: row["from_id"],
    toKind: row["to_kind"],
    toId: row["to_id"],
    meta: oracleStoreMeta(row),
    ...props,
  };
}

function oracleQueryEntity(row: Row, alias: string, edge: boolean): unknown {
  const stored = row[`${alias}_props`];
  const rawProps =
    typeof stored === "string" ? parsed(stored) : ((stored ?? {}) as Bag);
  const time = (name: string) =>
    normalizeRowTimestamp(row[`${alias}_${name}`], `${alias}_${name}`);
  const required = (name: string) =>
    normalizeRequiredRowTimestamp(row[`${alias}_${name}`], `${alias}_${name}`);
  const meta = {
    ...(edge ? {} : { version: row[`${alias}_version`] }),
    validFrom: time("valid_from"),
    validTo: time("valid_to"),
    createdAt: required("created_at"),
    updatedAt: required("updated_at"),
    deletedAt: time("deleted_at"),
  };
  return {
    id: row[`${alias}_id`],
    kind: row[`${alias}_kind`],
    ...(edge ?
      { fromId: row[`${alias}_from_id`], toId: row[`${alias}_to_id`] }
    : {}),
    meta,
    ...oracleKeep(
      rawProps,
      edge ? [...NODE_RESERVED, "fromId", "toId"] : NODE_RESERVED,
    ),
  };
}

function oracleContext(row: Row, traversal: Traversal): unknown {
  const { nodeAlias, edgeAlias, optional } = traversal;
  const absent = (alias: string) =>
    row[`${alias}_id`] === null || row[`${alias}_id`] === undefined;
  const context = Object.create(null) as Bag;
  context["p"] = oracleQueryEntity(row, "p", false);
  context[nodeAlias] =
    optional && absent(nodeAlias) ? undefined : (
      oracleQueryEntity(row, nodeAlias, false)
    );
  context[edgeAlias] =
    absent(edgeAlias) ? undefined : oracleQueryEntity(row, edgeAlias, true);
  return { ...context };
}

/** Everything a caller can observe of a plain value, prototypes and key order included. */
function observe(value: unknown): unknown {
  if (value instanceof Date) return ["date", value.getTime()];
  if (typeof value !== "object" || value === null) return value;
  return {
    prototype:
      Object.getPrototypeOf(value) === Object.prototype ? "object"
      : Array.isArray(value) ? "array"
      : "other",
    entries: Reflect.ownKeys(value).map((key) => [
      key,
      observe((value as Record<PropertyKey, unknown>)[key]),
    ]),
  };
}

function outcome(run: () => unknown): unknown {
  try {
    return { value: observe(run()) };
  } catch (error) {
    const { name, message } = error as Error;
    return { name, message };
  }
}

const canonicalArb = fc
  .date({
    min: new Date("0000-01-01T00:00:00.000Z"),
    max: new Date("9999-12-31T23:59:59.999Z"),
    noInvalidDate: true,
  })
  .map((date) => date.toISOString());
const timestampArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 6, arbitrary: canonicalArb },
  { weight: 2, arbitrary: fc.constant(null) },
  {
    weight: 2,
    arbitrary: fc.constantFrom<unknown>(
      undefined,
      new Date(0),
      new Date(Number.NaN),
      "2026-06-25 12:00:00",
      "2026-06-25 12:00:00+02",
      "2026-02-30T00:00:00.000Z",
      "not a time",
      7,
      7n,
    ),
  },
);
const keyArb = fc.oneof(
  fc.string({ maxLength: 6 }),
  fc.constantFrom(
    ...EDGE_RESERVED,
    "__proto__",
    "constructor",
    "toString",
    "then",
    "0",
    "10",
  ),
);
const bagArb: fc.Arbitrary<Bag> = fc
  .array(fc.tuple(keyArb, fc.jsonValue({ maxDepth: 2 })), { maxLength: 6 })
  // `fromEntries` defines own keys, `__proto__` among them, as JSON.parse does.
  .map((entries) => Object.fromEntries(entries));
const propsArb: fc.Arbitrary<unknown> = fc.oneof(
  { weight: 5, arbitrary: bagArb.map((bag) => JSON.stringify(bag)) },
  { weight: 3, arbitrary: bagArb },
  {
    weight: 2,
    arbitrary: fc.constantFrom<unknown>(
      "null",
      "[1,2]",
      '"text"',
      "5",
      "{broken",
      { [Symbol("driver")]: 1, name: "n" },
      { count: 1n, at: new Date(0) },
    ),
  },
);

const rowArb = fc.record({
  graph_id: fc.constant("g"),
  id: fc.oneof(fc.string({ maxLength: 4 }), fc.constant(null)),
  kind: fc.constantFrom("Person", "knows"),
  props: propsArb,
  version: fc.constantFrom<unknown>(1, "1", 1n),
  valid_from: timestampArb,
  valid_to: timestampArb,
  created_at: timestampArb,
  updated_at: timestampArb,
  deleted_at: timestampArb,
  from_kind: fc.constant("Person"),
  from_id: fc.string({ maxLength: 4 }),
  to_kind: fc.constant("Person"),
  to_id: fc.string({ maxLength: 4 }),
});

function projected(rows: Readonly<Record<string, Row>>): Bag {
  return Object.fromEntries(
    Object.entries(rows).flatMap(([alias, row]) =>
      Object.entries(row).map(([column, value]) => [
        `${alias}_${column}`,
        value,
      ]),
    ),
  );
}

const queryArb = fc
  .tuple(
    rowArb,
    rowArb,
    rowArb,
    fc.boolean(),
    fc.constantFrom("f", "__proto__", "constructor"),
  )
  .map(([start, node, edge, optional, nodeAlias]) => ({
    row: projected({ p: start, [nodeAlias]: node, e: edge }),
    traversal: { nodeAlias, edgeAlias: "e", optional } as unknown as Traversal,
  }));

function entityWithoutProps(row: Row): Bag {
  return {
    kind: row["kind"],
    id: row["id"],
    meta: { version: row["version"], ...oracleStoreMeta(row) },
  };
}

describe("row hydration", () => {
  it("maps store rows exactly as the key-by-key mapping did", () => {
    fc.assert(
      fc.property(rowArb, (row) => {
        expect(outcome(() => rowToNode(row as unknown as NodeRow))).toEqual(
          outcome(() => oracleStoreNode(row)),
        );
        expect(outcome(() => rowToEdge(row as unknown as EdgeRow))).toEqual(
          outcome(() => oracleStoreEdge(row)),
        );
      }),
      { numRuns: propertyRuns({ ci: 2000, local: 1000 }) },
    );
  });

  it("maps query rows exactly as the per-row column mapping did", () => {
    fc.assert(
      fc.property(queryArb, ({ row, traversal }) => {
        expect(
          outcome(() => mapResults([row], "p", [traversal], (ctx) => ctx)[0]),
        ).toEqual(outcome(() => oracleContext(row, traversal)));
      }),
      { numRuns: propertyRuns({ ci: 2000, local: 1000 }) },
    );
  });

  it("projects selected fields as own entries of an ordinary guarded object", () => {
    const fieldsArb = fc.uniqueArray(
      keyArb.filter((key) => !EDGE_RESERVED.includes(key)),
      { maxLength: 6 },
    );
    fc.assert(
      fc.property(fieldsArb, fc.array(fc.jsonValue()), (names, values) => {
        const selected = names.map((field, index) => ({
          alias: "p",
          field,
          outputName: `p_c${index}`,
          isSystemField: false,
        }));
        const row = Object.fromEntries(
          selected.map(({ outputName }, index) => [outputName, values[index]]),
        );
        const expected = Object.fromEntries(
          names.map((field, index) => [field, values[index] ?? undefined]),
        );
        mapSelectiveResults(
          [row, row],
          { startAlias: "p", startKinds: [], traversals: [] } as never,
          selected,
          {
            getSharedFieldTypeInfo: () => {
              return;
            },
          } as never,
          (context) => {
            const alias = (context as Bag)["p"] as Bag;
            expect(observe(Object.fromEntries(Object.entries(alias)))).toEqual(
              observe(expected),
            );
            expect(Object.getPrototypeOf(alias)).toBe(Object.prototype);
            for (const field of names) {
              expect(alias[field]).toBe(
                values[names.indexOf(field)] ?? undefined,
              );
            }
            expect(() => alias["not projected"]).toThrow(
              "Smart select missing field: p.not projected",
            );
            return 1;
          },
        );
      }),
      { numRuns: propertyRuns({ ci: 1000, local: 500 }) },
    );
  });

  it("finds an alias object at any depth and stops at a cycle", () => {
    const alias = { [SELECTABLE_ALIAS_MARKER]: { alias: "p", kind: "node" } };
    const cycle: Bag = { list: [1, { deep: true }] };
    cycle["self"] = cycle;
    expect(containsSelectableAliasObject(cycle)).toBe(false);
    expect(containsSelectableAliasObject({ a: 1, b: null })).toBe(false);
    expect(containsSelectableAliasObject(alias)).toBe(true);
    expect(containsSelectableAliasObject([[{ nested: alias }]])).toBe(true);
    cycle["alias"] = alias;
    expect(containsSelectableAliasObject(cycle)).toBe(true);
  });

  it("leaves driver-owned props unchanged and never returns them", () => {
    const props = { name: "Ada", nested: { a: 1 } };
    const row = { id: "a", kind: "Person", props } as unknown as NodeRow;
    const first = rowToNode(row) as unknown as Bag;
    first["name"] = "changed";
    expect(props).toEqual({ name: "Ada", nested: { a: 1 } });
    expect((rowToNode(row) as unknown as Bag)["name"]).toBe("Ada");
  });

  it("reports a mapper that spreads a reserved key or assigns __proto__", () => {
    const mutants: Readonly<Record<string, (row: Row) => unknown>> = {
      // The fast path taken without asking whether a key must be dropped.
      spreadsReserved: (row) => ({
        ...entityWithoutProps(row),
        ...parsed(row["props"]),
      }),
      assignsProto: (row) => {
        const node = entityWithoutProps(row);
        const kept = oracleKeep(parsed(row["props"]), NODE_RESERVED);
        for (const key of Object.keys(kept)) node[key] = kept[key];
        return node;
      },
    };
    const undetected = Object.entries(mutants)
      .filter(([, mutant]) => {
        const result = fc.check(
          fc.property(rowArb, (row) => {
            expect(outcome(() => mutant(row))).toEqual(
              outcome(() => oracleStoreNode(row)),
            );
          }),
          { numRuns: 1000 },
        );
        return !result.failed;
      })
      .map(([name]) => name);
    expect(undetected).toEqual([]);
  });
});
