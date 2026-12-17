/**
 * Model-checks specs/LockOrder.tla: the order concurrent PostgreSQL
 * transactions take their locks in, and whether it can leave them waiting on
 * each other.
 *
 * Every `specs/LockOrder*.cfg` must be deadlock-free. Four of them carry a
 * proposed change the code does not make yet; {@link KNOWN_DEADLOCKS} is the
 * ledger of what the code does today instead, each entry with the wait cycle
 * the checker returns for it. An entry that stops deadlocking fails this
 * suite: the fix deletes it in the same diff. Each mutant weakens one rule
 * the code does keep, and the checker must find the deadlock.
 *
 * The model is bound to the code by reading, not by a recorded trace: a wait
 * cycle needs two live PostgreSQL sessions, and the spec's ASSUMPTIONS name
 * what it takes from PostgreSQL without a documented guarantee.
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
/** The widest configuration has about 100,000 states; the default is 15 s. */
const EXHAUSTIVE_CHECK_TIMEOUT_MS = 60_000;

const SAFE_CONFIGS = [
  "LockOrderWriters.cfg",
  "LockOrderClear.cfg",
  "LockOrderClaimDrainNowait.cfg",
  "LockOrderEnablementDrainNowait.cfg",
  "LockOrderBatchEndpointsSorted.cfg",
  "LockOrderBatchEndpointsFirst.cfg",
  "LockOrderProposed.cfg",
] as const;
type ConfigName = (typeof SAFE_CONFIGS)[number];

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
  /** The configuration that carries the proposed change. */
  fixedBy: ConfigName;
  /** The design constant, and the value that is today's code. */
  today: Readonly<{ constant: string; value: string }>;
  /** The two families of the cycle. */
  families: readonly [string, string];
  /** The wait cycle the checker returns: the shortest one. */
  cycle: readonly string[];
}>;

const KNOWN_DEADLOCKS: Readonly<Record<string, KnownDeadlock>> = {
  "provenance claim against a writer that deletes edges before nodes": {
    gap: "drainUnfencedRowWriters (graph-merge/provenance-store.ts) takes one blocking LOCK TABLE nodes, edges IN SHARE ROW EXCLUSIVE MODE; a hard delete on any graph removes edges, then node rows.",
    fixedBy: "LockOrderClaimDrainNowait.cfg",
    today: { constant: "ClaimDrain", value: '"blocking"' },
    families: ["ProvenanceClaim", "NodeHardDeleteBatch"],
    cycle: [
      "NodeHardDeleteBatch waits for ROW EXCLUSIVE on table nodes, held by ProvenanceClaim",
      "ProvenanceClaim waits for SHARE ROW EXCLUSIVE on table edges, held by NodeHardDeleteBatch",
    ],
  },
  "provenance claim against a fused write on its own graph": {
    gap: "The claim holds its graph's schema row FOR UPDATE when it requests the table lock; a fused INSERT on that graph holds ROW EXCLUSIVE on its target before it waits for the schema row.",
    fixedBy: "LockOrderClaimDrainNowait.cfg",
    today: { constant: "ClaimDrain", value: '"blocking"' },
    families: ["ProvenanceClaim", "FusedNodeCreateOther"],
    cycle: [
      "FusedNodeCreateOther waits for FOR SHARE on row schema_versions g2, held by ProvenanceClaim",
      "ProvenanceClaim waits for SHARE ROW EXCLUSIVE on table nodes, held by FusedNodeCreateOther",
    ],
  },
  "identity enablement against a fused write": {
    gap: "lockIdentityEnablementNodes (identity/service-read.ts) takes a blocking LOCK TABLE nodes IN SHARE MODE inside the schema commit, which holds the schema row FOR UPDATE; a fused INSERT (buildInsertNodeWithSchemaFence) holds ROW EXCLUSIVE on nodes before it waits for that row.",
    fixedBy: "LockOrderEnablementDrainNowait.cfg",
    today: { constant: "EnablementDrain", value: '"blocking"' },
    families: ["IdentityEnablement", "FusedNodeCreate"],
    cycle: [
      "FusedNodeCreate waits for FOR SHARE on row schema_versions g1, held by IdentityEnablement",
      "IdentityEnablement waits for SHARE on table nodes, held by FusedNodeCreate",
    ],
  },
  "edge batch endpoints in input order against a sorted node delete": {
    gap: "buildInsertEdgesBatchWithSchemaFenceStatement (backend/drizzle/operations/edges.ts) locks each input row's source, then its target, in VALUES order; a node delete locks its rows in (kind, id) order.",
    fixedBy: "LockOrderBatchEndpointsSorted.cfg",
    today: { constant: "BatchEndpoints", value: '"input"' },
    families: ["EdgeBatchDescending", "NodeHardDeleteBatch"],
    cycle: [
      "EdgeBatchDescending waits for FOR KEY SHARE on row nodes n1, held by NodeHardDeleteBatch",
      "NodeHardDeleteBatch waits for FOR UPDATE on row nodes n2, held by EdgeBatchDescending",
    ],
  },
  "edge batch claims before endpoints against a node delete": {
    gap: "executeAtomicEdgeBatch (backend/drizzle/operation-backend-core.ts) runs its claim statements before the INSERT that locks the endpoints; hardDeleteNode locks the node row, then purges the claims of its edges.",
    fixedBy: "LockOrderBatchEndpointsFirst.cfg",
    today: { constant: "BatchClaims", value: '"before-endpoints"' },
    families: ["EdgeBatchAscending", "NodeHardDeleteBatch"],
    cycle: [
      "EdgeBatchAscending waits for FOR KEY SHARE on row nodes n1, held by NodeHardDeleteBatch",
      "NodeHardDeleteBatch waits for FOR UPDATE on row claims c1, held by EdgeBatchAscending",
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
    mutant: "delete-in-input-order",
    rule: "a node delete locks its rows in (kind, id) order",
    config: "LockOrderWriters.cfg",
  },
  {
    mutant: "identity-before-graph-write",
    rule: "the graph-write lock is taken before the identity lock",
    config: "LockOrderWriters.cfg",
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
      EXHAUSTIVE_CHECK_TIMEOUT_MS,
    );
  }

  for (const [name, known] of Object.entries(KNOWN_DEADLOCKS)) {
    it(`still deadlocks today: ${name}`, () => {
      const today = withConstant(
        withConstant(
          withFamilies(readConfig(known.fixedBy), known.families),
          "Txs",
          `{${TWO_TRANSACTIONS}}`,
        ),
        known.today.constant,
        known.today.value,
      );
      const outcome = checkSpec(today);
      expect(
        { status: outcome.result.status, name: outcome.result.name },
        `${known.gap} If this no longer deadlocks, delete the entry from KNOWN_DEADLOCKS.`,
      ).toEqual({ status: "invariant", name: DEADLOCK_FREE });
      expect(finalWaits(outcome)).toEqual(known.cycle);
    });
  }

  for (const { mutant, rule, config } of MUTANTS) {
    it(`catches mutant ${mutant}: ${rule}`, () => {
      const { result } = checkSpec(
        withConstant(readConfig(config), "Mutant", `"${mutant}"`),
      );
      expect({ status: result.status, name: result.name }).toEqual({
        status: "invariant",
        name: DEADLOCK_FREE,
      });
    });
  }
});
