/**
 * The portable statement forms against the ones PostgreSQL gets by default.
 *
 * A PostgreSQL-dialect backend may decline writes inside a `WITH`
 * (`capabilities.writesInWith`) and batch rows read from one JSON parameter
 * (`capabilities.rowsFromJson`); every site then takes its portable form. Here
 * generated workloads run through a default backend and through ones that
 * decline each form alone, both, and row locks (a `row` write fence) with and
 * without the forms, on a real PostgreSQL server, and every result and every
 * stored row must agree. A history workload ends with an erasure and is
 * compared before and after it: the erasure removes the history it would
 * otherwise be judged by. The statements are read at the driver, so the suite
 * also proves that the declining backend sends none of the declined forms, and
 * that the default one does: a workload that never reached a fast path would
 * compare nothing.
 *
 * MUTATION CHECKS, committed below: the driver changes one value of the
 * portable batch insert, and separately one value of a history row alone, and
 * the same comparison has to report each.
 *
 * Skipped automatically when `POSTGRES_URL` is unset.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { Client, Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  searchable,
} from "../../../src";
import { generatePostgresMigrationSQL } from "../../../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { type BackendCapabilities } from "../../../src/backend/types";
import {
  instantiateGraphTemplate,
  registerGraphTemplate,
} from "../../../src/schema/graph-templates";
import { requireDefined } from "../../../src/utils/presence";
import {
  snapshotGraphTables,
  tableDiff,
  type TableRows,
} from "../../helpers/graph-table-snapshot";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { propertyRuns, propertyTestTimeout } from "../../property/run-budget";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

/** PostgreSQL's protocol limit on the parameters of one statement. */
const PROTOCOL_MAX_PARAMETERS = 65_535;

const DECLINED_FORMS = {
  writesInWith: false,
  rowsFromJson: false,
  recordedCommit: "atomic-clock",
  atomicNodeInsertClaims: false,
} as const satisfies Partial<BackendCapabilities>;

const Item = defineNode("Item", {
  schema: z.object({
    name: z.string(),
    label: searchable({ language: "english" }),
  }),
});
const link = defineEdge("link", { schema: z.object({ label: z.string() }) });
const owns = defineEdge("owns", { schema: z.object({ label: z.string() }) });

function oracleGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      Item: {
        type: Item,
        onDelete: "cascade",
        unique: [
          {
            name: "item_name",
            fields: ["name"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {
      link: { type: link, from: [Item], to: [Item] },
      owns: {
        type: owns,
        from: [Item],
        to: [Item],
        cardinality: "one",
        targetCardinality: "one",
      },
    },
  });
}

type SentStatement = Readonly<{ text: string; parameterCount: number }>;
type Mutation = (text: string, parameters: unknown[]) => void;

let pool: Pool | undefined;
let sent: SentStatement[] = [];
let mutate: Mutation | undefined;
let nextGraph = 0;

function requirePool(): Pool {
  return requireDefined(pool, "PostgreSQL pool was not initialized");
}

/** Reads, and for the mutation check changes, every statement at the driver. */
function tapDriver(): void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its receiver below.
  const query = Client.prototype.query as (...args: unknown[]) => unknown;
  vi.spyOn(Client.prototype, "query").mockImplementation(function (
    this: Client,
    ...args: unknown[]
  ) {
    const [first, second] = args;
    const config =
      typeof first === "object" && first !== null ?
        (first as { text?: unknown; values?: unknown })
      : { text: first };
    const values = Array.isArray(second) ? second : config.values;
    const parameters: unknown[] = Array.isArray(values) ? values : [];
    if (typeof config.text === "string") {
      mutate?.(config.text, parameters);
      sent.push({ text: config.text, parameterCount: parameters.length });
    }
    return query.apply(this, args);
  });
}

const WRITE_IN_WITH = /\(\s*(?:INSERT INTO|UPDATE|DELETE FROM)\b/iu;
const ROWS_FROM_JSON = /\bjson_populate_recordset\b/iu;
const ROW_LOCK = /\bFOR\s+(?:KEY\s+SHARE|NO\s+KEY\s+UPDATE|UPDATE|SHARE)\b/iu;

type DecliningBackend = Readonly<{
  name: string;
  capabilities: Partial<BackendCapabilities>;
  /** What no statement of this backend may carry. */
  unsent: readonly RegExp[];
  /**
   * A `row` fence is a statement of its own, so this backend has no fused
   * write program and updates a batch row by row. That differs in two ways on
   * every backend: {@link withoutReleasedClaims} and {@link breaksBothRules}.
   */
  unfused?: true;
}>;

const ROW_FENCE = {
  writeFence: { mechanism: "row", drain: "table-lock", conflict: "wait" },
} as const satisfies Partial<BackendCapabilities>;

const DECLINING_BACKENDS: readonly DecliningBackend[] = [
  {
    name: "without writes in WITH",
    capabilities: {
      writesInWith: false,
      recordedCommit: "atomic-clock",
      atomicNodeInsertClaims: false,
    },
    unsent: [WRITE_IN_WITH],
  },
  {
    name: "without rows from JSON",
    capabilities: { rowsFromJson: false, recordedCommit: "atomic-clock" },
    unsent: [ROWS_FROM_JSON],
  },
  {
    name: "without either",
    capabilities: DECLINED_FORMS,
    unsent: [WRITE_IN_WITH, ROWS_FROM_JSON],
  },
  {
    name: "under a row fence",
    capabilities: ROW_FENCE,
    unsent: [ROW_LOCK],
    unfused: true,
  },
  {
    name: "without either, under a row fence",
    capabilities: { ...DECLINED_FORMS, ...ROW_FENCE },
    unsent: [WRITE_IN_WITH, ROWS_FROM_JSON, ROW_LOCK],
    unfused: true,
  },
];

function sentMatching(pattern: RegExp): readonly string[] {
  return sent
    .map((statement) => statement.text)
    .filter((text) => pattern.test(text));
}

const ITEM_IDS = ["item-0", "item-1", "item-2", "item-3"] as const;
const EDGE_IDS = ["edge-0", "edge-1", "edge-2"] as const;
const WORDS = ["alpha", "beta", "gamma"] as const;

const itemId = fc.constantFrom(...ITEM_IDS);
const edgeId = fc.constantFrom(...EDGE_IDS);
const word = fc.constantFrom<string>(...WORDS);
const edgeKind = fc.constantFrom("link" as const, "owns" as const);
const itemInput = fc.record({ id: itemId, name: word, label: word });
const edgeInput = fc.record({
  id: edgeId,
  from: itemId,
  to: itemId,
  label: word,
});

function distinctItems() {
  return fc.uniqueArray(itemInput, {
    minLength: 1,
    maxLength: 4,
    selector: (input) => input.id,
  });
}
function distinctEdges() {
  return fc.uniqueArray(edgeInput, {
    minLength: 1,
    maxLength: 3,
    selector: (input) => input.id,
  });
}

const operation = fc.oneof(
  fc.record({ kind: fc.constant("createItem" as const), input: itemInput }),
  fc.record({
    kind: fc.constant("createItems" as const),
    inputs: distinctItems(),
  }),
  fc.record({
    kind: fc.constant("insertItems" as const),
    inputs: distinctItems(),
  }),
  fc.record({ kind: fc.constant("upsertItem" as const), input: itemInput }),
  fc.record({
    kind: fc.constant("upsertItems" as const),
    inputs: distinctItems(),
  }),
  fc.record({
    kind: fc.constant("updateItem" as const),
    id: itemId,
    label: word,
  }),
  fc.record({ kind: fc.constant("deleteItem" as const), id: itemId }),
  fc.record({
    kind: fc.constant("deleteItems" as const),
    ids: fc.uniqueArray(itemId, { minLength: 1 }),
  }),
  fc.record({ kind: fc.constant("hardDeleteItem" as const), id: itemId }),
  fc.record({ kind: fc.constant("convergeItem" as const), input: itemInput }),
  fc.record({
    kind: fc.constant("createEdge" as const),
    edge: edgeKind,
    input: edgeInput,
  }),
  fc.record({
    kind: fc.constant("createEdges" as const),
    edge: edgeKind,
    inputs: distinctEdges(),
  }),
  fc.record({
    kind: fc.constant("upsertEdges" as const),
    edge: edgeKind,
    inputs: distinctEdges(),
  }),
  fc.record({
    kind: fc.constant("updateEdge" as const),
    edge: edgeKind,
    id: edgeId,
    label: word,
  }),
  fc.record({
    kind: fc.constant("deleteEdge" as const),
    edge: edgeKind,
    id: edgeId,
  }),
  fc.record({
    kind: fc.constant("hardDeleteEdges" as const),
    edge: edgeKind,
    ids: fc.uniqueArray(edgeId, { minLength: 1 }),
  }),
  fc.record({
    kind: fc.constant("convergeEdge" as const),
    edge: edgeKind,
    input: edgeInput,
  }),
);
type Operation =
  typeof operation extends fc.Arbitrary<infer Value> ? Value : never;

/** One unit: an operation on its own, or several in one transaction. */
const unit = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant("single" as const), operation }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("transaction" as const),
      operations: fc.array(operation, { minLength: 1, maxLength: 3 }),
      commits: fc.boolean(),
    }),
  },
);
type Unit = typeof unit extends fc.Arbitrary<infer Value> ? Value : never;
type Workload = Readonly<{ history: boolean; units: readonly Unit[] }>;

type OracleStore = Awaited<ReturnType<typeof openStore>>["store"];
type OracleSurface = Pick<OracleStore, "nodes" | "edges">;

const item = (id: string) => ({ kind: "Item", id }) as const;

function itemEntry({
  id,
  name,
  label,
}: Readonly<{ id: string; name: string; label: string }>) {
  return { id, props: { name, label } };
}

function edgeEntry(
  input: Readonly<{ id: string; from: string; to: string; label: string }>,
) {
  return {
    id: input.id as never,
    from: item(input.from),
    to: item(input.to),
    props: { label: input.label },
  };
}

function runOperation(
  surface: OracleSurface,
  step: Operation,
): Promise<unknown> {
  const items = surface.nodes.Item;
  switch (step.kind) {
    case "createItem": {
      const { id, props } = itemEntry(step.input);
      return items.create(props, { id });
    }
    case "createItems": {
      return items.bulkCreate(step.inputs.map((input) => itemEntry(input)));
    }
    case "insertItems": {
      return items.bulkInsert(step.inputs.map((input) => itemEntry(input)));
    }
    case "upsertItem": {
      const { id, props } = itemEntry(step.input);
      return items.upsertById(id, props);
    }
    case "upsertItems": {
      return items.bulkUpsertById(step.inputs.map((input) => itemEntry(input)));
    }
    case "updateItem": {
      return items.update(step.id as never, { label: step.label });
    }
    case "deleteItem": {
      return items.delete(step.id as never);
    }
    case "deleteItems": {
      return items.bulkDelete(step.ids as never);
    }
    case "hardDeleteItem": {
      return items.hardDelete(step.id as never);
    }
    case "convergeItem": {
      return items.getOrCreateByConstraint(
        "item_name",
        itemEntry(step.input).props,
        { ifExists: "update" },
      );
    }
    case "createEdge": {
      const { id, from, to, props } = edgeEntry(step.input);
      return surface.edges[step.edge].create(from, to, props, { id });
    }
    case "createEdges": {
      return surface.edges[step.edge].bulkCreate(
        step.inputs.map((input) => edgeEntry(input)),
      );
    }
    case "upsertEdges": {
      return surface.edges[step.edge].bulkUpsertById(
        step.inputs.map((input) => edgeEntry(input)),
      );
    }
    case "updateEdge": {
      return surface.edges[step.edge].update(step.id as never, {
        label: step.label,
      });
    }
    case "deleteEdge": {
      return surface.edges[step.edge].delete(step.id as never);
    }
    case "hardDeleteEdges": {
      return surface.edges[step.edge].bulkHardDelete(step.ids as never);
    }
    case "convergeEdge": {
      const { from, to, props } = edgeEntry(step.input);
      return surface.edges[step.edge].getOrCreateByEndpoints(from, to, props, {
        matchOn: ["label"],
      });
    }
  }
}

class RollbackSignal extends Error {}

const GENERATED_ID = /"[A-Za-z0-9_-]{21}"/gu;
const TIMESTAMP =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2})?/gu;

/** A result or a row without what two runs of one write never share. */
function comparable(value: unknown, graphId: string): string {
  const text =
    typeof value === "string" ? value : JSON.stringify(value ?? "undefined");
  return text
    .replaceAll(graphId, "<graph>")
    .replaceAll(TIMESTAMP, "<ts>")
    .replaceAll(GENERATED_ID, '"<id>"');
}

async function runUnit(store: OracleStore, step: Unit): Promise<unknown> {
  if (step.kind === "single") return runOperation(store, step.operation);
  return store.transaction(async (tx) => {
    const results: unknown[] = [];
    for (const member of step.operations) {
      results.push(await runOperation(tx, member));
    }
    if (!step.commits) throw new RollbackSignal("requested rollback");
    return results;
  });
}

async function openStore(
  capabilities: Partial<BackendCapabilities> | undefined,
  history: boolean,
) {
  const graphId = `statement-forms-${String(nextGraph++)}`;
  const backend = createPostgresBackend(drizzle(requirePool()), {
    vector: false,
    ...(capabilities === undefined ? {} : { capabilities }),
  });
  const [store] = await createAdapterStoreWithSchema(
    oracleGraph(graphId),
    backend,
    {
      history,
    },
  );
  return { store, backend, graphId };
}

type Observed = Readonly<{
  results: readonly string[];
  /** After the workload and, for a history workload, after its erasure. */
  rows: readonly TableRows[];
}>;

/** Every row of the graph, as two runs can be compared; sends no workload SQL. */
async function storedRows(
  backend: Parameters<typeof snapshotGraphTables>[0],
  graphId: string,
): Promise<TableRows> {
  const workloadStatements = sent;
  sent = [];
  const tables = await snapshotGraphTables(backend, graphId);
  sent = workloadStatements;
  return Object.fromEntries(
    Object.entries(tables).map(([table, rows]) => [
      table,
      rows.map((row) => comparable(row, graphId)).toSorted(),
    ]),
  );
}

async function observe(
  capabilities: Partial<BackendCapabilities> | undefined,
  workload: Workload,
): Promise<Observed> {
  const { store, backend, graphId } = await openStore(
    capabilities,
    workload.history,
  );
  sent = [];
  const results: string[] = [];
  for (const step of workload.units) {
    try {
      results.push(comparable(await runUnit(store, step), graphId));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      results.push(comparable({ refused: error.name }, graphId));
    }
  }
  const rows = [await storedRows(backend, graphId)];
  if (workload.history) {
    const report = await store.erase(ITEM_IDS.map((id) => item(id)));
    // The floor names the instant the erasure committed at.
    results.push(comparable({ ...report, floor: "<floor>" }, graphId));
    rows.push(await storedRows(backend, graphId));
  }
  return { results, rows };
}

const CLAIMS_TABLE = "typegraph_node_uniques";

/** Whether `claim` was released by its owner and stays as a tombstone. */
function isReleased(claim: string): boolean {
  return claim.includes('"deleted_at":"<ts>"');
}

/**
 * `observed` without the claims that updates released, in the stored rows and
 * in what the erasure counted. The store's row-by-row path leaves such a claim
 * as a tombstone where a fused program deletes it, on every backend.
 */
function withoutReleasedClaims({ results, rows }: Observed): Observed {
  const released = (requireDefined(rows[0])[CLAIMS_TABLE] ?? []).filter(
    (claim) =>
      isReleased(claim) && ITEM_IDS.some((id) => claim.includes(`"${id}"`)),
  ).length;
  return {
    results: results.map((result) =>
      result.replace(
        /"uniques":(\d+)/u,
        (_, erased) => `"uniques":${String(Number(erased) - released)}`,
      ),
    ),
    rows: rows.map((tables) => ({
      ...tables,
      [CLAIMS_TABLE]: (tables[CLAIMS_TABLE] ?? []).filter(
        (claim) => !isReleased(claim),
      ),
    })),
  };
}

const RULE_REFUSALS = ["UniquenessError", "ValidationError"].map((refused) =>
  JSON.stringify({ refused }),
);

/**
 * Whether the operation that ends unit `index` inserts an id that is taken and
 * a name that another item holds. Which of the two a refusal names depends on
 * the path that wrote it.
 */
async function breaksBothRules(
  { history, units }: Workload,
  index: number,
): Promise<boolean> {
  const { store } = await openStore(undefined, history);
  for (const step of units.slice(0, index)) {
    await runUnit(store, step).catch(() => "refused");
  }
  const step = requireDefined(units[index]);
  const operations =
    step.kind === "single" ? [step.operation] : step.operations;
  let breaksBoth = false;
  async function run(surface: OracleSurface): Promise<void> {
    for (const member of operations) {
      const held = await surface.nodes.Item.find();
      const inserted =
        member.kind === "createItem" ? [member.input]
        : member.kind === "createItems" || member.kind === "insertItems" ?
          member.inputs
        : [];
      const names = [...held, ...inserted];
      breaksBoth =
        inserted.some(({ id }) => held.some((other) => other.id === id)) &&
        inserted.some(({ id, name }) =>
          names.some((other) => other.name === name && other.id !== id),
        );
      await runOperation(surface, member);
    }
  }
  await (
    step.kind === "single" ?
      run(store)
    : store.transaction((tx) => run(tx))).catch(() => "refused");
  return breaksBoth;
}

/** `actual`, with the other refusal wherever an insert breaks both rules. */
async function alignRefusals(
  workload: Workload,
  expected: readonly string[],
  actual: readonly string[],
): Promise<readonly string[]> {
  const aligned = [...actual];
  for (const [index, result] of actual.entries()) {
    const reference = expected[index];
    if (
      reference !== undefined &&
      reference !== result &&
      RULE_REFUSALS.includes(reference) &&
      RULE_REFUSALS.includes(result) &&
      (await breaksBothRules(workload, index))
    )
      aligned[index] = reference;
  }
  return aligned;
}

/** Throws where the portable forms did anything the default ones did not. */
async function compareForms(
  capabilities: Partial<BackendCapabilities>,
  workload: Workload,
  unfused = false,
): Promise<void> {
  const reference = await observe(undefined, workload);
  const observed = await observe(capabilities, workload);
  const expected = unfused ? withoutReleasedClaims(reference) : reference;
  const actual = unfused ? withoutReleasedClaims(observed) : observed;
  const workloadStatements = sent;
  // Judging a refusal runs the default backend again.
  sent = [];
  expect(
    unfused ?
      await alignRefusals(workload, expected.results, actual.results)
    : actual.results,
  ).toEqual(expected.results);
  sent = workloadStatements;
  expect(
    expected.rows.map((rows, index) =>
      tableDiff(rows, requireDefined(actual.rows[index])),
    ),
  ).toEqual(expected.rows.map(() => []));
}

/** Registers a graph as a template and instantiates it twice: a retry answers the same. */
async function instantiateTwice(
  declared: Partial<BackendCapabilities> | undefined,
) {
  const { store, backend, graphId } = await openStore(declared, false);
  const template = await registerGraphTemplate(backend, {
    templateId: `template-${graphId}`,
    reconciled: store.reconciledSchema,
  });
  const target = `${graphId}-copy`;
  sent = [];
  // Twice: the second names a graph that exists and answers the same.
  const outcomes = [
    await instantiateGraphTemplate(backend, {
      template,
      graphId: target,
    }),
    await instantiateGraphTemplate(backend, {
      template,
      graphId: target,
    }),
  ].map(({ status }) => status);
  const fusedWrites = sentMatching(WRITE_IN_WITH);
  const schema = await requirePool().query<Record<string, unknown>>(
    "SELECT version, schema_doc, is_active FROM typegraph_schema_versions WHERE graph_id = $1",
    [target],
  );
  const rows = await snapshotGraphTables(backend, target);
  return {
    fusedWrites,
    state: {
      outcomes,
      schema: comparable(schema.rows, graphId),
      rows: comparable(rows, graphId),
    },
  };
}

const seedItems = ITEM_IDS.map((id, index) => ({
  id,
  name: `seed-${String(index)}`,
  label: "alpha",
}));

/** Reaches every write that has a declined form, whatever is generated. */
const EVERY_SITE: readonly Unit[] = [
  { kind: "single", operation: { kind: "createItems", inputs: seedItems } },
  {
    kind: "single",
    operation: {
      kind: "upsertItems",
      inputs: seedItems.map((input) => ({ ...input, label: "beta" })),
    },
  },
  {
    kind: "transaction",
    commits: true,
    operations: [
      {
        kind: "createItem",
        input: { id: "item-3", name: "gamma", label: "gamma" },
      },
    ],
  },
  ...(["link", "owns"] as const).flatMap((edge): readonly Unit[] => [
    {
      kind: "single",
      operation: {
        kind: "createEdge",
        edge,
        input: { id: "edge-0", from: "item-0", to: "item-1", label: "alpha" },
      },
    },
    {
      kind: "single",
      operation: {
        kind: "upsertEdges",
        edge,
        inputs: [
          { id: "edge-0", from: "item-0", to: "item-1", label: "beta" },
          { id: "edge-1", from: "item-1", to: "item-2", label: "beta" },
        ],
      },
    },
    {
      kind: "single",
      operation: {
        kind: "convergeEdge",
        edge,
        input: { id: "edge-2", from: "item-2", to: "item-3", label: "gamma" },
      },
    },
    {
      kind: "single",
      operation: { kind: "hardDeleteEdges", edge, ids: ["edge-0", "edge-1"] },
    },
  ]),
  { kind: "single", operation: { kind: "deleteItems", ids: ["item-0"] } },
  { kind: "single", operation: { kind: "hardDeleteItem", id: "item-1" } },
] as const;

beforeAll(async () => {
  if (!process.env["POSTGRES_URL"]) return;
  const candidate = new Pool({
    connectionString: TEST_DATABASE_URL,
    connectionTimeoutMillis: 5000,
  });
  await candidate.query(generatePostgresMigrationSQL());
  pool = candidate;
  tapDriver();
});

afterEach(() => {
  mutate = undefined;
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (pool !== undefined) await pool.end();
});

describe.runIf(process.env["POSTGRES_URL"])(
  "portable statement forms (PostgreSQL)",
  () => {
    it.each([false, true])(
      "the default backend uses each declined form (history: %s)",
      async (history) => {
        await observe(undefined, { history, units: EVERY_SITE });
        expect(sentMatching(WRITE_IN_WITH)).not.toEqual([]);
        expect(sentMatching(ROWS_FROM_JSON)).not.toEqual([]);
        expect(sentMatching(ROW_LOCK)).not.toEqual([]);
      },
      60_000,
    );

    describe.each(DECLINING_BACKENDS)(
      "$name",
      ({ capabilities, unsent, unfused }) => {
        async function expectSameWrites(workload: Workload): Promise<void> {
          await compareForms(capabilities, workload, unfused);
          for (const pattern of unsent) {
            expect(sentMatching(pattern)).toEqual([]);
          }
        }

        it.each([false, true])(
          "writes what the default forms write (history: %s)",
          async (history) => {
            await expectSameWrites({ history, units: EVERY_SITE });
            await fc.assert(
              fc.asyncProperty(
                fc.array(unit, { minLength: 4, maxLength: 14 }),
                async (units) => {
                  await expectSameWrites({ history, units });
                },
              ),
              { numRuns: propertyRuns({ ci: 15, local: 15 }) },
            );
          },
          propertyTestTimeout(240_000),
        );

        it("instantiates a graph template as the default backend does", async () => {
          const expected = await instantiateTwice(undefined);
          const actual = await instantiateTwice(capabilities);
          expect(expected.fusedWrites).not.toEqual([]);
          expect(actual.fusedWrites.length > 0).toBe(
            capabilities.writesInWith !== false,
          );
          expect(expected.state.outcomes).toEqual(["ready", "ready"]);
          expect(expected.state.rows).toContain("contribution");
          expect(actual.state).toEqual(expected.state);
        }, 60_000);
      },
    );

    it("keeps what it sends to judge a refusal apart from the workload's", async () => {
      await compareForms(
        ROW_FENCE,
        {
          history: false,
          units: [
            ...EVERY_SITE.slice(0, 1),
            {
              kind: "single",
              operation: {
                kind: "createItems",
                inputs: [
                  { id: "item-0", name: "gamma", label: "alpha" },
                  { id: "item-3", name: "gamma", label: "alpha" },
                ],
              },
            },
          ],
        },
        true,
      );
      expect(sent).not.toEqual([]);
      expect(sentMatching(ROW_LOCK)).toEqual([]);
    }, 60_000);

    it("splits a batch whose values do not fit one statement", async () => {
      // Each row binds seven values, so one statement holds about 9,000.
      const count = 12_000;
      const { store } = await openStore(DECLINED_FORMS, false);
      sent = [];
      await store.nodes.Item.bulkInsert(
        Array.from({ length: count }, (_, index) => ({
          id: `bulk-${String(index)}`,
          props: { name: `name-${String(index)}`, label: "alpha" },
        })),
      );
      const largest = Math.max(
        ...sent.map((statement) => statement.parameterCount),
      );
      expect(largest).toBeGreaterThan(PROTOCOL_MAX_PARAMETERS / 2);
      expect(largest).toBeLessThanOrEqual(PROTOCOL_MAX_PARAMETERS);
      expect(await store.nodes.Item.count()).toBe(count);
    }, 120_000);

    it.each([
      { breaks: "the id alone", id: "item-0", name: "gamma", both: false },
      { breaks: "the name alone", id: "fresh", name: "seed-1", both: false },
      { breaks: "both", id: "item-0", name: "seed-1", both: true },
    ])(
      "accepts the other refusal for an insert that breaks $breaks: $both",
      async ({ id, name, both }) => {
        const workload: Workload = {
          history: false,
          units: [
            ...EVERY_SITE.slice(0, 1),
            {
              kind: "single",
              operation: {
                kind: "createItem",
                input: { id: id as "item-0", name, label: "alpha" },
              },
            },
          ],
        };
        const [first, second] = RULE_REFUSALS.map((refusal) => ["", refusal]);
        expect(
          await alignRefusals(
            workload,
            requireDefined(first),
            requireDefined(second),
          ),
        ).toEqual(both ? first : second);
      },
    );

    it("reports a value the portable form stores differently", async () => {
      mutate = (text, parameters) => {
        if (!text.includes('INSERT INTO "typegraph_nodes"')) return;
        if (!/\bVALUES\b/u.test(text)) return;
        for (const [index, parameter] of parameters.entries()) {
          if (typeof parameter === "string" && parameter.includes("seed-2"))
            parameters[index] = parameter.replace("seed-2", "seed-X");
        }
      };
      const divergence: unknown = await compareForms(DECLINED_FORMS, {
        // Without history one program checks what it wrote and refuses first.
        history: true,
        units: EVERY_SITE.slice(0, 1),
      }).catch((error: unknown) => error);
      expect(divergence).toBeInstanceOf(Error);
      expect(
        JSON.stringify((divergence as { actual?: unknown }).actual),
      ).toContain("seed-X");
    }, 60_000);

    it("reports a history row stored differently, which the erasure then removes", async () => {
      mutate = (text, parameters) => {
        // The second commit's: the first of a graph has no clock to fuse with,
        // so the default backend sends this statement for it too.
        if (!/^\s*INSERT INTO "typegraph_recorded_nodes"/u.test(text)) return;
        for (const [index, parameter] of parameters.entries()) {
          if (typeof parameter === "string" && /seed-2.*beta/u.test(parameter))
            parameters[index] = parameter.replace("seed-2", "seed-X");
        }
      };
      const divergence: unknown = await compareForms(DECLINED_FORMS, {
        history: true,
        units: EVERY_SITE.slice(0, 2),
      }).catch((error: unknown) => error);
      const [beforeErasure, afterErasure] = (
        divergence as { actual: readonly unknown[] }
      ).actual;
      expect(JSON.stringify(beforeErasure)).toContain("seed-X");
      expect(JSON.stringify(beforeErasure)).not.toContain(" typegraph_nodes");
      expect(afterErasure).toEqual([]);
    }, 60_000);
  },
);
