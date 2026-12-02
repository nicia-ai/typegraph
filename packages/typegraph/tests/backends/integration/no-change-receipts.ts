/**
 * Every no-change receipt the bundled adapter mints is true, on every backend.
 *
 * A receipt (`src/backend/no-change-receipt.ts`) is evidence that a refused or
 * declined member call left the database byte-identical. Each branch of
 * `NO_CHANGE_BRANCHES` is driven here by a call to the transaction backend's
 * own member inside `backend.transaction()`: every graph-scoped relation is
 * read before and after the call, timestamps included, and must be identical,
 * and the receipt must be consumable for exactly that member and those
 * arguments. `PROOFS` is keyed by the branch union, so a branch without a proof
 * does not compile, and `tests/no-change-receipt-ratchet.test.ts` keeps the
 * union equal to the branches the source mints.
 *
 * The negative controls run the neighbouring calls that DO write (a claimed
 * edge, a mixed batch, a created row) and assert no receipt is minted and the
 * snapshot differs, so an identical snapshot is not an artefact of the harness.
 *
 * Where a branch depends on an engine capability the lanes do not share (the
 * fused node claim create and edge claim create exist only on PostgreSQL), the
 * case states the outcome each dialect must produce.
 */
/* eslint-disable vitest/no-standalone-expect -- every proof body runs inside an `it` registered below. */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStore, defineGraph, defineNode } from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import {
  NO_CHANGE_BRANCHES,
  type NoChangeBranch,
  type NoChangeReceipt,
  takeNoChangeReceipt,
} from "../../../src/backend/no-change-receipt";
import type {
  ClaimEdgeCardinalityParams,
  GraphBackend,
  GraphCommand,
  GraphCommandExecutionContext,
  GraphCommandPort,
  InsertEdgeParams,
  InsertNodeParams,
  InsertUniqueParams,
  TransactionBackend,
} from "../../../src/backend/types";
import {
  TransactionDoomedError,
  TransactionRolledBackError,
  UniquenessError,
} from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";
import {
  sameRows,
  snapshotGraphTables,
  tableDiff,
  type TableRows,
} from "../../helpers/graph-table-snapshot";
import {
  buildEdgeCreatePathGraph,
  type EdgeCreatePathStore,
  ITEM,
  nextEdgeCreatePathGraphId,
  PART,
  seedEdgeCreatePathGraph,
  WHOLE,
} from "./edge-create-path-fixture";
import type { IntegrationTestContext } from "./test-context";

/** A member that is not the one the receipt was minted for. */
function unrelatedMember(): Promise<void> {
  return Promise.resolve();
}

const TRANSACTION_CONTEXT: GraphCommandExecutionContext = {
  session: "transaction",
  coordination: "none",
};
const STALE_SCHEMA_VERSION = 9999;
const UNIQUE_CONSTRAINT = "no_change_name";

type Settled<Result> =
  | Readonly<{ ok: true; value: Result }>
  | Readonly<{ ok: false; error: unknown }>;

type Attempt<Result> = Readonly<{
  settled: Settled<Result>;
  receipt: NoChangeReceipt | undefined;
}>;

type Observation<Result> = Readonly<{
  attempt: Attempt<Result>;
  before: TableRows;
  after: TableRows | undefined;
}>;

type ProofHarness = Readonly<{
  context: IntegrationTestContext;
  store: EdgeCreatePathStore;
  graphId: string;
  /** The graph's active schema version, read before any transaction opens. */
  schemaVersion: number;
  /** Runs `call` on the transaction backend, snapshotting around it. */
  observe: <Result>(
    call: (transaction: TransactionBackend) => Promise<Attempt<Result>>,
    options?: Readonly<{ readAfter?: boolean }>,
  ) => Promise<Observation<Result>>;
}>;

type Proof = Readonly<{
  name: string;
  run: (harness: ProofHarness) => Promise<void>;
}>;

async function settle<Result>(
  run: () => Promise<Result>,
): Promise<Settled<Result>> {
  try {
    return { ok: true, value: await run() };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

/**
 * Runs `member` and consumes the receipt it left on its error, or on the
 * `subjectOf` of its result, as the gateway will: for that member and exactly
 * the submitted arguments.
 */
async function callMember<Result>(
  member: object,
  submitted: readonly object[],
  run: () => Promise<Result>,
  subjectOf: (result: Result) => unknown = (result) => result,
): Promise<Attempt<Result>> {
  const settled = await settle(run);
  const subject = settled.ok ? subjectOf(settled.value) : settled.error;
  return { settled, receipt: takeNoChangeReceipt(subject, submitted, member) };
}

function expectIdentical(
  observation: Observation<unknown>,
  branch: NoChangeBranch,
): void {
  expect(observation.attempt.receipt?.branch ?? "no receipt").toBe(branch);
  const { before, after } = observation;
  expect(after).toBeDefined();
  expect(tableDiff(before, requireDefined(after))).toEqual([]);
}

function failedWith(observation: Observation<unknown>): unknown {
  const { settled } = observation.attempt;
  if (settled.ok) throw new Error("the call was expected to throw");
  return settled.error;
}

function valueOf<Result>(observation: Observation<Result>): Result {
  const { settled } = observation.attempt;
  if (!settled.ok) throw settled.error as Error;
  return settled.value;
}

function expectNoReceipt(observation: Observation<unknown>): void {
  expect(observation.attempt.receipt).toBeUndefined();
}

function expectWrote(observation: Observation<unknown>): void {
  expectNoReceipt(observation);
  expect(sameRows(observation.before, requireDefined(observation.after))).toBe(
    false,
  );
}

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

function sourceClaim(
  graphId: string,
  edgeId: string,
  from: typeof ITEM.a | typeof ITEM.c,
  to: typeof ITEM.d,
): ClaimEdgeCardinalityParams {
  return {
    graphId,
    direction: "source",
    cardinality: "one",
    edgeKind: "mxSource",
    edgeId,
    fromKind: from.kind,
    fromId: from.id,
    toKind: to.kind,
    toId: to.id,
  };
}

/** `a` already holds the `mxSource` source axis through `s-ab`. */
function heldSourceClaim(graphId: string, edgeId: string) {
  return sourceClaim(graphId, edgeId, ITEM.a, ITEM.d);
}

/** `c` holds no `mxSource` source axis. */
function freeSourceClaim(graphId: string, edgeId: string) {
  return sourceClaim(graphId, edgeId, ITEM.c, ITEM.d);
}

/** `a` also holds the `mxBoth` source axis through `b-ab`. */
function heldBothClaim(
  graphId: string,
  edgeId: string,
): ClaimEdgeCardinalityParams {
  return {
    ...heldSourceClaim(graphId, edgeId),
    edgeKind: "mxBoth",
  };
}

function compositionClaim(
  graphId: string,
  edgeId: string,
): ClaimEdgeCardinalityParams {
  return {
    graphId,
    direction: "source",
    cardinality: "oneActive",
    edgeKind: "mxMember",
    edgeId,
    fromKind: PART.p2.kind,
    fromId: PART.p2.id,
    toKind: WHOLE.w1.kind,
    toId: WHOLE.w1.id,
    scope: {
      kind: "composition",
      holders: [{ edgeKind: "mxMember", partSide: "from" }],
    },
  };
}

function uniqueParams(
  graphId: string,
  key: string,
  nodeId: string,
): InsertUniqueParams {
  return {
    graphId,
    nodeKind: "MxItem",
    constraintName: UNIQUE_CONSTRAINT,
    key,
    nodeId,
    concreteKind: "MxItem",
  };
}

function nodeParams(graphId: string, id: string): InsertNodeParams {
  return { graphId, kind: "MxItem", id, props: {} };
}

function edgeParams(
  graphId: string,
  id: string,
  from: { kind: string; id: string },
  to: { kind: string; id: string },
  kind = "mxPlain",
): InsertEdgeParams {
  return {
    graphId,
    id,
    kind,
    fromKind: from.kind,
    fromId: from.id,
    toKind: to.kind,
    toId: to.id,
    props: { label: id },
  };
}

/** A claimless live incumbent on `p2`'s composition axis, beneath the store. */
async function plantClaimlessCompositionIncumbent(
  harness: ProofHarness,
): Promise<void> {
  await harness.store.backend.insertEdge(
    edgeParams(harness.graphId, "raw-incumbent", PART.p2, WHOLE.w2, "mxMember"),
  );
}

/** Claims `holder` of `key` for another owner, outside any transaction. */
async function plantUniqueHolder(
  harness: ProofHarness,
  keys: readonly string[],
): Promise<void> {
  for (const key of keys) {
    await harness.store.backend.insertUnique(
      uniqueParams(harness.graphId, key, `holder-${key}`),
    );
  }
}

// ---------------------------------------------------------------------------
// Proofs, one list per branch
// ---------------------------------------------------------------------------

const PROOFS: Readonly<Record<NoChangeBranch, readonly Proof[]>> = {
  "insert-unique.foreign-holder": [
    {
      name: "refuses a key a different live owner holds",
      async run(harness) {
        await plantUniqueHolder(harness, ["k1"]);
        const params = uniqueParams(harness.graphId, "k1", "intruder");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertUnique);
          return callMember(member, [params], () => member(params));
        });
        expect(failedWith(observation)).toBeInstanceOf(UniquenessError);
        expectIdentical(observation, "insert-unique.foreign-holder");
      },
    },
  ],

  "insert-unique-batch.foreign-holder": [
    {
      name: "refuses a batch whose every key a different live owner holds",
      async run(harness) {
        await plantUniqueHolder(harness, ["k1", "k2"]);
        const entries = [
          uniqueParams(harness.graphId, "k1", "intruder-1"),
          uniqueParams(harness.graphId, "k2", "intruder-2"),
        ];
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertUniqueBatch);
          return callMember(member, entries, () => member(entries));
        });
        expect(failedWith(observation)).toBeInstanceOf(UniquenessError);
        expectIdentical(observation, "insert-unique-batch.foreign-holder");
      },
    },
  ],

  "edge-claim.refused": [
    {
      name: "claimEdgeCardinality refused by the holder of the axis",
      async run(harness) {
        const params = heldSourceClaim(harness.graphId, "new");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinality);
          return callMember(member, [params], () => member(params));
        });
        expect(valueOf(observation)).toMatchObject({ status: "refused" });
        expectIdentical(observation, "edge-claim.refused");
      },
    },
    {
      name: "claimEdgeCardinalityBatch refused by the holders of every axis",
      async run(harness) {
        const entries = [
          heldSourceClaim(harness.graphId, "new-1"),
          heldBothClaim(harness.graphId, "new-2"),
        ];
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinalityBatch);
          return callMember(member, entries, () => member(entries));
        });
        expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
          "refused",
          "refused",
        ]);
        expectIdentical(observation, "edge-claim.refused");
      },
    },
    {
      name: "claimEdgeCardinality refused by a claimless incumbent writes no claim row",
      async run(harness) {
        await plantClaimlessCompositionIncumbent(harness);
        const params = compositionClaim(harness.graphId, "new");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinality);
          return callMember(member, [params], () => member(params));
        });
        expect(valueOf(observation)).toEqual({
          status: "refused",
          holderEdgeId: "raw-incumbent",
        });
        expectIdentical(observation, "edge-claim.refused");
      },
    },
    {
      name: "claimEdgeCardinalityBatch refused by a claimless incumbent writes no claim row",
      async run(harness) {
        await plantClaimlessCompositionIncumbent(harness);
        const entries = [compositionClaim(harness.graphId, "new")];
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinalityBatch);
          return callMember(member, entries, () => member(entries));
        });
        expect(valueOf(observation)).toEqual([
          { status: "refused", holderEdgeId: "raw-incumbent" },
        ]);
        expectIdentical(observation, "edge-claim.refused");
      },
    },
    {
      name: "claimEdgeCardinalityBatch refused by an incumbent for one entry and a holder for the other",
      async run(harness) {
        await plantClaimlessCompositionIncumbent(harness);
        const entries = [
          compositionClaim(harness.graphId, "new-1"),
          heldSourceClaim(harness.graphId, "new-2"),
        ];
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinalityBatch);
          return callMember(member, entries, () => member(entries));
        });
        expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
          "refused",
          "refused",
        ]);
        expectIdentical(observation, "edge-claim.refused");
      },
    },
  ],

  "edge-claim-guarded.refused": [
    {
      name: "claimEdgeCardinalityGuarded refused by the live edge occupying the axis writes no claim row",
      async run(harness) {
        const params = heldSourceClaim(harness.graphId, "new");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinalityGuarded);
          return callMember(member, [params], () => member(params));
        });
        expect(valueOf(observation)).toEqual({
          status: "refused",
          holderEdgeId: "s-ab",
        });
        expectIdentical(observation, "edge-claim-guarded.refused");
      },
    },
    {
      name: "claimEdgeCardinalityGuarded refused by a claimless composition incumbent writes no claim row",
      async run(harness) {
        await plantClaimlessCompositionIncumbent(harness);
        const params = compositionClaim(harness.graphId, "new");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.claimEdgeCardinalityGuarded);
          return callMember(member, [params], () => member(params));
        });
        expect(valueOf(observation)).toEqual({
          status: "refused",
          holderEdgeId: "raw-incumbent",
        });
        expectIdentical(observation, "edge-claim-guarded.refused");
      },
    },
  ],

  "node-claim-fused.conflict": [
    {
      name: "a fused node create refused by a live claim holder reads its refusal before writing",
      async run(harness) {
        const command = await captureClaimedNodeCreate(harness);
        if (command === undefined) {
          // Only PostgreSQL fuses node claims into the insert; the Store's
          // create on every other engine claims through insertUnique.
          expect(harness.store.backend.dialect).not.toBe("postgres");
          return;
        }
        const observation = await harness.observe((tx) => {
          const member = tx.commands.execute;
          return callMember(member, [command], () =>
            member(command, TRANSACTION_CONTEXT),
          );
        });
        expect(failedWith(observation)).toBeInstanceOf(UniquenessError);
        expectIdentical(observation, "node-claim-fused.conflict");
      },
    },
  ],

  "command.unsupported": [
    {
      name: "node.create declines claims under a schema fence",
      async run(harness) {
        const command: GraphCommand = {
          kind: "node.create",
          plan: {
            entity: "node",
            params: nodeParams(harness.graphId, "fenced-claim"),
            idGenerated: false,
            mode: {
              kind: "schema-fenced",
              schemaFence: {
                graphId: harness.graphId,
                expectedVersion: harness.schemaVersion,
              },
            },
            claims: [
              {
                axis: "MxItem",
                constraintName: UNIQUE_CONSTRAINT,
                key: "k",
                placement: "pre-insert",
                verdict: {
                  kind: "uniqueness",
                  probeAxes: ["MxItem"],
                  fields: ["label"],
                },
              },
            ],
            projections: [],
          },
        };
        await proveCommandUnsupported(harness, command);
      },
    },
    {
      name: "edge.create declines a two-axis claim plan",
      async run(harness) {
        const edge = edgeParams(
          harness.graphId,
          "two-axes",
          ITEM.c,
          ITEM.d,
          "mxBoth",
        );
        const command: GraphCommand = {
          kind: "edge.create",
          plan: {
            entity: "edge",
            params: edge,
            cardinalityClaims: [
              {
                ...freeSourceClaim(harness.graphId, edge.id),
                edgeKind: "mxBoth",
              },
              {
                ...freeSourceClaim(harness.graphId, edge.id),
                edgeKind: "mxBoth",
                direction: "target",
                cardinality: "one",
              },
            ],
          },
        };
        await proveCommandUnsupported(harness, command);
      },
    },
    {
      name: "edge.converge-create declines a plan that owes claims",
      async run(harness) {
        const edge = edgeParams(
          harness.graphId,
          "converge-claims",
          ITEM.c,
          ITEM.d,
          "mxIdentitySource",
        );
        const command: GraphCommand = {
          kind: "edge.converge-create",
          plan: {
            entity: "edge",
            params: edge,
            cardinalityClaims: [
              {
                ...freeSourceClaim(harness.graphId, edge.id),
                edgeKind: "mxIdentitySource",
              },
            ],
          },
          match: {
            kind: "durable",
            identity: { name: "mx-label", key: "converge-claims" },
          },
        };
        await proveCommandUnsupported(harness, command);
      },
    },
  ],

  "command.rejected": [
    {
      name: "node.create under a stale schema fence selects no row",
      async run(harness) {
        const command: GraphCommand = {
          kind: "node.create",
          plan: {
            entity: "node",
            params: nodeParams(harness.graphId, "stale-fence"),
            idGenerated: false,
            mode: {
              kind: "schema-fenced",
              schemaFence: {
                graphId: harness.graphId,
                expectedVersion: STALE_SCHEMA_VERSION,
              },
            },
            claims: [],
            projections: [],
          },
        };
        await proveCommandRejected(harness, command);
      },
    },
    {
      name: "edge.create to a tombstoned endpoint selects no row",
      async run(harness) {
        const command: GraphCommand = {
          kind: "edge.create",
          plan: {
            entity: "edge",
            params: edgeParams(harness.graphId, "to-dead", ITEM.c, ITEM.dead),
          },
        };
        await proveCommandRejected(harness, command);
      },
    },
    {
      name: "edge.create under a stale schema fence selects no row",
      async run(harness) {
        const command: GraphCommand = {
          kind: "edge.create",
          plan: {
            entity: "edge",
            params: edgeParams(harness.graphId, "stale-edge", ITEM.c, ITEM.d),
            schemaFence: {
              graphId: harness.graphId,
              expectedVersion: STALE_SCHEMA_VERSION,
            },
          },
        };
        await proveCommandRejected(harness, command);
      },
    },
    {
      name: "edge.create onto an occupied cardinality axis selects no row",
      async run(harness) {
        const edge = edgeParams(
          harness.graphId,
          "occupied",
          ITEM.a,
          ITEM.d,
          "mxSource",
        );
        const command: GraphCommand = {
          kind: "edge.create",
          plan: {
            entity: "edge",
            params: edge,
            cardinalityClaims: [heldSourceClaim(harness.graphId, edge.id)],
          },
        };
        // Only PostgreSQL fuses the claim into the insert; elsewhere the port
        // declines before any statement.
        const outcome = await proveCommandOutcome(harness, command);
        expect(outcome).toBe(
          harness.store.backend.dialect === "postgres" ?
            "rejected"
          : "unsupported",
        );
      },
    },
    {
      name: "edge.converge-create to a tombstoned endpoint selects no row",
      async run(harness) {
        const edge = {
          ...edgeParams(
            harness.graphId,
            "converge-dead",
            ITEM.c,
            ITEM.dead,
            "mxIdentity",
          ),
          matchIdentity: { name: "mx-label", key: "converge-dead" },
        };
        const command: GraphCommand = {
          kind: "edge.converge-create",
          plan: { entity: "edge", params: edge },
          match: {
            kind: "durable",
            identity: { name: "mx-label", key: "converge-dead" },
          },
        };
        await proveCommandRejected(harness, command);
      },
    },
  ],

  "command.found": [
    {
      name: "edge.converge-create on a live durable identity returns its owner",
      async run(harness) {
        const owner = requireDefined(
          await harness.store.backend.getEdge(harness.graphId, "i-ab"),
        );
        const identity = {
          name: requireDefined(owner.match_identity_name),
          key: requireDefined(owner.match_identity_key),
        };
        const command: GraphCommand = {
          kind: "edge.converge-create",
          plan: {
            entity: "edge",
            params: {
              ...edgeParams(
                harness.graphId,
                "converge-found",
                ITEM.a,
                ITEM.b,
                "mxIdentity",
              ),
              matchIdentity: identity,
            },
          },
          match: { kind: "durable", identity },
        };
        const observation = await harness.observe((tx) => {
          const member = tx.commands.execute;
          return callMember(member, [command], () =>
            member(command, TRANSACTION_CONTEXT),
          );
        });
        expect(valueOf(observation)).toMatchObject({
          outcome: "found",
          row: { id: "i-ab" },
        });
        expectIdentical(observation, "command.found");
      },
    },
  ],

  "node-insert-if-absent.occupied": [
    {
      name: "insertNodeIfAbsent on an occupied id",
      async run(harness) {
        const params = nodeParams(harness.graphId, ITEM.a.id);
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertNodeIfAbsent);
          return callMember(
            member,
            [params],
            () => member(params),
            () => params,
          );
        });
        expect(valueOf(observation)).toBeUndefined();
        expectIdentical(observation, "node-insert-if-absent.occupied");
      },
    },
  ],

  "node-insert-schema-fence.refused": [
    {
      name: "insertNodeIfAbsentWithSchemaFence on an occupied id",
      async run(harness) {
        const params = nodeParams(harness.graphId, ITEM.a.id);
        const expectedVersion = harness.schemaVersion;
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertNodeIfAbsentWithSchemaFence);
          return callMember(
            member,
            [params],
            () => member(params, { graphId: harness.graphId, expectedVersion }),
            () => params,
          );
        });
        expect(valueOf(observation)).toBeUndefined();
        expectIdentical(observation, "node-insert-schema-fence.refused");
      },
    },
    {
      name: "insertNodeIfAbsentWithSchemaFence under a stale fence",
      async run(harness) {
        const params = nodeParams(harness.graphId, "fresh-id");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertNodeIfAbsentWithSchemaFence);
          return callMember(
            member,
            [params],
            () =>
              member(params, {
                graphId: harness.graphId,
                expectedVersion: STALE_SCHEMA_VERSION,
              }),
            () => params,
          );
        });
        expect(valueOf(observation)).toBeUndefined();
        expectIdentical(observation, "node-insert-schema-fence.refused");
      },
    },
    {
      name: "insertNodeWithSchemaFence under a stale fence",
      async run(harness) {
        const params = nodeParams(harness.graphId, "fresh-id");
        const observation = await harness.observe((tx) => {
          const member = requireDefined(tx.insertNodeWithSchemaFence);
          return callMember(
            member,
            [params],
            () =>
              member(params, {
                graphId: harness.graphId,
                expectedVersion: STALE_SCHEMA_VERSION,
              }),
            () => params,
          );
        });
        expect(valueOf(observation)).toBeUndefined();
        expectIdentical(observation, "node-insert-schema-fence.refused");
      },
    },
  ],

  "node-insert.duplicate-key": duplicateKeyProofs(),

  "edge-insert.duplicate-key": edgeDuplicateKeyProofs(),

  "node-update.no-row": [
    {
      name: "updateNode on an id no live node holds",
      async run(harness) {
        const params = {
          graphId: harness.graphId,
          kind: "MxItem",
          id: "absent",
          props: {},
        };
        const observation = await harness.observe((tx) => {
          const member = tx.updateNode;
          return callMember(member, [params], () => member(params));
        });
        expect(failedWith(observation)).toMatchObject({
          details: { reason: "no_row_returned" },
        });
        expectIdentical(observation, "node-update.no-row");
      },
    },
  ],

  "edge-update.no-row": [
    {
      name: "updateEdge on an id no live edge holds",
      async run(harness) {
        const params = {
          graphId: harness.graphId,
          id: "absent",
          props: {},
        };
        const observation = await harness.observe((tx) => {
          const member = tx.updateEdge;
          return callMember(member, [params], () => member(params));
        });
        expect(failedWith(observation)).toMatchObject({
          details: { reason: "no_row_returned" },
        });
        expectIdentical(observation, "edge-update.no-row");
      },
    },
  ],
};

/**
 * Proves the edge duplicate-key branch for one edge insert member: the
 * seeded `e-ab` id, inserted again for another kind and endpoints, is a
 * PRIMARY KEY refusal.
 */
async function proveEdgeDuplicateKey(
  harness: ProofHarness,
  call: (
    tx: TransactionBackend,
    params: InsertEdgeParams,
  ) => Promise<Attempt<unknown>>,
): Promise<void> {
  const params = edgeParams(harness.graphId, "e-ab", ITEM.c, ITEM.d);
  const aborts = duplicateKeyAbortsTransaction(harness);
  const observation = await harness.observe((tx) => call(tx, params), {
    readAfter: !aborts,
  });
  expect(failedWith(observation)).toMatchObject({
    details: { reason: "duplicate_key" },
  });
  if (aborts) {
    // PostgreSQL ends the transaction on the violation: not a no-change
    // refusal, so no receipt exists to consume.
    expectNoReceipt(observation);
    return;
  }
  expectIdentical(observation, "edge-insert.duplicate-key");
}

function edgeDuplicateKeyProofs(): readonly Proof[] {
  return [
    {
      name: "insertEdge on an occupied id",
      run: (harness) =>
        proveEdgeDuplicateKey(harness, (tx, params) => {
          const member = tx.insertEdge;
          return callMember(member, [params], () => member(params));
        }),
    },
    {
      name: "insertEdgeNoReturn on an occupied id",
      run: (harness) =>
        proveEdgeDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertEdgeNoReturn);
          return callMember(member, [params], () => member(params));
        }),
    },
    {
      name: "insertEdgesBatch on an occupied id",
      run: (harness) =>
        proveEdgeDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertEdgesBatch);
          return callMember(member, [params], () => member([params]));
        }),
    },
    {
      name: "insertEdgesBatchReturning on an occupied id",
      run: (harness) =>
        proveEdgeDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertEdgesBatchReturning);
          return callMember(member, [params], () => member([params]));
        }),
    },
  ];
}

/** Dialects whose engine aborts the transaction on a duplicate key. */
function duplicateKeyAbortsTransaction(harness: ProofHarness): boolean {
  return harness.store.backend.dialect === "postgres";
}

async function proveDuplicateKey(
  harness: ProofHarness,
  call: (
    tx: TransactionBackend,
    params: InsertNodeParams,
  ) => Promise<Attempt<unknown>>,
): Promise<void> {
  const params = nodeParams(harness.graphId, ITEM.a.id);
  const aborts = duplicateKeyAbortsTransaction(harness);
  const observation = await harness.observe((tx) => call(tx, params), {
    readAfter: !aborts,
  });
  expect(failedWith(observation)).toMatchObject({
    details: { reason: "duplicate_key" },
  });
  if (aborts) {
    // PostgreSQL ends the transaction on the violation: not a no-change
    // refusal, so no receipt exists to consume.
    expectNoReceipt(observation);
    return;
  }
  expectIdentical(observation, "node-insert.duplicate-key");
}

function duplicateKeyProofs(): readonly Proof[] {
  return [
    {
      name: "insertNode on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx, params) => {
          const member = tx.insertNode;
          return callMember(member, [params], () => member(params));
        }),
    },
    {
      name: "insertNodeNoReturn on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertNodeNoReturn);
          return callMember(member, [params], () => member(params));
        }),
    },
    {
      name: "insertNodesBatch on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertNodesBatch);
          return callMember(member, [params], () => member([params]));
        }),
    },
    {
      name: "insertNodesBatchReturning on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertNodesBatchReturning);
          return callMember(member, [params], () => member([params]));
        }),
    },
    {
      name: "insertNodeWithSchemaFence on an occupied id",
      run: (harness) =>
        proveDuplicateKey(harness, (tx, params) => {
          const member = requireDefined(tx.insertNodeWithSchemaFence);
          return callMember(member, [params], () =>
            member(params, {
              graphId: harness.graphId,
              expectedVersion: harness.schemaVersion,
            }),
          );
        }),
    },
  ];
}

async function proveCommandOutcome(
  harness: ProofHarness,
  command: GraphCommand,
): Promise<"unsupported" | "rejected"> {
  const observation = await harness.observe((tx) => {
    const member = tx.commands.execute;
    return callMember(member, [command], () =>
      member(command, TRANSACTION_CONTEXT),
    );
  });
  const { outcome } = valueOf(observation);
  if (outcome !== "unsupported" && outcome !== "rejected") {
    throw new Error(`the command was expected to refuse, got ${outcome}`);
  }
  expectIdentical(observation, `command.${outcome}`);
  return outcome;
}

async function proveCommandUnsupported(
  harness: ProofHarness,
  command: GraphCommand,
): Promise<void> {
  expect(await proveCommandOutcome(harness, command)).toBe("unsupported");
}

async function proveCommandRejected(
  harness: ProofHarness,
  command: GraphCommand,
): Promise<void> {
  expect(await proveCommandOutcome(harness, command)).toBe("rejected");
}

// ---------------------------------------------------------------------------
// A fused node claim create, captured from the Store
// ---------------------------------------------------------------------------

const ClaimedPerson = defineNode("ClaimedPerson", {
  schema: z.object({ name: z.string() }),
});

/**
 * The `node.create` command the Store sends for a unique-constrained node that
 * a live node already holds, captured from a real create so the claim plan is
 * the Store's own.
 */
async function captureClaimedNodeCreate(
  harness: ProofHarness,
): Promise<GraphCommand | undefined> {
  const graph = defineGraph({
    id: nextEdgeCreatePathGraphId("no_change_claimed_node"),
    nodes: {
      ClaimedPerson: {
        type: ClaimedPerson,
        unique: [
          {
            name: "claimed_person_name",
            fields: ["name"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
  });
  const claimedStore = await harness.context.createStore(graph);
  await claimedStore.nodes.ClaimedPerson.create({ name: "alice" });

  const sent: GraphCommand[] = [];
  const recording = createStore(
    graph,
    recordingCommands(claimedStore.backend, sent),
  );
  await expect(
    recording.transaction((tx) =>
      tx.nodes.ClaimedPerson.create({ name: "alice" }),
    ),
  ).rejects.toBeInstanceOf(UniquenessError);
  return sent.find(
    (candidate) =>
      candidate.kind === "node.create" && candidate.plan.claims.length > 0,
  );
}

function recordingCommands(
  base: GraphBackend,
  sink: GraphCommand[],
): GraphBackend {
  const decorate = (port: GraphCommandPort): GraphCommandPort => ({
    session: port.session,
    execute: (command, executionContext) => {
      sink.push(command);
      return port.execute(command, executionContext);
    },
  });
  return deriveBackend(base, {
    commands: decorate(base.commands),
    transaction: (run, options) =>
      base.transaction(
        (transaction) =>
          run(
            deriveBackend(transaction, {
              commands: decorate(transaction.commands),
            }),
          ),
        options,
      ),
  });
}

// ---------------------------------------------------------------------------
// Negative controls: neighbouring calls that write mint no receipt
// ---------------------------------------------------------------------------

const CONTROLS: readonly Proof[] = [
  {
    name: "a claimed edge claim writes its claim row and mints no receipt",
    async run(harness) {
      const params = freeSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) => {
        const member = requireDefined(tx.claimEdgeCardinality);
        return callMember(member, [params], () => member(params));
      });
      expect(valueOf(observation)).toEqual({ status: "claimed" });
      expectWrote(observation);
    },
  },
  {
    name: "a guarded claim that claims writes its claim row and mints no receipt",
    async run(harness) {
      const params = freeSourceClaim(harness.graphId, "new");
      const observation = await harness.observe((tx) => {
        const member = requireDefined(tx.claimEdgeCardinalityGuarded);
        return callMember(member, [params], () => member(params));
      });
      expect(valueOf(observation)).toEqual({ status: "claimed" });
      expectWrote(observation);
    },
  },
  {
    name: "a batch that claims one axis and is refused on the other mints no receipt",
    async run(harness) {
      const entries = [
        freeSourceClaim(harness.graphId, "new-1"),
        heldSourceClaim(harness.graphId, "new-2"),
      ];
      const observation = await harness.observe((tx) => {
        const member = requireDefined(tx.claimEdgeCardinalityBatch);
        return callMember(member, entries, () => member(entries));
      });
      expect(valueOf(observation).map((outcome) => outcome.status)).toEqual([
        "claimed",
        "refused",
      ]);
      expectWrote(observation);
    },
  },
  {
    name: "a unique batch that refuses one key and inserts the other mints no receipt",
    async run(harness) {
      await plantUniqueHolder(harness, ["k1"]);
      const entries = [
        uniqueParams(harness.graphId, "k1", "intruder"),
        uniqueParams(harness.graphId, "fresh", "newcomer"),
      ];
      const observation = await harness.observe((tx) => {
        const member = requireDefined(tx.insertUniqueBatch);
        return callMember(member, entries, () => member(entries));
      });
      expect(failedWith(observation)).toBeInstanceOf(UniquenessError);
      expectWrote(observation);
    },
  },
  {
    name: "insertNodeIfAbsent on a free id inserts and mints no receipt",
    async run(harness) {
      const params = nodeParams(harness.graphId, "free-id");
      const observation = await harness.observe((tx) => {
        const member = requireDefined(tx.insertNodeIfAbsent);
        return callMember(
          member,
          [params],
          () => member(params),
          () => params,
        );
      });
      expect(valueOf(observation)).toBeDefined();
      expectWrote(observation);
    },
  },
  {
    name: "a created edge command inserts and mints no receipt",
    async run(harness) {
      const command: GraphCommand = {
        kind: "edge.create",
        plan: {
          entity: "edge",
          params: edgeParams(harness.graphId, "made", ITEM.c, ITEM.d),
        },
      };
      const observation = await harness.observe((tx) => {
        const member = tx.commands.execute;
        return callMember(member, [command], () =>
          member(command, TRANSACTION_CONTEXT),
        );
      });
      expect(valueOf(observation)).toMatchObject({ outcome: "created" });
      expectWrote(observation);
    },
  },
  {
    name: "a receipt is consumed once, and only for its own member and arguments",
    async run(harness) {
      await plantUniqueHolder(harness, ["k1"]);
      const params = uniqueParams(harness.graphId, "k1", "intruder");
      const observation = await harness.observe(async (tx) => {
        const member = requireDefined(tx.insertUnique);
        const settled = await settle(() => member(params));
        if (settled.ok) throw new Error("the call was expected to throw");
        const taken = [
          takeNoChangeReceipt(settled.error, [params], unrelatedMember),
          takeNoChangeReceipt(settled.error, [params], member),
          takeNoChangeReceipt(settled.error, [params], member),
        ];
        expect(taken.map((receipt) => receipt?.branch)).toEqual([
          undefined,
          "insert-unique.foreign-holder",
          undefined,
        ]);
        return { settled, receipt: taken[1] };
      });
      expectIdentical(observation, "insert-unique.foreign-holder");
    },
  },
];

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

let proofCounter = 0;

export function registerNoChangeReceiptIntegrationTests(
  context: IntegrationTestContext,
): void {
  async function harnessFor(): Promise<ProofHarness> {
    proofCounter += 1;
    const graphId = nextEdgeCreatePathGraphId(`no_change_${proofCounter}`);
    const store = await context.createStore(buildEdgeCreatePathGraph(graphId));
    await seedEdgeCreatePathGraph(store);
    const root = store.backend;
    // Found outside any transaction: probing for a missing relation inside a
    // PostgreSQL transaction would abort it, and an awaited root call inside a
    // SQLite one would deadlock.
    await snapshotGraphTables(root, graphId);
    const schemaVersion = requireDefined(
      await root.getActiveSchema(graphId),
    ).version;
    return {
      context,
      store,
      graphId,
      schemaVersion,
      async observe<Result>(
        call: (transaction: TransactionBackend) => Promise<Attempt<Result>>,
        options: Readonly<{ readAfter?: boolean }> = {},
      ): Promise<Observation<Result>> {
        let observation: Observation<Result> | undefined;
        const aborted = options.readAfter === false;
        try {
          await root.transaction(async (transaction) => {
            const read = () =>
              snapshotGraphTables(transaction, graphId, {
                tableSource: root,
                timestamps: "exact",
              });
            const before = await read();
            const attempt = await call(transaction);
            observation = {
              attempt,
              before,
              after: aborted ? undefined : await read(),
            };
          });
        } catch (error: unknown) {
          // The engine ended the transaction itself, or TypeGraph observed the
          // abort and refused the commit; nothing is left to read.
          if (
            !aborted ||
            !(
              error instanceof TransactionRolledBackError ||
              error instanceof TransactionDoomedError
            )
          )
            throw error;
        }
        return requireDefined(observation);
      },
    };
  }

  describe("no-change receipts", () => {
    describe.each(NO_CHANGE_BRANCHES)("%s", (branch) => {
      it.each(PROOFS[branch])("$name", async (proof) => {
        await proof.run(await harnessFor());
      });
    });

    describe("negative controls", () => {
      it.each(CONTROLS)("$name", async (control) => {
        await control.run(await harnessFor());
      });
    });
  });
}
