/**
 * A store upgraded onto this release keeps refusing the duplicates of every
 * uniqueness claim an earlier release wrote for a `Date`.
 *
 * Earlier releases keyed a create from the schema's output, where a `Date` at
 * a top-level unique field keys as its JSON-quoted ISO text whatever the
 * field's schema. A write now keys its stored rendering, where that `Date` is
 * plain ISO text; keyed from that text alone, a field whose schema the key
 * walk does not read as a date (`.overwrite()`, a transform to a `Date`,
 * `z.instanceof(Date)`, `z.custom<Date>()`) claimed the unquoted text, so a
 * second live row with identical props was written past the legacy claim.
 *
 * Each case seeds the row and the claim exactly as the earlier release wrote
 * them. The row's props are `JSON.parse(JSON.stringify(output))`, the JSON
 * that release's backends stored for the validated output. The claim key is
 * `mainUniqueFieldsKey` (`tests/helpers/main-claim-key-oracle.ts`, the key
 * derivation vendored from that release) applied to the same output, the
 * value that release's `draftNodeCreate` / `computeNodeUpdate` keyed. Then the
 * same create, and an update of another row to the same value, run on this
 * release and must be refused as duplicates, and a fresh create must claim
 * the key the earlier release would have claimed.
 *
 * `z.union([z.date(), z.string()])`, `z.any()` and `z.unknown()` are pinned
 * the same way. There the earlier release already disagreed with itself: a
 * create keyed the quoted text while a key re-derived from the stored row
 * reads it unquoted. This release reproduces the create's key exactly; the
 * disagreement is the claim repair work's to resolve.
 *
 * A value that is not a `Date` is stored and keyed exactly as the earlier
 * release stored and keyed it, through `JSON.stringify`'s own coercion: a
 * boxed `Number` through its `valueOf`, a boxed `String` through its
 * `toString`, an object through its `toJSON`. Those cases are seeded the same
 * way and must be refused, and a fresh create must store the earlier
 * release's JSON and claim its key.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  defineGraph,
  defineNode,
  type GraphBackend,
} from "../../../src";
import { computeUniqueKey } from "../../../src/constraints";
import { asBranchId, branch, merge } from "../../../src/graph-merge";
import { isErr, unwrap } from "../../../src/graph-merge/result";
import { exportGraph, importGraph } from "../../../src/interchange";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { expectObservation } from "../../helpers/known-defect";
import { mainUniqueFieldsKey } from "../../helpers/main-claim-key-oracle";
import { type IntegrationTestContext } from "./test-context";

const LEGACY = new Date("2024-01-02T03:04:05.678Z");
const OTHER = new Date("2024-05-06T07:08:09.012Z");
const FRESH = new Date("2024-09-10T11:12:13.141Z");
const CONSTRAINT = "upgrade_slot_at";
const KIND = "UpgradeSlot";

/**
 * A non-Date value whose JSON is its own coercion, built fresh per call (a
 * write may keep the value it was handed).
 */
type CoercedValue = Readonly<{ label: string; value: () => unknown }>;

/** Defines `method` on `target` as an own, non-enumerable function. */
function withOwnMethod<T extends object>(
  target: T,
  method: string,
  implementation: () => unknown,
): T {
  return Object.defineProperty(target, method, { value: implementation });
}

const COERCED_VALUES: readonly CoercedValue[] = [
  {
    label: "a boxed Number whose valueOf rounds",
    value: () =>
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
      withOwnMethod(new Number(12.345), "valueOf", () => 12.35),
  },
  {
    label: "a boxed String whose toString trims",
    value: () =>
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
      withOwnMethod(new String("hello "), "toString", () => "hello"),
  },
  {
    label: "a boxed Boolean with its own valueOf",
    value: () =>
      // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
      withOwnMethod(new Boolean(false), "valueOf", () => true),
  },
  {
    label: "an object with its own toJSON",
    value: () => ({ raw: "  ignored ", toJSON: () => ({ by: "toJSON" }) }),
  },
];

/** One date-bearing schema shape, and the `at` input for an instant. */
type Shape = Readonly<{
  label: string;
  schema: z.ZodType;
  input: (instant: Date) => unknown;
}>;

function asDate(instant: Date): Date {
  return new Date(instant);
}

function asText(instant: Date): string {
  return instant.toISOString();
}

/** Keyed as a date by the key walk: unchanged by the stored rendering. */
const UNCHANGED_SHAPES: readonly Shape[] = [
  { label: "z.date()", schema: z.date(), input: asDate },
  { label: "z.date().optional()", schema: z.date().optional(), input: asDate },
  {
    label: "z.date().refine()",
    schema: z.date().refine((date) => date instanceof Date),
    input: asDate,
  },
  {
    label: "z.lazy(() => z.date())",
    schema: z.lazy(() => z.date()),
    input: asDate,
  },
  {
    label: "z.preprocess(identity, z.date())",
    schema: z.preprocess((value) => value, z.date()),
    input: asDate,
  },
  {
    label: "z.union([z.date(), z.number()])",
    schema: z.union([z.date(), z.number()]),
    input: asDate,
  },
  {
    label: "a Date nested in an object",
    schema: z.object({ on: z.date(), note: z.string() }),
    input: (instant) => ({ on: asDate(instant), note: "n" }),
  },
  {
    label: "a Date nested in an array",
    schema: z.array(z.date()),
    input: (instant) => [asDate(instant)],
  },
];

/** The earlier release refused a duplicate of these consistently. */
const SELF_CONSISTENT_SHAPES: readonly Shape[] = [
  {
    label: "z.date().overwrite(fn)",
    schema: z.date().overwrite((date) => date),
    input: asDate,
  },
  {
    label: "z.string().transform(text => new Date(text))",
    schema: z.string().transform((text) => new Date(text)),
    input: asText,
  },
  { label: "z.instanceof(Date)", schema: z.instanceof(Date), input: asDate },
  {
    label: "z.custom<Date>()",
    schema: z.custom<Date>((value) => value instanceof Date),
    input: asDate,
  },
  {
    // The key walk chooses the branch by whether `d` holds a `Date`, so a
    // nested `Date` keyed as its stored text admits the literal branch too
    // and keys the fields in the overwrite's order rather than the shape's.
    label:
      "a union of objects whose Date branch's wrapper overwrite reorders it",
    schema: z.union([
      z
        .object({ b: z.string(), d: z.date() })
        .optional()
        .overwrite((value) =>
          value === undefined ? value : { d: value.d, b: value.b },
        ),
      z.object({ d: z.literal(LEGACY.toISOString()), b: z.string() }),
    ]),
    input: (instant) => ({ d: asDate(instant), b: "x" }),
  },
];

/** The earlier release keyed a create and a stored row differently. */
const SELF_DISAGREEING_SHAPES: readonly Shape[] = [
  {
    label: "z.union([z.date(), z.string()])",
    schema: z.union([z.date(), z.string()]),
    input: asDate,
  },
  { label: "z.any()", schema: z.any(), input: asDate },
  { label: "z.unknown()", schema: z.unknown(), input: asDate },
];

function buildGraph(id: string, shape: Shape) {
  const Slot = defineNode(KIND, {
    schema: z.object({ title: z.string(), at: shape.schema }),
  });
  return defineGraph({
    id,
    nodes: {
      [KIND]: {
        type: Slot,
        unique: [
          {
            name: CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
  });
}

/** The schema output a create of `props` validated, as the earlier release saw it. */
function createOutput(
  shape: Shape,
  props: Record<string, unknown>,
): Record<string, unknown> {
  return z.object({ title: z.string(), at: shape.schema }).parse(props);
}

/** The claim key the earlier release took for a create of `props`. */
function legacyKey(shape: Shape, props: Record<string, unknown>): string {
  const schema = z.object({ title: z.string(), at: shape.schema });
  return mainUniqueFieldsKey(
    schema,
    createOutput(shape, props),
    ["at"],
    "binary",
  );
}

/**
 * Seeds the row and the claim the earlier release wrote for a create of
 * `props` under id `legacy`.
 */
async function seedLegacyCreate(
  backend: GraphBackend,
  graphId: string,
  shape: Shape,
  props: Record<string, unknown>,
): Promise<void> {
  await backend.insertNode({
    graphId,
    kind: KIND,
    id: "legacy",
    // eslint-disable-next-line unicorn/prefer-structured-clone -- the JSON the earlier release's backends stored
    props: JSON.parse(JSON.stringify(createOutput(shape, props))) as Record<
      string,
      unknown
    >,
  });
  await backend.insertUnique({
    graphId,
    nodeKind: KIND,
    constraintName: CONSTRAINT,
    key: legacyKey(shape, props),
    nodeId: "legacy",
    concreteKind: KIND,
  });
}

/** The live key the claim relation holds for `nodeId`. */
async function liveKey(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  nodeId: string,
): Promise<string | undefined> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<Readonly<{ key: string }>>(
    asCompiledRowsSql(sql`
      SELECT key
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${CONSTRAINT}
        AND node_id = ${nodeId}
        AND deleted_at IS NULL
    `),
  );
  return rows[0]?.key;
}

/** Whether a write was refused, by error name, or completed. */
async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "written";
  } catch (error) {
    return error instanceof Error ? error.name : String(error);
  }
}

export function registerDateClaimKeyUpgradeIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("a Date's uniqueness claim from an earlier release", () => {
    // The writes that key a set of resolved rows (a set update's rebuilt
    // claims, a graph merge apply) key the same validated props as the other
    // writes, a transform's `Date` output included.
    const TRANSFORMED = SELF_CONSISTENT_SHAPES.find((shape) =>
      shape.label.startsWith("z.string().transform"),
    );
    if (TRANSFORMED === undefined) throw new Error("no transform shape");

    it("a set update probes the key the earlier release took, not the stored text's", async () => {
      const store = await context.createStore(
        buildGraph("date_claim_upgrade_set_update", TRANSFORMED),
      );
      const collection = store.nodes[KIND];
      const at = TRANSFORMED.input(LEGACY);
      await collection.create({ title: "row", at }, { id: "row" });
      // Another node holds the key the row's stored text keys as unquoted, a
      // different key from the row's own claim, so it must not refuse the
      // row's update.
      await store.backend.insertNode({
        graphId: store.graphId,
        kind: KIND,
        id: "text-holder",
        props: { title: "text-holder", at: LEGACY.toISOString() },
      });
      await store.backend.insertUnique({
        graphId: store.graphId,
        nodeKind: KIND,
        constraintName: CONSTRAINT,
        key: computeUniqueKey({ at: LEGACY.toISOString() }, ["at"], "binary"),
        nodeId: "text-holder",
        concreteKind: KIND,
      });
      const updated = await outcome(() =>
        collection.updateWhere({
          where: (node) => node.id.eq("row"),
          patch: { title: "renamed" },
        }),
      );
      expect({
        updated,
        rowKey: await liveKey(store.backend, store.graphId, "row"),
      }).toEqual({
        updated: "written",
        rowKey: legacyKey(TRANSFORMED, { title: "row", at }),
      });
    });

    it("control: a graph merge apply claims the key the earlier release took", async () => {
      const base = await context.createStore(
        buildGraph("date_claim_upgrade_merge", TRANSFORMED),
        { revisionTracking: true },
      );
      const fork = unwrap(
        await branch(base, () => context.createIsolatedBackend(), {
          id: asBranchId("date-claim-upgrade"),
        }),
      );
      const at = TRANSFORMED.input(LEGACY);
      await fork.store.nodes[KIND].create(
        { title: "merged", at },
        { id: "merged" },
      );
      const merged = await merge(base, [fork]);
      expect({
        merged: isErr(merged) ? merged.error.message : "merged",
        mergedKey: await liveKey(base.backend, base.graphId, "merged"),
        duplicate: await outcome(() =>
          base.nodes[KIND].create({ title: "again", at }),
        ),
      }).toEqual({
        merged: "merged",
        mergedKey: legacyKey(TRANSFORMED, { title: "merged", at }),
        duplicate: "UniquenessError",
      });
    });

    describe.each([
      ...UNCHANGED_SHAPES.map(
        (shape) => [`control: ${shape.label}`, shape] as const,
      ),
      ...SELF_CONSISTENT_SHAPES.map((shape) => [shape.label, shape] as const),
      ...SELF_DISAGREEING_SHAPES.map(
        (shape) =>
          [
            `${shape.label} (earlier release disagreed with itself)`,
            shape,
          ] as const,
      ),
    ])("%s", (_title, shape) => {
      const graphId = (suffix: string) =>
        `date_claim_upgrade_${shape.label.replaceAll(/\W+/g, "_")}_${suffix}`;

      it("a create and an update of the same value are refused, and a fresh create claims the earlier release's key", async () => {
        const store = await context.createStore(
          buildGraph(graphId("refused"), shape),
        );
        const collection = store.nodes[KIND];
        const legacy = { title: "legacy", at: shape.input(LEGACY) };
        await seedLegacyCreate(store.backend, store.graphId, shape, legacy);

        const created = await outcome(() =>
          collection.create({ title: "again", at: shape.input(LEGACY) }),
        );
        const other = await collection.create(
          { title: "other", at: shape.input(OTHER) },
          { id: "other" },
        );
        const updated = await outcome(() =>
          collection.update(other.id, { at: shape.input(LEGACY) }),
        );
        const again = () => ({ title: "again", at: shape.input(LEGACY) });
        const bulkCreated = await outcome(() =>
          collection.bulkCreate([{ props: again() }]),
        );
        const bulkInserted = await outcome(() =>
          collection.bulkInsert([{ props: again() }]),
        );
        const upserted = await outcome(() =>
          collection.upsertById("upserted", again()),
        );
        const bulkUpserted = await outcome(() =>
          collection.bulkUpsertById([{ id: "bulk-upserted", props: again() }]),
        );
        const gotten = await collection.getOrCreateByConstraint(
          CONSTRAINT,
          again(),
        );
        const [bulkGotten] = await collection.bulkGetOrCreateByConstraint(
          CONSTRAINT,
          [{ props: again() }],
        );
        const found = await collection.findByConstraint(CONSTRAINT, again());
        const header = await exportGraph(store);
        const imported = await importGraph(
          store,
          {
            ...header,
            nodes: [{ kind: KIND, id: "imported", properties: again() }],
            edges: [],
          },
          { onConflict: "error", onUnknownProperty: "error" },
        );
        const fresh = { title: "fresh", at: shape.input(FRESH) };
        await collection.create(fresh, { id: "fresh" });

        expect({
          created,
          updated,
          bulkCreated,
          bulkInserted,
          upserted,
          bulkUpserted,
          gotten: [gotten.action, gotten.node.id],
          bulkGotten: [bulkGotten?.action, bulkGotten?.node.id],
          found: found?.id,
          importErrors: imported.errors.map((error) => error.error),
          importedRow: await liveKey(store.backend, store.graphId, "imported"),
          otherKey: await liveKey(store.backend, store.graphId, "other"),
          freshKey: await liveKey(store.backend, store.graphId, "fresh"),
        }).toEqual({
          created: "UniquenessError",
          updated: "UniquenessError",
          bulkCreated: "UniquenessError",
          bulkInserted: "UniquenessError",
          upserted: "UniquenessError",
          bulkUpserted: "UniquenessError",
          gotten: ["found", "legacy"],
          bulkGotten: ["found", "legacy"],
          found: "legacy",
          importErrors: [
            `Uniqueness violation on "${KIND}": constraint "${CONSTRAINT}" (fields: at) conflicts with existing node legacy`,
          ],
          importedRow: undefined,
          otherKey: legacyKey(shape, {
            title: "other",
            at: shape.input(OTHER),
          }),
          freshKey: legacyKey(shape, fresh),
        });
      });
    });

    // A batch rebuilds the claims of the nodes it restores or moves from one
    // returned row write. Keyed from the returned text, a field whose schema
    // the key walk does not read as a date would take the unquoted key.
    describe.each(
      [
        ...UNCHANGED_SHAPES,
        ...SELF_CONSISTENT_SHAPES,
        ...SELF_DISAGREEING_SHAPES,
      ].map((shape) => [shape.label, shape] as const),
    )("%s", (label, shape) => {
      it.each(["restored", "live"] as const)(
        "%s nodes written as a batch claim the key a create claims",
        async (state) => {
          const store = await context.createStore(
            buildGraph(
              `date_claim_batch_${state}_${label.replaceAll(/\W+/g, "_")}`,
              shape,
            ),
          );
          const collection = store.nodes[KIND];
          const inputs = [LEGACY, OTHER].map((instant, index) => ({
            id: `slot-${String(index)}`,
            props: { title: "written", at: shape.input(instant) },
          }));
          for (const [index, { id }] of inputs.entries()) {
            const before = new Date(FRESH.getTime() + index);
            await collection.create(
              { title: "before", at: shape.input(before) },
              { id },
            );
            if (state === "restored") await collection.delete(asNodeId(id));
          }

          await collection.bulkUpsertById(inputs);

          for (const { id, props } of inputs) {
            expect(await liveKey(store.backend, store.graphId, id)).toBe(
              legacyKey(shape, props),
            );
            expect(await outcome(() => collection.create(props))).toBe(
              "UniquenessError",
            );
          }
        },
      );
    });

    describe.each([
      [
        "an own toJSON",
        (instant: Date) =>
          withOwnMethod(new Date(instant), "toJSON", () => OTHER.toISOString()),
      ],
      [
        "a subclass overriding toISOString",
        (instant: Date) => {
          class OverridingDate extends Date {
            override toISOString(): string {
              return OTHER.toISOString();
            }
          }
          return new OverridingDate(instant);
        },
      ],
    ] as const)(
      "the intentional exception: a Date with %s",
      (label, overriding) => {
        describe.each([
          ["at the unique field", UNCHANGED_SHAPES[0]],
          [
            "nested inside the unique field's value",
            UNCHANGED_SHAPES.find((shape) =>
              shape.label.endsWith("nested in an object"),
            ),
          ],
        ] as const)("%s", (position, base) => {
          it("is stored and keyed by its instant, so the claim the earlier release wrote from the override no longer matches", async () => {
            if (base === undefined) throw new Error("no nested shape");
            const shape: Shape = {
              label: base.label,
              schema: base.schema,
              input: (instant) => {
                const value = base.input(instant);
                return value instanceof Date ?
                    overriding(value)
                  : {
                      ...(value as Record<string, unknown>),
                      on: overriding(instant),
                    };
              },
            };
            const store = await context.createStore(
              buildGraph(
                `date_claim_upgrade_exception_${`${label}_${position}`.replaceAll(/\W+/g, "_")}`,
                shape,
              ),
            );
            const collection = store.nodes[KIND];
            const legacy = { title: "legacy", at: shape.input(LEGACY) };
            await seedLegacyCreate(store.backend, store.graphId, shape, legacy);
            const created = await outcome(() =>
              collection.create(
                { title: "again", at: shape.input(LEGACY) },
                { id: "again" },
              ),
            );
            const plain = { title: "again", at: base.input(LEGACY) };
            expect({
              legacyKeyFromOverride:
                legacyKey(shape, legacy) !== legacyKey(base, plain),
              created,
              againKey: await liveKey(store.backend, store.graphId, "again"),
            }).toEqual({
              legacyKeyFromOverride: true,
              created: "written",
              againKey: legacyKey(base, plain),
            });
          });
        });
      },
    );

    describe.each(COERCED_VALUES.map((value) => [value.label, value] as const))(
      "%s is stored and keyed as JSON coerces it",
      (label, coerced) => {
        const shape: Shape = {
          label,
          schema: z.any(),
          input: () => coerced.value(),
        };
        const props = (title: string) => ({ title, at: coerced.value() });

        it("a repeat create is refused, and a fresh create stores the earlier release's JSON and claims its key", async () => {
          const slug = label.replaceAll(/\W+/g, "_");
          // Each write runs against its own store seeded with the legacy
          // claim, so no write is refused by a row an earlier one wrote.
          const refusal = async (
            write: "create" | "bulkCreate" | "upsertById",
          ): Promise<string> => {
            const store = await context.createStore(
              buildGraph(`date_claim_upgrade_coerced_${write}_${slug}`, shape),
            );
            await seedLegacyCreate(
              store.backend,
              store.graphId,
              shape,
              props("legacy"),
            );
            const collection = store.nodes[KIND];
            return outcome(() => {
              switch (write) {
                case "create": {
                  return collection.create(props("again"));
                }
                case "bulkCreate": {
                  return collection.bulkCreate([{ props: props("again") }]);
                }
                case "upsertById": {
                  return collection.upsertById("upserted", props("again"));
                }
              }
            });
          };
          const created = await refusal("create");
          const bulkCreated = await refusal("bulkCreate");
          const upserted = await refusal("upsertById");
          // A store holding no legacy claim, where the same value is created
          // and its stored JSON and claim read back.
          const freshStore = await context.createStore(
            buildGraph(`date_claim_upgrade_coerced_fresh_${slug}`, shape),
          );
          await freshStore.nodes[KIND].create(props("fresh"), { id: "fresh" });
          const fresh = await freshStore.nodes[KIND].getById(asNodeId("fresh"));
          // eslint-disable-next-line unicorn/prefer-structured-clone -- the JSON the earlier release's backends stored
          const legacyJson = JSON.parse(
            JSON.stringify(createOutput(shape, props("fresh"))),
          ) as Readonly<{ at: unknown }>;
          expect({
            created,
            bulkCreated,
            upserted,
            stored: fresh?.at,
            freshKey: await liveKey(
              freshStore.backend,
              freshStore.graphId,
              "fresh",
            ),
          }).toEqual({
            created: "UniquenessError",
            bulkCreated: "UniquenessError",
            upserted: "UniquenessError",
            stored: legacyJson.at,
            freshKey: legacyKey(shape, props("fresh")),
          });
        });
      },
    );

    describe.each([
      [
        "a boxed Number",
        (next: () => number) =>
          // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
          withOwnMethod(new Number(0), "valueOf", () => next()),
        (call: number) => ({ stored: call, key: String(call) }),
      ],
      [
        "a boxed String",
        (next: () => number) =>
          // eslint-disable-next-line unicorn/new-for-builtins -- a boxed primitive is the value under test
          withOwnMethod(new String(""), "toString", () => `call-${next()}`),
        (call: number) => ({
          stored: `call-${call}`,
          key: JSON.stringify(`call-${call}`),
        }),
      ],
      [
        "an object with its own toJSON",
        (next: () => number) => ({ toJSON: () => `call-${next()}` }),
        (call: number) => ({
          stored: `call-${call}`,
          key: JSON.stringify(`call-${call}`),
        }),
      ],
    ] as const)(
      "%s whose coercion answers differently per call",
      (label, build, answer) => {
        it("is stored and keyed from different calls, as the earlier release did", async () => {
          // `JSON.stringify` runs the value's coercion at each serialisation,
          // and the earlier release serialised a create's value once for its
          // key and once for its stored row (among others), so it stored one
          // call's answer and keyed another's. This release returns the value
          // untouched for `JSON.stringify` to coerce, exactly as before, so a
          // legacy claim keeps matching; the disagreement is the earlier
          // release's, pinned here.
          const store = await context.createStore(
            buildGraph(
              `date_claim_upgrade_coercion_per_call_${label.replaceAll(/\W+/g, "_")}`,
              { label, schema: z.any(), input: asDate },
            ),
          );
          const calls = { count: 0 };
          await store.nodes[KIND].create(
            {
              title: "per call",
              at: build(() => {
                calls.count += 1;
                return calls.count;
              }),
            },
            { id: "per-call" },
          );
          const row = await store.nodes[KIND].getById(asNodeId("per-call"));
          const key = await liveKey(store.backend, store.graphId, "per-call");
          // The call whose answer the row stores, and the one whose answer
          // the claim holds. How many serialisations a create runs differs
          // by backend, so only whether one call decided both is observed.
          const callOf = (matches: (call: number) => boolean) =>
            Array.from(
              { length: calls.count },
              (_unused, index) => index + 1,
            ).find((call) => matches(call));
          const storedCall = callOf((call) => answer(call).stored === row?.at);
          const keyCall = callOf((call) => answer(call).key === key);
          expect({
            storedCall: storedCall !== undefined,
            keyCall: keyCall !== undefined,
          }).toEqual({ storedCall: true, keyCall: true });
          expectObservation({
            lane: { dialect: store.backend.dialect },
            observed: { oneCallStoredAndKeyed: storedCall === keyCall },
            correct: { oneCallStoredAndKeyed: true },
            defects: [
              {
                label:
                  "a non-Date value's coercion runs once per serialisation",
                on: {},
                today: { oneCallStoredAndKeyed: false },
              },
            ],
          });
        });
      },
    );
  });
}
