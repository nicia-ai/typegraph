/**
 * Records what the PostgreSQL backend sends on one shared connection (the
 * shape of a single bare driver client behind Drizzle, stood in for by one
 * PGlite session) and checks each run against specs/ConnectionOwnership.tla.
 *
 * Every run is checked against the contract (`Mutant = "none"`) and for
 * being a behaviour of the weakened rule `per-statement-queue` (statements
 * are serialized, but nothing holds the connection from BEGIN to COMMIT). A
 * scenario listed in KNOWN_NONCONFORMANCE is a recorded defect: it must break
 * the contract, be a behaviour of that weakened rule, and violate exactly the
 * invariants its entry names, so fixing the defect fails this test until the
 * entry is removed.
 *
 * PGlite is one serial session, which is exactly the shape under test: this
 * certifies nothing about a pool, where every frame has its own connection.
 */
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/node-postgres";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../src";
import { createPostgresBackend } from "../../src/backend/drizzle/postgres";
import { requireDefined } from "../../src/utils/presence";
import {
  type CheckOptions,
  type OpSlot,
  OUTSIDE,
  OWNERSHIP_INVARIANTS,
  OwnershipTrace,
} from "./connection-ownership-trace";
import type { StatementObserver, StatementTap } from "./session-taps";
import { describeConformance } from "./session-trace";

const Item = defineNode("Item", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "connection_ownership",
  nodes: { Item: { type: Item } },
  edges: {},
});

const PAUSE_MS = 15;
const PROPERTY_RUNS = 30;
const COMMIT_TAG = "COMMIT";
const ROLLBACK_TAG = "ROLLBACK";
const PROPERTY_SEED = 20_260_915;

type QueryConfig = Readonly<{
  text: string;
  values?: unknown[];
  rowMode?: string;
}>;

/**
 * One connection with the query surface of a bare driver client: every
 * statement runs on the one session, in the order it arrives.
 */
class SharedConnectionClient {
  /** Reports every statement the connection is asked to run. */
  readonly tap: StatementTap = {
    attach: (observe) => {
      this.#observe = observe;
      return () => {
        this.#observe = undefined;
      };
    },
  };
  readonly #session: PGlite;
  #observe: StatementObserver | undefined;
  #inTransaction = false;
  #aborted = false;

  constructor(session: PGlite) {
    this.#session = session;
  }

  query(config: string | QueryConfig, values?: unknown[]) {
    const text = typeof config === "string" ? config : config.text;
    const parameters =
      values ?? (typeof config === "string" ? undefined : config.values) ?? [];
    const rowMode =
      typeof config !== "string" && config.rowMode === "array" ?
        "array"
      : "object";
    const run = () => this.#run(text, parameters, rowMode);
    return this.#observe === undefined ? run() : this.#observe(text, run);
  }

  async #run(text: string, parameters: unknown[], rowMode: "array" | "object") {
    const keyword = (/^\s*(\w+)/u.exec(text)?.[1] ?? "").toUpperCase();
    try {
      const result = await this.#session.query(text, parameters, { rowMode });
      return {
        rows: result.rows,
        fields: result.fields,
        rowCount: result.affectedRows ?? result.rows.length,
        command: this.#commandTag(keyword),
      };
    } catch (error) {
      this.#aborted = this.#inTransaction;
      throw error;
    }
  }

  /**
   * The command tag PostgreSQL answers with: the statement's keyword, except
   * that the COMMIT of an aborted transaction answers ROLLBACK.
   */
  #commandTag(keyword: string): string {
    if (keyword === "BEGIN") this.#inTransaction = true;
    if (keyword !== COMMIT_TAG && keyword !== ROLLBACK_TAG) return keyword;
    const tag = this.#aborted ? ROLLBACK_TAG : keyword;
    this.#inTransaction = false;
    this.#aborted = false;
    return tag;
  }

  connect(): Promise<void> {
    return Promise.resolve();
  }

  end(): Promise<void> {
    return Promise.resolve();
  }

  escapeIdentifier(name: string): string {
    return `"${name}"`;
  }
}

function openStore(session: PGlite) {
  const client = new SharedConnectionClient(session);
  const backend = createPostgresBackend(drizzle(client as never));
  return { backend, store: createStore(graph, backend), tap: client.tap };
}

type Step =
  | Readonly<{ step: "write" }>
  | Readonly<{ step: "pause" }>
  | Readonly<{ step: "signal"; gate: string }>
  | Readonly<{ step: "await"; gate: string }>
  | Readonly<{ step: "issue"; operation: Plan; awaited: boolean }>;

type Plan =
  | Readonly<{ kind: "rootWrite" }>
  | Readonly<{
      kind: "transaction";
      steps: readonly Step[];
      commit: boolean;
    }>;

/** `steps` are issued from outside every frame. */
type Scenario = Readonly<{ name: string; steps: readonly Step[] }>;

const WRITE: Step = { step: "write" };
const PAUSE: Step = { step: "pause" };
const ROOT_WRITE: Plan = { kind: "rootWrite" };

function issue(operation: Plan, awaited = false): Step {
  return { step: "issue", operation, awaited };
}

function transaction(commit: boolean, steps: readonly Step[]): Plan {
  return { kind: "transaction", steps, commit };
}

const COUNTEREXAMPLE_ROLLBACK =
  "an unawaited root write issued inside a transaction body that then throws";
const COUNTEREXAMPLE_COMMIT =
  "an unawaited root write issued inside a transaction body that then commits";
const OUTSIDE_ROOT_WRITE =
  "a root write issued from outside while a transaction is open";
const CONCURRENT_TRANSACTIONS = "two concurrent transactions";
const SEQUENTIAL_OPERATIONS = "operations issued one after another";
const SHORT_INTERLEAVINGS = "short interleavings";

const SCENARIOS: readonly Scenario[] = [
  {
    name: COUNTEREXAMPLE_ROLLBACK,
    steps: [issue(transaction(false, [WRITE, issue(ROOT_WRITE), WRITE]))],
  },
  {
    name: COUNTEREXAMPLE_COMMIT,
    steps: [issue(transaction(true, [WRITE, issue(ROOT_WRITE), WRITE]))],
  },
  {
    name: OUTSIDE_ROOT_WRITE,
    steps: [
      issue(
        transaction(true, [
          WRITE,
          { step: "signal", gate: "open" },
          { step: "await", gate: "issued" },
          PAUSE,
          WRITE,
        ]),
      ),
      { step: "await", gate: "open" },
      issue(ROOT_WRITE),
      { step: "signal", gate: "issued" },
    ],
  },
  {
    name: CONCURRENT_TRANSACTIONS,
    steps: [
      issue(transaction(true, [WRITE, PAUSE, WRITE])),
      issue(transaction(false, [WRITE, PAUSE, WRITE])),
    ],
  },
  {
    name: SEQUENTIAL_OPERATIONS,
    steps: [
      issue(transaction(true, [WRITE, WRITE])),
      PAUSE,
      PAUSE,
      issue(ROOT_WRITE),
      PAUSE,
      PAUSE,
      issue(transaction(false, [WRITE])),
    ],
  },
];

type RecordedDefect = Readonly<{
  defect: string;
  /**
   * Of a named scenario: the contract's invariants its behaviour violates,
   * each checked alone, in the order the model configuration lists them.
   */
  violates?: readonly string[];
}>;

const UNHELD_FRAME =
  "A frame does not hold the shared connection from BEGIN to COMMIT: another operation's BEGIN and statements run inside the open transaction, are committed or rolled back with it, and that operation's own COMMIT then finds no transaction.";

/**
 * What every recorded scenario shows: a statement in another frame's
 * transaction, a BEGIN inside an open one, and an operation reporting the
 * outcome it asked for though its COMMIT or ROLLBACK found no transaction.
 * Where one side commits and the other rolls back, an operation's report also
 * contradicts what happened to its writes (`Atomic`).
 */
const UNHELD_FRAME_VIOLATES = [
  "NoForeignStatement",
  "NoNestedBegin",
  "OwnOutcome",
] as const;

/**
 * Recorded defects. Each must break the contract and be a behaviour of
 * `per-statement-queue`; remove the entry when the defect is fixed.
 */
const KNOWN_NONCONFORMANCE: Readonly<Record<string, RecordedDefect>> = {
  [COUNTEREXAMPLE_ROLLBACK]: {
    defect: UNHELD_FRAME,
    violates: [...UNHELD_FRAME_VIOLATES, "Atomic"],
  },
  [COUNTEREXAMPLE_COMMIT]: {
    defect: UNHELD_FRAME,
    violates: UNHELD_FRAME_VIOLATES,
  },
  [OUTSIDE_ROOT_WRITE]: {
    defect: UNHELD_FRAME,
    violates: UNHELD_FRAME_VIOLATES,
  },
  [CONCURRENT_TRANSACTIONS]: {
    defect: UNHELD_FRAME,
    violates: [...UNHELD_FRAME_VIOLATES, "Atomic"],
  },
  [SHORT_INTERLEAVINGS]: { defect: UNHELD_FRAME },
};

class BodyRollback extends Error {}

interface Gate {
  opened: Promise<void>;
  open: () => void;
}

class Gates {
  readonly #gates = new Map<string, Gate>();

  #gate(name: string): Gate {
    const existing = this.#gates.get(name);
    if (existing !== undefined) return existing;
    const resolvers: (() => void)[] = [];
    const opened = new Promise<void>((resolve) => {
      resolvers.push(resolve);
    });
    const created: Gate = {
      opened,
      open: () => {
        for (const resolve of resolvers) resolve();
      },
    };
    this.#gates.set(name, created);
    return created;
  }

  open(name: string): void {
    this.#gate(name).open();
  }

  opened(name: string): Promise<void> {
    return this.#gate(name).opened;
  }
}

let session: PGlite;

beforeAll(async () => {
  session = await PGlite.create();
  const { backend } = openStore(session);
  await requireDefined(backend.bootstrapTables)();
});

afterAll(async () => {
  await session.close();
});

async function resetSession(): Promise<void> {
  await session.exec("ROLLBACK");
  const tables = await session.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = current_schema() and table_type = 'BASE TABLE' and table_name <> 'typegraph_base_schema_versions'",
  );
  await session.exec(
    `TRUNCATE ${tables.rows.map((row) => `"${row.table_name.replaceAll('"', '""')}"`).join(", ")} CASCADE`,
  );
}

/** The name of the `ordinal`th row an operation writes. */
function rowName(marker: string, ordinal: number): string {
  return `${marker}-row-${ordinal}`;
}

const ROW_MARKER = /^(.+)-row-\d+$/u;

async function presentMarkers(): Promise<ReadonlySet<string>> {
  const { rows } = await session.query<{ name: string }>(
    "select props->>'name' as name from typegraph_nodes",
  );
  return new Set(
    rows.flatMap((row) => {
      const marker = ROW_MARKER.exec(row.name)?.[1];
      return marker === undefined ? [] : [marker];
    }),
  );
}

async function record(steps: readonly Step[]): Promise<OwnershipTrace> {
  await resetSession();
  const { store, tap } = openStore(session);
  const trace = new OwnershipTrace(tap);
  const gates = new Gates();
  const settled: Promise<unknown>[] = [];

  function issueOperation(
    plan: Plan,
    parent: OpSlot | typeof OUTSIDE,
    awaited: boolean,
  ): Promise<unknown> {
    const issued = trace.issue({
      parent,
      awaited,
      run: ({ slot, marker }) =>
        plan.kind === "rootWrite" ?
          store.nodes.Item.create({ name: rowName(marker, 1) })
        : store.transaction(async (tx) => {
            await runSteps(plan.steps, slot, (ordinal) =>
              tx.nodes.Item.create({ name: rowName(marker, ordinal) }),
            );
            if (!plan.commit) throw new BodyRollback();
          }),
    });
    settled.push(issued.settled);
    return issued.settled;
  }

  async function runSteps(
    body: readonly Step[],
    issuer: OpSlot | typeof OUTSIDE,
    write: ((ordinal: number) => Promise<unknown>) | undefined,
  ): Promise<void> {
    const writes = body.filter((step) => step.step === "write");
    for (const step of body) {
      switch (step.step) {
        case "write": {
          await write?.(writes.indexOf(step) + 1);
          break;
        }
        case "pause": {
          await delay(PAUSE_MS);
          break;
        }
        case "signal": {
          gates.open(step.gate);
          break;
        }
        case "await": {
          await gates.opened(step.gate);
          break;
        }
        case "issue": {
          const settlement = issueOperation(
            step.operation,
            issuer,
            step.awaited,
          );
          if (step.awaited) await settlement;
          break;
        }
      }
    }
  }

  trace.attach();
  try {
    await runSteps(steps, OUTSIDE, undefined);
    // Operations issue operations, so the list grows while it is awaited.
    for (const settlement of settled) await settlement;
  } finally {
    trace.detach();
  }
  trace.verify(await presentMarkers());
  return trace;
}

type Verdict = Readonly<{
  contract: boolean;
  perStatementQueue: boolean;
  faults: readonly string[];
  /** Only of a named scenario: the invariants its behaviour violates. */
  violates?: readonly string[];
  report?: string;
}>;

/** Is the trace a behaviour of the weakened rule at all. */
const WEAKENED_BEHAVIOUR = {
  mutant: "per-statement-queue",
  invariants: "none",
} as const satisfies CheckOptions;

function behaviourVerdict(trace: OwnershipTrace): Verdict {
  return {
    contract: trace.check("wait").status === "conforms",
    perStatementQueue:
      trace.check("wait", WEAKENED_BEHAVIOUR).status === "conforms",
    faults: trace.faults,
  };
}

/** The contract's invariants the trace violates as a behaviour of the weakened rule. */
function violatedInvariants(trace: OwnershipTrace): readonly string[] {
  return OWNERSHIP_INVARIANTS.filter((invariant) => {
    const result = trace.check("wait", {
      mutant: "per-statement-queue",
      invariants: [invariant],
    });
    return result.status === "invariant" && result.name === invariant;
  });
}

function describeTrace(trace: OwnershipTrace): string {
  return [
    `reported: ${JSON.stringify(trace.reports)}`,
    `contract (refuse): ${trace.check("refuse").status}`,
    `contract (wait): ${trace.check("wait").status}`,
    `per-statement-queue: ${describeConformance(trace.check("wait", WEAKENED_BEHAVIOUR), trace.observations)}`,
  ].join("\n");
}

const CONFORMS: Verdict = {
  contract: true,
  perStatementQueue: true,
  faults: [],
  violates: [],
};

function expectedVerdict(name: string): Verdict {
  const defect = KNOWN_NONCONFORMANCE[name];
  return defect === undefined ? CONFORMS : (
      { ...CONFORMS, contract: false, violates: defect.violates ?? [] }
    );
}

const outerBodyStep: fc.Arbitrary<Step> = fc.oneof(
  fc.constant(WRITE),
  fc.constant(PAUSE),
  fc.boolean().map((awaited) => issue(ROOT_WRITE, awaited)),
  fc
    .tuple(fc.boolean(), fc.boolean())
    .map(([commit, awaited]) => issue(transaction(commit, [WRITE]), awaited)),
);

const outsideOperation: fc.Arbitrary<Plan> = fc.oneof(
  fc.constant(ROOT_WRITE),
  fc.boolean().map((commit) => transaction(commit, [WRITE, PAUSE, WRITE])),
);

/**
 * One transaction whose body writes, pauses and issues operations, and at
 * most one more operation issued from outside while it runs: within the
 * operation slots of the conformance configuration.
 */
const shortInterleaving: fc.Arbitrary<readonly Step[]> = fc
  .tuple(
    fc.boolean(),
    fc.array(outerBodyStep, { minLength: 1, maxLength: 3 }),
    fc.array(fc.constant(PAUSE), { maxLength: 2 }),
    fc.option(outsideOperation, { nil: undefined }),
  )
  .map(([commit, body, pauses, outside]) => [
    issue(transaction(commit, body)),
    ...pauses,
    ...(outside === undefined ? [] : [issue(outside)]),
  ]);

describe("ConnectionOwnership conformance (PostgreSQL, one shared connection)", () => {
  it.each(SCENARIOS)("$name", async ({ name, steps }) => {
    const trace = await record(steps);
    const expected = expectedVerdict(name);
    const actual: Verdict = {
      ...behaviourVerdict(trace),
      violates: violatedInvariants(trace),
    };
    expect(
      isDeepStrictEqual(actual, expected) ? actual : (
        { ...actual, report: describeTrace(trace) }
      ),
    ).toEqual(expected);
  });

  it(`${SHORT_INTERLEAVINGS} are behaviours of the recorded rule`, async () => {
    let brokeContract = 0;
    await fc.assert(
      fc.asyncProperty(shortInterleaving, async (steps) => {
        const trace = await record(steps);
        const actual = behaviourVerdict(trace);
        if (!actual.contract) brokeContract += 1;
        expect(
          actual.perStatementQueue && actual.faults.length === 0 ?
            { perStatementQueue: true, faults: [] }
          : { ...actual, report: describeTrace(trace) },
        ).toEqual({ perStatementQueue: true, faults: [] });
      }),
      { numRuns: PROPERTY_RUNS, seed: PROPERTY_SEED },
    );
    expect(brokeContract > 0).toBe(SHORT_INTERLEAVINGS in KNOWN_NONCONFORMANCE);
  });
});
