/**
 * Records what the real SQLite backend does on its one connection and checks
 * each recording against specs/ConnectionOwnership.tla under the "wait"
 * design, which is how a SQLite store write meets a held connection: issued
 * from outside the open frame it waits for the frame to complete, and issued
 * from the frame's own body it is refused.
 *
 * A script {@link knownGap} names is a recorded gap between the code and that
 * design: its check must fail, so closing the gap fails this test until the
 * entry is removed. Each gap also pins whether the recording conforms to the
 * "refuse" design instead; no other recording is checked against it.
 */
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import type BetterSqlite3 from "better-sqlite3";
import type { Observation } from "everystate";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { createStoreWithSchema } from "../../src";
import type * as SqliteExecution from "../../src/backend/drizzle/execution/sqlite-execution";
import type { SqliteExecutionAdapter } from "../../src/backend/drizzle/execution/sqlite-execution";
import { sql } from "../../src/query/sql-fragment";
import { requireDefined } from "../../src/utils/presence";
import { propertyRuns } from "../property/run-budget";
import {
  conformOwnership,
  type Design,
  type IssuedOperation,
  type OpSlot,
  OUTSIDE,
  OwnershipTrace,
} from "./connection-ownership-trace";
import { graph, seed } from "./session-scenarios";
import { sqliteTap } from "./session-taps";
import { describeConformance } from "./session-trace";

/** Every SQLite execution adapter built, in order. */
const built = vi.hoisted(() => ({ adapters: [] as object[] }));

vi.mock(
  "../../src/backend/drizzle/execution/sqlite-execution",
  async (importOriginal) => {
    const original = await importOriginal<typeof SqliteExecution>();
    return {
      ...original,
      createSqliteExecutionAdapter(
        ...args: Parameters<typeof original.createSqliteExecutionAdapter>
      ) {
        const adapter = original.createSqliteExecutionAdapter(...args);
        built.adapters.push(adapter);
        return adapter;
      },
    };
  },
);

const DESIGNS = ["wait", "refuse"] as const satisfies readonly Design[];
const PROBE_TABLE = "root_probe";
const BODY_FAILED = "body failed";

/**
 * A root operation, as the tap shows it on SQLite:
 *  - `create`: a store write, which is its own BEGIN .. COMMIT (a frame);
 *  - `direct`: one autocommit statement on the connection-shared adapter's
 *    general handle (a direct statement).
 */
type RootOperation = "create" | "direct";

type Step =
  | Readonly<{ step: "write" }>
  /** Issued by the frame's body, and awaited by it or not. */
  | Readonly<{ step: "from-body"; operation: RootOperation; awaited: boolean }>
  /** Issued by another async chain while the body waits for it to start. */
  | Readonly<{ step: "from-outside"; operation: RootOperation }>;

type Script = Readonly<{
  steps: readonly Step[];
  commit: boolean;
  /** Issued from outside as the frame's COMMIT or ROLLBACK reaches the driver. */
  duringEnd?: RootOperation;
}>;

type Scenario = Readonly<{ name: string; script: Script }>;

const UNAWAITED_ROOT_WRITE: readonly Step[] = [
  { step: "from-body", operation: "create", awaited: false },
  { step: "write" },
];

const SCENARIOS: readonly Scenario[] = [
  {
    name: "an unawaited root write from a body that then throws",
    script: { steps: UNAWAITED_ROOT_WRITE, commit: false },
  },
  {
    name: "an unawaited root write from a body that then commits",
    script: { steps: UNAWAITED_ROOT_WRITE, commit: true },
  },
  {
    name: "an awaited root write from the body",
    script: {
      steps: [{ step: "from-body", operation: "create", awaited: true }],
      commit: true,
    },
  },
  {
    name: "a root direct statement from the body",
    script: {
      steps: [
        { step: "from-body", operation: "direct", awaited: false },
        { step: "write" },
      ],
      commit: true,
    },
  },
  {
    name: "a root write from outside while the frame is open",
    script: {
      steps: [{ step: "from-outside", operation: "create" }, { step: "write" }],
      commit: true,
    },
  },
  {
    name: "a root direct statement from outside while the frame is open",
    script: {
      steps: [{ step: "from-outside", operation: "direct" }, { step: "write" }],
      commit: false,
    },
  },
  {
    name: "a root write from outside as the frame's COMMIT is sent",
    script: { steps: [], commit: true, duringEnd: "create" },
  },
  {
    name: "a root direct statement from outside as the frame's COMMIT is sent",
    script: { steps: [], commit: true, duringEnd: "direct" },
  },
  {
    name: "a root direct statement from outside as the frame's ROLLBACK is sent",
    script: { steps: [], commit: false, duringEnd: "direct" },
  },
];

type KnownGap = Readonly<{
  gap: string;
  /** Whether the recording conforms to the "refuse" design instead. */
  conformsToRefuse: boolean;
}>;

/**
 * Where the SQLite backend is known to leave the "wait" design, by what a
 * script contains. One entry per recorded gap; a script with none must
 * conform.
 *
 * A statement on the connection-shared adapter's general handle is not a
 * store write. While the frame's body runs it is sent inside the frame's
 * transaction, which neither design allows; once the body has settled it is
 * refused, which is the "refuse" design. A script that also has a store write
 * wait for the frame then conforms to neither.
 */
function knownGap(script: Script): KnownGap | undefined {
  const directWhileBodyRuns = script.steps.some(
    (step) => step.step !== "write" && step.operation === "direct",
  );
  if (directWhileBodyRuns) {
    return {
      gap: "a direct statement on the general handle runs inside the open frame's transaction",
      conformsToRefuse: false,
    };
  }
  if (script.duringEnd === "direct") {
    const writeWaits = script.steps.some(
      (step) => step.step === "from-outside" && step.operation === "create",
    );
    return {
      gap: "a direct statement issued from outside after the body settled is refused instead of waiting",
      conformsToRefuse: !writeWaits,
    };
  }
  return undefined;
}

async function openSession() {
  const before = built.adapters.length;
  const { backend, db } = createLocalSqliteBackend();
  // The connection-shared adapter: the first one the backend builds.
  const shared = requireDefined(
    built.adapters[before],
  ) as SqliteExecutionAdapter;
  const [store] = await createStoreWithSchema(graph, backend);
  const database = (db as unknown as { $client: BetterSqlite3.Database })
    .$client;
  await seed(store);
  database.exec(`CREATE TABLE ${PROBE_TABLE} (id TEXT PRIMARY KEY)`);
  return { store, shared, database };
}

type Session = Awaited<ReturnType<typeof openSession>>;

function presentMarkers(database: BetterSqlite3.Database): ReadonlySet<string> {
  const rows = database
    .prepare(
      `SELECT id FROM typegraph_nodes WHERE deleted_at IS NULL UNION ALL SELECT id FROM ${PROBE_TABLE}`,
    )
    .all() as { id: string }[];
  return new Set(rows.map((row) => row.id));
}

function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function record(script: Script): Promise<OwnershipTrace> {
  const { store, shared, database }: Session = await openSession();
  const trace = new OwnershipTrace(sqliteTap(database));
  const roots: IssuedOperation[] = [];

  function issueRoot(
    operation: RootOperation,
    parent: OpSlot | typeof OUTSIDE,
    awaited: boolean,
  ): IssuedOperation {
    const issued = trace.issue({
      parent,
      awaited,
      run: ({ marker }) =>
        operation === "create" ?
          store.nodes.Person.create({ email: `${marker}@x` }, { id: marker })
        : shared.handle.run(
            sql.raw(`INSERT INTO ${PROBE_TABLE} (id) VALUES ('${marker}')`),
          ),
    });
    roots.push(issued);
    return issued;
  }

  trace.attach();
  try {
    const frame = trace.issue({
      parent: OUTSIDE,
      awaited: false,
      run: ({ slot, marker, bodySettled }) =>
        store.transaction(async (tx) => {
          try {
            await tx.nodes.Person.create(
              { email: `${marker}@x` },
              { id: marker },
            );
            for (const [index, step] of script.steps.entries()) {
              switch (step.step) {
                case "write": {
                  await tx.nodes.Company.create({ name: `${marker}-${index}` });
                  break;
                }
                case "from-body": {
                  const issued = issueRoot(step.operation, slot, step.awaited);
                  if (step.awaited) await issued.settled;
                  break;
                }
                case "from-outside": {
                  setImmediate(() => {
                    issueRoot(step.operation, OUTSIDE, false);
                  });
                  await nextTurn();
                  break;
                }
              }
            }
            if (!script.commit) throw new Error(BODY_FAILED);
          } finally {
            bodySettled();
          }
        }),
    });
    const { duringEnd } = script;
    if (duringEnd !== undefined) {
      trace.beforeEnd(frame.slot, () => {
        issueRoot(duringEnd, OUTSIDE, false);
      });
    }
    await frame.settled;
    await Promise.all(roots.map((root) => root.settled));
  } finally {
    trace.detach();
  }
  trace.verify(presentMarkers(database));
  return trace;
}

type Verdict = Readonly<{
  design: Design;
  conforms: boolean;
  report?: string;
}>;

/**
 * The verdicts the ledger expects and the ones earned: under "wait" for every
 * script, and under "refuse" for a recorded gap.
 */
function verdicts(script: Script, trace: OwnershipTrace) {
  const known = knownGap(script);
  const expected: Verdict[] = [
    { design: "wait", conforms: known === undefined },
  ];
  if (known !== undefined) {
    expected.push({ design: "refuse", conforms: known.conformsToRefuse });
  }
  const actual = expected.map((verdict): Verdict => {
    const result = trace.check(verdict.design);
    const conforms = result.status === "conforms";
    return conforms === verdict.conforms ?
        verdict
      : {
          design: verdict.design,
          conforms,
          report: [
            known?.gap ?? "not a recorded gap",
            `reported: ${JSON.stringify(trace.reports)}`,
            describeConformance(result, trace.observations),
          ].join("\n"),
        };
  });
  return { expected, actual };
}

const rootOperation = fc.constantFrom<RootOperation>("create", "direct");
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.constant({ step: "write" } as const),
  fc.record({
    step: fc.constant("from-body" as const),
    operation: rootOperation,
    awaited: fc.boolean(),
  }),
  fc.record({
    step: fc.constant("from-outside" as const),
    operation: rootOperation,
  }),
);
// One frame, at most two operations issued while its body runs and one as it
// ends: within the operation slots of the conformance configuration.
const MAX_STEPS = 2;
const script: fc.Arbitrary<Script> = fc
  .record({
    steps: fc.array(step, { maxLength: MAX_STEPS }),
    commit: fc.boolean(),
    duringEnd: fc.option(rootOperation, { nil: undefined }),
  })
  .map(({ duringEnd, ...rest }) =>
    duringEnd === undefined ? rest : { ...rest, duringEnd },
  );
const PROPERTY_RUNS = propertyRuns({ ci: 30, local: 30 });

const FRAME_OPENED = {
  action: "Issue",
  params: ["o1", OUTSIDE, "frame", false],
  state: {
    phase: { o1: "open", "...": 0 },
    reported: { "...": 0 },
    engine: "o1",
  },
} as const satisfies Observation;
const DIRECT_SENT_INSIDE_FRAME = {
  action: "Issue",
  params: ["o2", OUTSIDE, "direct", false],
  state: {
    phase: { o1: "open", o2: "sent", "...": 0 },
    reported: { "...": 0 },
    engine: "o1",
  },
} as const satisfies Observation;
const DIRECT_REFUSED = {
  ...DIRECT_SENT_INSIDE_FRAME,
  state: {
    phase: { o1: "open", o2: "issued", "...": 0 },
    reported: { o2: "refused", "...": 0 },
    engine: "o1",
  },
} as const satisfies Observation;

describe("ConnectionOwnership conformance (SQLite)", () => {
  it.each(SCENARIOS)("$name", async (scenario) => {
    const trace = await record(scenario.script);
    const { expected, actual } = verdicts(scenario.script, trace);
    expect(trace.faults).toEqual([]);
    expect(actual).toEqual(expected);
  });

  it("holds for generated interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(script, async (generated) => {
        const trace = await record(generated);
        const { expected, actual } = verdicts(generated, trace);
        expect(trace.faults).toEqual([]);
        expect(actual).toEqual(expected);
      }),
      { numRuns: PROPERTY_RUNS },
    );
  });

  it.each(DESIGNS)(
    "rejects a direct statement sent inside another frame's transaction (%s)",
    (design) => {
      expect(
        conformOwnership([FRAME_OPENED, DIRECT_REFUSED], design).status,
      ).toBe(design === "refuse" ? "conforms" : "mismatch");
      expect(
        conformOwnership([FRAME_OPENED, DIRECT_SENT_INSIDE_FRAME], design)
          .status,
      ).toBe("mismatch");
    },
  );
});
