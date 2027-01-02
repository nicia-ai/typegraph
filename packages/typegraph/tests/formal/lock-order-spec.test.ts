/**
 * Model-checks specs/LockOrder.tla: the order concurrent PostgreSQL
 * transactions take their locks in, and whether it can leave them waiting on
 * each other.
 *
 * Every `specs/LockOrder*.cfg` must be deadlock-free.  {@link KNOWN_DEADLOCKS} is the
 * ledger of what the code does today instead, each entry with the wait cycle
 * the checker returns for it. An entry that stops deadlocking fails this
 * suite: the fix deletes it in the same diff. Each mutant weakens one rule
 * the code does keep, and the checker must find the deadlock.
 *
 * The model is bound to the code by reading, not by a recorded trace: a wait
 * cycle needs two live PostgreSQL sessions, and the spec's ASSUMPTIONS name
 * what it takes from PostgreSQL without a documented guarantee. Two parts of
 * the order are observed on a live server instead: the edge rows
 * (`tests/backends/postgres/edge-write-lock-order.test.ts`) and the uniqueness
 * claims (`tests/backends/postgres/claim-acquisition-order.test.ts`).
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { check } from "everystate";
import { describe, expect, it } from "vitest";

import { requireDefined } from "../../src/utils/presence";

const SPEC_DIR = path.resolve(import.meta.dirname, "../../specs");
const SPEC_ROOT = "LockOrder";
const SPEC_MODULES = {
  [SPEC_ROOT]: readFileSync(path.join(SPEC_DIR, `${SPEC_ROOT}.tla`), "utf8"),
};
const DEADLOCK_FREE = "DeadlockFree";
const WAITING_VARIABLE = "waiting";
const TWO_TRANSACTIONS = "t1, t2";
/**
 * The widest configuration has well over 100,000 states, and a mutant's
 * violation can lie near the end of that search. A checker that shares the
 * machine with other test workers needs far more than the default 15 s.
 */
const MODEL_CHECK_TIMEOUT_MS = 180_000;

const SAFE_CONFIGS = [
  "LockOrderWriters.cfg",
  "LockOrderEdgeUpdates.cfg",
  "LockOrderRecordedWriters.cfg",
  "LockOrderRecordedEdges.cfg",
  "LockOrderClear.cfg",
  "LockOrderClaimDrainNowait.cfg",
  "LockOrderEnablementDrainNowait.cfg",
  "LockOrderBatchEndpointsSorted.cfg",
  "LockOrderBatchEndpointsFirst.cfg",
  "LockOrderFulltextRebuild.cfg",
  "LockOrderVectorDrop.cfg",
  "LockOrderNodeRestores.cfg",
  "LockOrderNodeSets.cfg",
  "LockOrderProposed.cfg",
] as const;
const NODE_CLAIM_CONFIG = "LockOrderClaimedNodeCreates.cfg";
const NO_CROSS_FAMILY_WAITS = "NoCrossFamilyWaits";
const CLAIMS_BEFORE_IDS = {
  constant: "NodeBatchClaims",
  value: '"before-ids"',
} as const;
type ConfigName = (typeof SAFE_CONFIGS)[number] | typeof NODE_CLAIM_CONFIG;

function readConfig(configName: ConfigName): string {
  return readFileSync(path.join(SPEC_DIR, configName), "utf8");
}

/** `config` with the one-line constant `name` set to the TLA+ text `value`. */
function withConstant(config: string, name: string, value: string): string {
  const assignment = new RegExp(`^  ${name} = .*$`, "m");
  expect(config, `the configuration assigns ${name}`).toMatch(assignment);
  return config.replace(assignment, `  ${name} = ${value}`);
}

function withFamilies(config: string, families: readonly string[]): string {
  const assignment = /^ {2}Families = \{[^}]*\}$/m;
  expect(config, "the configuration assigns Families").toMatch(assignment);
  return config.replace(
    assignment,
    `  Families = {${families.map((family) => `"${family}"`).join(", ")}}`,
  );
}

function checkSpec(config: string) {
  return check({ root: SPEC_ROOT, modules: SPEC_MODULES, config });
}

type WaitEdge = readonly [
  waiter: string,
  resource: readonly [lockClass: string, relation: string, key: string],
  mode: string,
  holder: string,
];

function describeResource([lockClass, relation, key]: WaitEdge[1]): string {
  return lockClass === "table" ?
      `table ${relation}`
    : `${lockClass} ${relation} ${key}`;
}

/**
 * The waits in the last state of a counterexample, read from the spec's
 * `waiting` variable: a set of tuples of strings, which is JSON once TLA+'s
 * brackets are replaced.
 */
function finalWaits(outcome: ReturnType<typeof checkSpec>): readonly string[] {
  const variableIndex = outcome.model.vars.findIndex(
    (variable) => variable.name === WAITING_VARIABLE,
  );
  const lastState = requireDefined(
    outcome.result.trace?.at(-1),
    "a violated invariant returns a trace",
  );
  const waiting = requireDefined(
    lastState.state[variableIndex],
    `the spec declares ${WAITING_VARIABLE}`,
  );
  const edges = JSON.parse(
    waiting.replaceAll(/<<|\{/g, "[").replaceAll(/>>|\}/g, "]"),
  ) as readonly WaitEdge[];
  return edges
    .map(
      ([waiter, resource, mode, holder]) =>
        `${waiter} waits for ${mode} on ${describeResource(resource)}, held by ${holder}`,
    )
    .toSorted();
}

type KnownDeadlock = Readonly<{
  /** What the code does today, and where. */
  gap: string;
  /** The configuration that supplies the rest of the scenario. */
  config: ConfigName;
  /** The design constant for today's code, when it differs from the configuration. */
  today?: Readonly<{ constant: string; value: string }>;
  /** The two families of the cycle. */
  families: readonly [string, string];
  /** The wait cycle the checker returns: the shortest one. */
  cycle: readonly string[];
}>;

const KNOWN_DEADLOCKS: Readonly<Record<string, KnownDeadlock>> = {
  "root node batch beside a post-insert uniqueness claim": {
    gap:
      "The atomic create program in operation-backend-core.ts acquires claims before inserting absent node IDs. " +
      "The singleton in operations/node-projections.ts inserts its node before attempting its post-insert claim. " +
      "A live PostgreSQL run observed both transaction-ID waits and aborted the batch with SQLSTATE 40P01.",
    config: NODE_CLAIM_CONFIG,
    today: CLAIMS_BEFORE_IDS,
    families: ["ClaimedNodeBatch", "ClaimedNodeSingleton"],
    cycle: [
      "ClaimedNodeBatch waits for UNIQUE INSERT on unique nodes user-2, held by ClaimedNodeSingleton",
      "ClaimedNodeSingleton waits for UNIQUE INSERT on unique node_uniques beta, held by ClaimedNodeBatch",
    ],
  },
  "two application-sequenced creates beside a post-insert uniqueness claim": {
    gap:
      "An application can keep the first create's claim and await another ID in the same callback. " +
      "A live PostgreSQL run observed the reciprocal transaction-ID waits and the Store reported a typed conflict. " +
      "Ordering a single root batch does not remove this application-controlled cycle.",
    config: NODE_CLAIM_CONFIG,
    families: ["ClaimedNodeCallback", "ClaimedNodeSingleton"],
    cycle: [
      "ClaimedNodeCallback waits for UNIQUE INSERT on unique nodes user-2, held by ClaimedNodeSingleton",
      "ClaimedNodeSingleton waits for UNIQUE INSERT on unique node_uniques beta, held by ClaimedNodeCallback",
    ],
  },
};

type MutantExpectation = Readonly<{
  mutant: string;
  /** The rule the mutant weakens. */
  rule: string;
  config: ConfigName;
}>;

const MUTANTS: readonly MutantExpectation[] = [
  {
    mutant: "single-claims-in-declaration-order",
    rule: "a write of one node takes its uniqueness claims in the order a batch does",
    config: "LockOrderNodeRestores.cfg",
  },
  {
    mutant: "claims-by-target-alone",
    rule: "a restore takes claims on a shared axis first, as a create must",
    config: "LockOrderNodeRestores.cfg",
  },
  {
    mutant: "restores-claim-after-creates",
    rule: "a batch takes the claims of the nodes it restores with those of the nodes it creates",
    config: "LockOrderNodeSets.cfg",
  },
  {
    mutant: "set-rows-in-input-order",
    rule: "a set written one row at a time locks its rows in id order, whatever order it names them in",
    config: "LockOrderNodeSets.cfg",
  },
  {
    mutant: "set-claims-row-by-row",
    rule: "a set written one row at a time takes every claim before its first row",
    config: "LockOrderNodeSets.cfg",
  },
  {
    mutant: "node-batch-claims-before-ids",
    rule: "the proposed root node batch reserves absent IDs before taking post-insert uniqueness claims",
    config: NODE_CLAIM_CONFIG,
  },
  {
    mutant: "enablement-drain-blocks",
    rule: "identity enablement releases the schema row before waiting for writers",
    config: "LockOrderEnablementDrainNowait.cfg",
  },
  {
    mutant: "delete-in-input-order",
    rule: "a node delete locks its rows in (kind, id) order",
    config: "LockOrderWriters.cfg",
  },
  {
    mutant: "edge-updates-in-input-order",
    rule: "an update of several edges locks their rows in id order",
    config: "LockOrderEdgeUpdates.cfg",
  },
  {
    mutant: "edge-deletes-in-scan-order",
    rule: "a delete of several edges locks their rows in id order",
    config: "LockOrderEdgeUpdates.cfg",
  },
  {
    mutant: "connected-edges-in-scan-order",
    rule: "a node delete locks the edges it removes in id order",
    config: "LockOrderEdgeUpdates.cfg",
  },
  {
    mutant: "edge-row-before-its-endpoints",
    rule: "an edge update that may lock its endpoints locks them before the edge row",
    config: "LockOrderEdgeUpdates.cfg",
  },
  {
    mutant: "identity-before-graph-write",
    rule: "the graph-write lock is taken before the identity lock",
    config: "LockOrderWriters.cfg",
  },
  {
    mutant: "clock-holder-drains-history",
    rule: "a clock holder takes no history table lock that conflicts with a commit waiting for the clock",
    config: "LockOrderWriters.cfg",
  },
  {
    mutant: "autocommit-clock-before-graph-write",
    rule: "a create that records its history in one statement takes the graph-write lock before the clock",
    config: "LockOrderRecordedWriters.cfg",
  },
  {
    mutant: "autocommit-clock-before-its-row",
    rule: "a create that records its history in one statement takes its row's id before the clock",
    config: "LockOrderRecordedWriters.cfg",
  },
  {
    mutant: "autocommit-clock-before-its-row",
    rule: "an update that records its history in one statement locks its row before the clock",
    config: "LockOrderRecordedEdges.cfg",
  },
  {
    mutant: "autocommit-endpoints-in-input-order",
    rule: "an edge that records its history in one statement locks its endpoints in (kind, id) order",
    config: "LockOrderRecordedEdges.cfg",
  },
  {
    mutant: "erase-clock-before-its-rows",
    rule: "an erasure locks its rows before the clock",
    config: "LockOrderRecordedEdges.cfg",
  },
  {
    mutant: "erase-rows-before-graph-write",
    rule: "an erasure takes the graph-write lock before its rows",
    config: "LockOrderRecordedEdges.cfg",
  },
  {
    mutant: "erase-identity-before-graph-write",
    rule: "an erasure takes the identity lock after the graph-write lock",
    config: "LockOrderProposed.cfg",
  },
  {
    mutant: "clear-drain-blocks",
    rule: "clear() takes its table locks NOWAIT",
    config: "LockOrderClear.cfg",
  },
  {
    mutant: "claim-drain-share",
    rule: "the provenance claim's table lock is self-exclusive",
    config: "LockOrderClaimDrainNowait.cfg",
  },
  {
    mutant: "batch-chunks-in-input-order",
    rule: "an edge batch locks its endpoints across statement chunks before inserting",
    config: "LockOrderBatchEndpointsSorted.cfg",
  },
  {
    mutant: "batch-claims-before-endpoints",
    rule: "a claimed edge batch holds its endpoints before locking a claim",
    config: "LockOrderBatchEndpointsFirst.cfg",
  },
  {
    mutant: "batch-endpoints-in-input-order",
    rule: "an edge batch locks its endpoints in (kind, id) order",
    config: "LockOrderBatchEndpointsSorted.cfg",
  },
  {
    mutant: "rebuild-drain-blocks",
    rule: "a full-text rebuild that may drop the shared table never waits for its writers while it holds the schema row",
    config: "LockOrderFulltextRebuild.cfg",
  },
  {
    mutant: "rebuild-indexes-under-the-schema-row",
    rule: "a full-text rebuild that keeps the shared table runs its index DDL before it takes the schema row",
    config: "LockOrderFulltextRebuild.cfg",
  },
  {
    mutant: "vector-drop-drain-blocks",
    rule: "a removal that drops a vector table never waits for a session that uses it while it holds the schema row or a node row",
    config: "LockOrderVectorDrop.cfg",
  },
  {
    mutant: "vector-drop-drains-first",
    rule: "a removal locks the vector table after its last row lock",
    config: "LockOrderVectorDrop.cfg",
  },
];

describe("LockOrder spec", () => {
  for (const configName of SAFE_CONFIGS) {
    it(
      `is deadlock-free under ${configName}`,
      () => {
        const { result } = checkSpec(readConfig(configName));
        expect(result).toMatchObject({ status: "ok", queue: 0 });
        expect(result.distinct).toBeGreaterThan(1000);
      },
      MODEL_CHECK_TIMEOUT_MS,
    );
  }

  it("is deadlock-free when root node batches reserve absent IDs before post-insert claims", () => {
    const { result } = checkSpec(readConfig(NODE_CLAIM_CONFIG));
    expect(result).toMatchObject({ status: "ok", queue: 0 });
    expect(result.distinct).toBeGreaterThan(100);
  });

  it("allows contention between two claim-first root node batches without a cycle", () => {
    const bothBatches = withConstant(
      withFamilies(readConfig(NODE_CLAIM_CONFIG), [
        "ClaimedNodeBatch",
        "ClaimedNodeBatchContender",
      ]),
      CLAIMS_BEFORE_IDS.constant,
      CLAIMS_BEFORE_IDS.value,
    );
    expect(checkSpec(bothBatches).result).toMatchObject({
      status: "ok",
      queue: 0,
    });

    const witness = checkSpec(
      `${bothBatches}INVARIANT ${NO_CROSS_FAMILY_WAITS}\n`,
    );
    expect(witness.result).toMatchObject({
      status: "invariant",
      name: NO_CROSS_FAMILY_WAITS,
    });
    expect(finalWaits(witness)).toEqual([
      expect.stringContaining("on unique node_uniques beta"),
    ]);
  });

  it("lets a disjoint singleton proceed under the application callback's held keys", () => {
    const disjoint = withFamilies(readConfig(NODE_CLAIM_CONFIG), [
      "ClaimedNodeCallback",
      "ClaimedNodeDisjoint",
    ]);
    const { result } = checkSpec(
      `${disjoint}INVARIANT ${NO_CROSS_FAMILY_WAITS}\n`,
    );
    expect(result).toMatchObject({ status: "ok", queue: 0 });
  });

  for (const [name, known] of Object.entries(KNOWN_DEADLOCKS)) {
    it(`still deadlocks today: ${name}`, () => {
      const isolated = withConstant(
        withFamilies(readConfig(known.config), known.families),
        "Txs",
        `{${TWO_TRANSACTIONS}}`,
      );
      const today =
        known.today === undefined ?
          isolated
        : withConstant(isolated, known.today.constant, known.today.value);
      const outcome = checkSpec(today);
      expect(
        { status: outcome.result.status, name: outcome.result.name },
        `${known.gap} If this no longer deadlocks, delete the entry from KNOWN_DEADLOCKS.`,
      ).toEqual({ status: "invariant", name: DEADLOCK_FREE });
      expect(finalWaits(outcome)).toEqual(known.cycle);
    });
  }

  for (const { mutant, rule, config } of MUTANTS) {
    it(
      `catches mutant ${mutant}: ${rule}`,
      () => {
        const { result } = checkSpec(
          withConstant(readConfig(config), "Mutant", `"${mutant}"`),
        );
        expect({ status: result.status, name: result.name }).toEqual({
          status: "invariant",
          name: DEADLOCK_FREE,
        });
      },
      MODEL_CHECK_TIMEOUT_MS,
    );
  }
});
