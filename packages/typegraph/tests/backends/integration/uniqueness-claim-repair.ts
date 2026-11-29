/**
 * The upgrade path for uniqueness claims whose key moved: detect them with
 * `store.verifyConstraintFences()`, repair them with
 * `store.repairUniquenessClaims()`, on every backend.
 *
 * Every fixture writes the claim rows an earlier release left behind directly
 * through the backend: a date claimed under its unquoted ISO text, the form an
 * earlier update or import took it under. That claim holds the value under a
 * key no create derives, so it fences no create of the same value.
 *
 * Each case asserts what survived the repair: the node row (version, validity
 * window, timestamps), its edges, the claim rows (live and released), the
 * recorded clock of a history store, and what a create and a get-or-create of
 * the value do afterwards.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  type NodeId,
  subClassOf,
  UniquenessError,
} from "../../../src";
import { computeUniqueKey } from "../../../src/constraints";
import { createSqlSchema } from "../../../src/query/compiler/schema";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledRowsSql } from "../../../src/query/sql-intent";
import { buildKindRegistry } from "../../../src/registry";
import { uniquenessClaimAxis } from "../../../src/store/claims/axis";
import { compareStrings } from "../../../src/utils/compare";
import { requireDefined } from "../../../src/utils/presence";
import { type IntegrationTestContext } from "./test-context";

const UcrDate = defineNode("UcrDate", {
  schema: z.object({ name: z.string(), at: z.date() }),
});
const UcrStamp = defineNode("UcrStamp", {
  schema: z.object({ name: z.string(), at: z.date() }),
});
const UcrTag = defineNode("UcrTag", {
  schema: z.object({ label: z.string() }),
});
const ucrTagged = defineEdge("ucrTagged", {
  schema: z.object({ note: z.string() }),
});

const DATE_CONSTRAINT = "UcrDate_at";
const STAMP_CONSTRAINT = "UcrStamp_at";

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UcrDate: {
        type: UcrDate,
        unique: [
          {
            name: DATE_CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      UcrStamp: {
        type: UcrStamp,
        unique: [
          {
            name: STAMP_CONSTRAINT,
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      UcrTag: { type: UcrTag },
    },
    edges: {
      ucrTagged: { type: ucrTagged, from: [UcrDate], to: [UcrTag] },
    },
  });
}

/** A unique date under a union whose string branch reads ISO text as text. */
const UcrEither = defineNode("UcrEither", {
  schema: z.object({
    name: z.string(),
    at: z.union([z.date(), z.string()]),
  }),
});
const UcrBase = defineNode("UcrBase", {
  schema: z.object({ code: z.string() }),
});
const UcrSub = defineNode("UcrSub", {
  schema: z.object({ code: z.string() }),
});
const SCOPED_CONSTRAINT = "Ucr_code";

/**
 * A key the audit cannot judge (`UcrEither`), and one constraint name at two
 * scopes over a hierarchy: `UcrBase` probes itself and `UcrSub`, while
 * `UcrSub` probes only itself.
 */
function buildEdgeCaseGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      UcrEither: {
        type: UcrEither,
        unique: [
          {
            name: "UcrEither_at",
            fields: ["at"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      UcrBase: {
        type: UcrBase,
        unique: [
          {
            name: SCOPED_CONSTRAINT,
            fields: ["code"],
            scope: "kindWithSubClasses",
            collation: "binary",
          },
        ],
      },
      UcrSub: {
        type: UcrSub,
        unique: [
          {
            name: SCOPED_CONSTRAINT,
            fields: ["code"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
    },
    edges: {},
    ontology: [subClassOf(UcrSub, UcrBase)],
  });
}

let graphIdCounter = 0;
function nextGraphId(): string {
  graphIdCounter += 1;
  return `uniqueness_claim_repair_${graphIdCounter}`;
}

const AT = "2024-03-04T05:06:07.000Z";

/** The key a create of the date claims: its JSON-quoted ISO text. */
const DATE_KEY = `"${AT}"`;
/** The key an earlier release claimed it under: the unquoted ISO text. */
const RAW_DATE_KEY = AT;

/** What a run reports when the Store is bound to version 1 of the schema. */
const ACTIVE = { status: "active", schemaVersion: 1 } as const;

type ClaimRow = Readonly<{ key: string; node_id: string; released: boolean }>;

/** Every claim row of one constraint, live and released. */
async function claimRows(
  backend: Pick<GraphBackend, "execute" | "tableNames">,
  graphId: string,
  constraintName: string,
): Promise<readonly ClaimRow[]> {
  const schema = createSqlSchema(backend.tableNames);
  const rows = await backend.execute<
    Readonly<{ key: string; node_id: string; released: number | string }>
  >(
    asCompiledRowsSql(sql`
      SELECT key, node_id,
        CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS released
      FROM ${sql.identifier(schema.tables.uniques)}
      WHERE graph_id = ${graphId}
        AND constraint_name = ${constraintName}
    `),
  );
  return rows
    .map((row) => ({
      key: row.key,
      node_id: row.node_id,
      released: Number(row.released) === 1,
    }))
    .toSorted(
      (left, right) =>
        compareStrings(left.node_id, right.node_id) ||
        compareStrings(left.key, right.key),
    );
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

type ClaimFormBackend = Pick<
  GraphBackend,
  "insertUnique" | "deleteUnique" | "hardDeleteUniquesByNodeIds"
>;

/**
 * Rewrites a node's claim into the form an earlier release left it in: the
 * claim this release wrote is removed outright, as if never taken, and the
 * old-form claim is taken in its place, released too when the holder is.
 */
async function writeOldFormClaim(
  backend: ClaimFormBackend,
  claim: Readonly<{
    graphId: string;
    kind: string;
    nodeId: string;
    constraintName: string;
    key: string;
    released: boolean;
  }>,
): Promise<void> {
  const hardDelete = requireDefined(backend.hardDeleteUniquesByNodeIds);
  await hardDelete({
    graphId: claim.graphId,
    concreteKind: claim.kind,
    nodeIds: [claim.nodeId],
  });
  const row = {
    graphId: claim.graphId,
    nodeKind: claim.kind,
    constraintName: claim.constraintName,
    key: claim.key,
    nodeId: claim.nodeId,
    concreteKind: claim.kind,
  };
  await backend.insertUnique(row);
  if (claim.released) await backend.deleteUnique(row);
}

/** A gate a test opens once, and the promise that waits on it. */
function gate(): Readonly<{ open: () => void; opened: Promise<void> }> {
  let resolveOpened: (() => void) | undefined;
  const opened = new Promise<void>((resolve) => {
    resolveOpened = resolve;
  });
  return { open: () => resolveOpened?.(), opened };
}

/** Waits until a session of this suite's database waits on a lock another holds. */
async function untilASessionWaits(
  backend: Pick<GraphBackend, "execute">,
): Promise<number> {
  const waiting = async (): Promise<number> => {
    const rows = await backend.execute<Readonly<{ waiting: number | string }>>(
      asCompiledRowsSql(
        sql`SELECT count(*) AS waiting FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`,
      ),
    );
    return Number(rows[0]?.waiting ?? 0);
  };
  const deadline = Date.now() + 10_000;
  while ((await waiting()) === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return waiting();
}

/**
 * Whether a repair refusal is one of the two a concurrent write produces, both
 * of which roll the run back: a create that took a key the run claims, or a
 * write that changed what the run audited before it could lock it.
 */
function refusalLeavesClaims(reason: unknown): boolean {
  if (reason instanceof UniquenessError) return true;
  return (
    reason instanceof ConfigurationError &&
    reason.details["code"] === "UNIQUENESS_CLAIM_REPAIR_CONCURRENT_WRITE"
  );
}

/** The statement that this Store's declarations wrote both date constraints. */
const ATTESTED = {
  attestDeclarationWrote: [
    { kind: "UcrDate", constraintName: DATE_CONSTRAINT },
    { kind: "UcrStamp", constraintName: STAMP_CONSTRAINT },
  ],
} as const;

/**
 * What a run records it relied on the operator's statement for: each date
 * kind's persisted schema is the placeholder a `z.date()` field leaves, so
 * nothing persisted ties its data to this Store's declaration.
 */
function attestedBy(...kinds: readonly ("UcrDate" | "UcrStamp")[]) {
  return kinds.map((kind) => ({
    kind,
    constraintName: kind === "UcrDate" ? DATE_CONSTRAINT : STAMP_CONSTRAINT,
    reason: "persistedSchemaUndescribed",
  }));
}

function missingFinding(
  graphId: string,
  kind: string,
  constraintName: string,
  nodeId: string,
  released: boolean,
) {
  return {
    family: "nodeUniquenessClaimMissing",
    target: {
      relation: "uniques",
      graphId,
      axis: kind,
      constraintName,
      key: DATE_KEY,
    },
    owner: { concreteKind: kind, nodeId },
    released,
  };
}

/** Cross-backend upgrade path for claims keyed in another form. */
export function registerUniquenessClaimRepairIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("uniqueness claim repair", () => {
    it("gives a live holder the claim a create derives, leaving its row, edges, history and older claim as they were", async () => {
      const store = await context.createHistoryStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const dated = await store.nodes.UcrDate.create(
        { name: "dated", at: new Date(AT) },
        { id: "dated" },
      );
      const tag = await store.nodes.UcrTag.create({ label: "tag" });
      const edge = await store.edges.ucrTagged.create(dated, tag, {
        note: "kept",
      });
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrDate",
        nodeId: dated.id,
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });

      const rowBefore = await store.backend.getNode(
        graphId,
        "UcrDate",
        dated.id,
      );
      const edgeBefore = await store.backend.getEdge(graphId, edge.id);
      const clockBefore = await store.recordedNow();

      // The older claim encodes the stored value, so it is not stale: it is
      // the missing claim that leaves the value unfenced.
      const findings = [
        missingFinding(graphId, "UcrDate", DATE_CONSTRAINT, "dated", false),
      ];
      expect(await store.verifyConstraintFences()).toEqual(findings);

      // Dry run by default: the plan, and nothing written.
      const plan = {
        declaration: ACTIVE,
        repaired: findings,
        duplicates: [],
        blocked: [],
        unowned: [],
        unaudited: [],
        releasedClaimsTakenOver: [],
        attestationRequired: [],
        attestedByOperator: attestedBy("UcrDate"),
        assumedNoConcurrentWriters: true,
      };
      // Nothing persisted ties the date kind's data to this Store's
      // declaration, so without the operator's statement nothing is planned.
      expect(await store.repairUniquenessClaims()).toEqual({
        dryRun: true,
        ...plan,
        repaired: [],
        blocked: findings.map((finding) => ({
          ...finding,
          reason: "declarationUnattested",
        })),
        attestationRequired: attestedBy("UcrDate"),
        attestedByOperator: [],
      });
      expect(await store.repairUniquenessClaims(ATTESTED)).toEqual({
        dryRun: true,
        ...plan,
      });
      expect(await claimRows(store.backend, graphId, DATE_CONSTRAINT)).toEqual([
        { key: RAW_DATE_KEY, node_id: "dated", released: false },
      ]);

      expect(
        await store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
      ).toEqual({
        dryRun: false,
        ...plan,
      });

      expect({
        date: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
        row: await store.backend.getNode(graphId, "UcrDate", dated.id),
        edge: await store.backend.getEdge(graphId, edge.id),
        clock: await store.recordedNow(),
        report: await store.verifyConstraintFences(),
        again: await store.repairUniquenessClaims({
          dryRun: false,
          ...ATTESTED,
        }),
      }).toEqual({
        // The older claim is kept: it encodes the holder's own value, and the
        // holder's next key change or delete releases it by owner.
        date: [
          { key: DATE_KEY, node_id: "dated", released: false },
          { key: RAW_DATE_KEY, node_id: "dated", released: false },
        ],
        row: rowBefore,
        edge: edgeBefore,
        clock: clockBefore,
        report: [],
        again: {
          dryRun: false,
          ...plan,
          repaired: [],
          attestedByOperator: [],
        },
      });
      // The claim fences a create of the value, and an update gives both back.
      expect(
        await outcome(() =>
          store.nodes.UcrDate.create({ name: "duplicate", at: new Date(AT) }),
        ),
      ).toBe("UniquenessError");
      await store.nodes.UcrDate.update(dated.id, {
        at: new Date("2025-01-02T03:04:05.000Z"),
      });
      expect(await claimRows(store.backend, graphId, DATE_CONSTRAINT)).toEqual([
        { key: DATE_KEY, node_id: "dated", released: true },
        {
          key: `"2025-01-02T03:04:05.000Z"`,
          node_id: "dated",
          released: false,
        },
        { key: RAW_DATE_KEY, node_id: "dated", released: true },
      ]);
    });

    it("gives a soft-deleted holder whose released claim holds its value in the older form a released claim, so get-or-create resurrects it", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const holderId = "holder" as NodeId<typeof UcrDate>;
      await store.nodes.UcrDate.create(
        { name: "holder", at: new Date(AT) },
        { id: holderId },
      );
      await store.nodes.UcrDate.delete(holderId);
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrDate",
        nodeId: holderId,
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: true,
      });

      const finding = missingFinding(
        graphId,
        "UcrDate",
        DATE_CONSTRAINT,
        "holder",
        true,
      );
      expect(await store.verifyConstraintFences()).toEqual([finding]);
      expect(
        await store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
      ).toEqual({
        dryRun: false,
        declaration: ACTIVE,
        repaired: [finding],
        duplicates: [],
        blocked: [],
        unowned: [],
        unaudited: [],
        releasedClaimsTakenOver: [],
        attestationRequired: [],
        attestedByOperator: attestedBy("UcrDate"),
        assumedNoConcurrentWriters: true,
      });
      expect(await claimRows(store.backend, graphId, DATE_CONSTRAINT)).toEqual([
        { key: DATE_KEY, node_id: "holder", released: true },
        { key: RAW_DATE_KEY, node_id: "holder", released: true },
      ]);
      expect(await store.verifyConstraintFences()).toEqual([]);

      const result = await store.nodes.UcrDate.getOrCreateByConstraint(
        DATE_CONSTRAINT,
        { name: "again", at: new Date(AT) },
      );
      expect({ action: result.action, id: result.node.id }).toEqual({
        action: "resurrected",
        id: "holder",
      });
    });

    it("releases a soft-deleted holder's live claim of its own value and leaves its live claim of another value", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const holderId = "holder" as NodeId<typeof UcrDate>;
      await store.nodes.UcrDate.create(
        { name: "holder", at: new Date(AT) },
        { id: holderId },
      );
      await store.nodes.UcrDate.delete(holderId);
      // An earlier release's delete named a key the create never took, so
      // the create's claim stayed live; a claim of an older value stayed too.
      await requireDefined(store.backend.hardDeleteUniquesByNodeIds)({
        graphId,
        concreteKind: "UcrDate",
        nodeIds: [holderId],
      });
      const claimOf = (key: string) => ({
        graphId,
        nodeKind: "UcrDate",
        constraintName: DATE_CONSTRAINT,
        key,
        nodeId: holderId,
        concreteKind: "UcrDate",
      });
      const OTHER_KEY = `"2020-01-01T00:00:00.000Z"`;
      await store.backend.insertUnique(claimOf(DATE_KEY));
      await store.backend.insertUnique(claimOf(OTHER_KEY));

      const stale = (key: string) => ({
        family: "nodeUniquenessClaimStale",
        target: {
          relation: "uniques",
          graphId,
          axis: "UcrDate",
          constraintName: DATE_CONSTRAINT,
          key,
        },
        owner: { concreteKind: "UcrDate", nodeId: "holder" },
        expectedKey: undefined,
      });
      expect(
        await store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
      ).toEqual({
        dryRun: false,
        declaration: ACTIVE,
        repaired: [stale(DATE_KEY)],
        duplicates: [],
        blocked: [{ ...stale(OTHER_KEY), reason: "unproven" }],
        unowned: [],
        unaudited: [],
        releasedClaimsTakenOver: [],
        attestationRequired: [],
        attestedByOperator: attestedBy("UcrDate"),
        assumedNoConcurrentWriters: true,
      });
      expect(await claimRows(store.backend, graphId, DATE_CONSTRAINT)).toEqual([
        { key: OTHER_KEY, node_id: "holder", released: false },
        { key: DATE_KEY, node_id: "holder", released: true },
      ]);
      const result = await store.nodes.UcrDate.getOrCreateByConstraint(
        DATE_CONSTRAINT,
        { name: "again", at: new Date(AT) },
      );
      expect({ action: result.action, id: result.node.id }).toEqual({
        action: "resurrected",
        id: "holder",
      });
    });

    it("reports a duplicate the old claim let in and changes no claim of its constraint until it is resolved", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const dated = await store.nodes.UcrDate.create(
        { name: "holder", at: new Date(AT) },
        { id: "holder" },
      );
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrDate",
        nodeId: dated.id,
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });
      const stamp = await store.nodes.UcrStamp.create(
        { name: "stamp", at: new Date(AT) },
        { id: "stamp" },
      );
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrStamp",
        nodeId: stamp.id,
        constraintName: STAMP_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });
      // The old-form claim fences nothing, so a create of the value is let in.
      const duplicate = await store.nodes.UcrDate.create(
        { name: "duplicate", at: new Date(AT) },
        { id: "duplicate" },
      );
      const dateBefore = await claimRows(
        store.backend,
        graphId,
        DATE_CONSTRAINT,
      );
      expect(dateBefore).toEqual([
        { key: DATE_KEY, node_id: "duplicate", released: false },
        { key: RAW_DATE_KEY, node_id: "holder", released: false },
      ]);

      const duplicateViolation = {
        family: "nodeUniqueness",
        target: {
          relation: "uniques",
          graphId,
          axis: "UcrDate",
          constraintName: DATE_CONSTRAINT,
          key: DATE_KEY,
        },
        owners: [
          { concreteKind: "UcrDate", nodeId: "duplicate" },
          { concreteKind: "UcrDate", nodeId: "holder" },
        ],
      };
      const holderMissing = missingFinding(
        graphId,
        "UcrDate",
        DATE_CONSTRAINT,
        "holder",
        false,
      );
      const stampMissing = missingFinding(
        graphId,
        "UcrStamp",
        STAMP_CONSTRAINT,
        "stamp",
        false,
      );
      expect(await store.verifyConstraintFences()).toEqual([
        duplicateViolation,
        holderMissing,
        stampMissing,
      ]);

      // The constraint carrying the duplicate is left alone; another is not.
      expect(
        await store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
      ).toEqual({
        dryRun: false,
        declaration: ACTIVE,
        repaired: [stampMissing],
        duplicates: [duplicateViolation],
        blocked: [{ ...holderMissing, reason: "duplicate" }],
        unowned: [],
        unaudited: [],
        releasedClaimsTakenOver: [],
        attestationRequired: [],
        attestedByOperator: attestedBy("UcrStamp"),
        assumedNoConcurrentWriters: true,
      });
      expect({
        date: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
        stamp: await claimRows(store.backend, graphId, STAMP_CONSTRAINT),
      }).toEqual({
        date: dateBefore,
        stamp: [
          { key: DATE_KEY, node_id: "stamp", released: false },
          { key: RAW_DATE_KEY, node_id: "stamp", released: false },
        ],
      });

      // The operator resolves the duplicate; the next run repairs.
      await store.nodes.UcrDate.hardDelete(duplicate.id);
      expect(
        await store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
      ).toEqual({
        dryRun: false,
        declaration: ACTIVE,
        repaired: [holderMissing],
        duplicates: [],
        blocked: [],
        unowned: [],
        unaudited: [],
        releasedClaimsTakenOver: [],
        attestationRequired: [],
        attestedByOperator: attestedBy("UcrDate"),
        assumedNoConcurrentWriters: true,
      });
      expect({
        date: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
        report: await store.verifyConstraintFences(),
        create: await outcome(() =>
          store.nodes.UcrDate.create({ name: "again", at: new Date(AT) }),
        ),
      }).toEqual({
        date: [
          { key: DATE_KEY, node_id: "holder", released: false },
          { key: RAW_DATE_KEY, node_id: "holder", released: false },
        ],
        report: [],
        create: "UniquenessError",
      });
    });

    it("leaves one fence whichever of a repair and a concurrent create of the value goes first", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      const holderId = "holder" as NodeId<typeof UcrDate>;
      await store.nodes.UcrDate.create(
        { name: "holder", at: new Date(AT) },
        { id: holderId },
      );
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrDate",
        nodeId: holderId,
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: false,
      });

      const [repair, create] = await Promise.allSettled([
        store.repairUniquenessClaims({ dryRun: false, ...ATTESTED }),
        store.nodes.UcrDate.create(
          { name: "racer", at: new Date(AT) },
          { id: "racer" },
        ),
      ]);
      const rows = await claimRows(store.backend, graphId, DATE_CONSTRAINT);
      const racer = await store.nodes.UcrDate.getById(
        "racer" as NodeId<typeof UcrDate>,
      );
      const report = await store.verifyConstraintFences();
      const observed = {
        repair:
          // A refusal by the racer's claim and a reported duplicate both leave
          // every claim of the constraint as it was.
          repair.status === "rejected" ?
            refusalLeavesClaims(repair.reason) ? "changed no claim"
            : String(repair.reason)
          : repair.value.duplicates.length > 0 ? "changed no claim"
          : "repaired",
        create:
          create.status === "rejected" ?
            (create.reason as Error).name
          : "written",
        live: rows.filter((row) => !row.released),
        duplicateReported: report.some(
          (violation) => violation.family === "nodeUniqueness",
        ),
      };

      expect(observed).toEqual(
        racer === undefined ?
          // The repair went first: the holder holds the value's key, and the
          // create was refused by it.
          {
            repair: "repaired",
            create: "UniquenessError",
            live: [
              { key: DATE_KEY, node_id: "holder", released: false },
              { key: RAW_DATE_KEY, node_id: "holder", released: false },
            ],
            duplicateReported: false,
          }
          // The create went first: the old claim let it in, and the repair
          // either reported the duplicate or was refused by the racer's
          // claim. Either way it changed no claim, and the audit reports both
          // holders.
        : {
            repair: "changed no claim",
            create: "written",
            live: [
              { key: RAW_DATE_KEY, node_id: "holder", released: false },
              { key: DATE_KEY, node_id: "racer", released: false },
            ],
            duplicateReported: true,
          },
      );
    });

    it.skipIf(!context.serverLaneConcurrency)(
      "is refused, and writes nothing, when a concurrent create takes the value's key while it runs",
      async () => {
        const store = await context.createStore(buildGraph(nextGraphId()));
        const graphId = store.graphId;
        const holderId = "holder" as NodeId<typeof UcrDate>;
        await store.nodes.UcrDate.create(
          { name: "holder", at: new Date(AT) },
          { id: holderId },
        );
        await writeOldFormClaim(store.backend, {
          graphId,
          kind: "UcrDate",
          nodeId: holderId,
          constraintName: DATE_CONSTRAINT,
          key: RAW_DATE_KEY,
          released: false,
        });

        const held = gate();
        const claimed = gate();
        // A create that has taken the value's key and not yet committed.
        const create = store.transaction(async (tx) => {
          await tx.nodes.UcrDate.create(
            { name: "racer", at: new Date(AT) },
            { id: "racer" },
          );
          claimed.open();
          await held.opened;
        });
        await claimed.opened;

        const repair = store
          .repairUniquenessClaims({ dryRun: false, ...ATTESTED })
          .then(
            () => "fulfilled",
            (error: unknown) => (error as Error).name,
          );
        // Wait until the repair's claim of the key waits on the create's. The
        // gate opens whatever the wait observed, so a regression fails the
        // assertion below rather than leaving the create's transaction open.
        const waiting = await untilASessionWaits(store.backend).finally(() => {
          held.open();
        });
        await create;
        expect(waiting).toBeGreaterThan(0);

        expect({
          repair: await repair,
          claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
        }).toEqual({
          repair: "UniquenessError",
          claims: [
            { key: RAW_DATE_KEY, node_id: "holder", released: false },
            { key: DATE_KEY, node_id: "racer", released: false },
          ],
        });
        const report = await store.verifyConstraintFences();
        expect(report.map((violation) => violation.family)).toContain(
          "nodeUniqueness",
        );
      },
    );

    it.skipIf(!context.serverLaneConcurrency)(
      "is refused, and writes nothing, when a holder it audited is updated before it locks the holder",
      async () => {
        const store = await context.createStore(buildGraph(nextGraphId()));
        const graphId = store.graphId;
        const dated = await store.nodes.UcrDate.create(
          { name: "dated", at: new Date(AT) },
          { id: "dated" },
        );
        await writeOldFormClaim(store.backend, {
          graphId,
          kind: "UcrDate",
          nodeId: dated.id,
          constraintName: DATE_CONSTRAINT,
          key: RAW_DATE_KEY,
          released: false,
        });

        const held = gate();
        const updated = gate();
        // An update moving the holder's value, holding its row lock.
        const update = store.transaction(async (tx) => {
          await tx.nodes.UcrDate.update(dated.id, {
            at: new Date("2025-01-02T03:04:05.000Z"),
          });
          updated.open();
          await held.opened;
        });
        await updated.opened;

        const repair = store
          .repairUniquenessClaims({ dryRun: false, ...ATTESTED })
          .then(
            () => "fulfilled",
            (error: unknown) =>
              error instanceof Error && "details" in error ?
                (error.details as Readonly<{ code?: string }>).code
              : String(error),
          );
        // Wait until the repair's lock of the holder waits on the update's.
        const waiting = await untilASessionWaits(store.backend).finally(() => {
          held.open();
        });
        await update;
        expect(waiting).toBeGreaterThan(0);

        // The update re-keyed the holder itself; the repair, whose first
        // audit predates it, wrote nothing.
        expect({
          repair: await repair,
          claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
          report: await store.verifyConstraintFences(),
        }).toEqual({
          repair: "UNIQUENESS_CLAIM_REPAIR_CONCURRENT_WRITE",
          claims: [
            {
              key: `"2025-01-02T03:04:05.000Z"`,
              node_id: "dated",
              released: false,
            },
            { key: RAW_DATE_KEY, node_id: "dated", released: true },
          ],
          report: [],
        });
      },
    );

    it("does not judge a key a create and its stored row render differently, and changes none of its claims", async () => {
      const store = await context.createStore(
        buildEdgeCaseGraph(nextGraphId()),
      );
      const graphId = store.graphId;
      // A create claims the `Date` (quoted ISO text); the stored row reads back
      // ISO text, which the union's string branch keys unquoted.
      await store.nodes.UcrEither.create(
        { name: "dated", at: new Date(AT) },
        { id: "dated" },
      );
      const before = await claimRows(store.backend, graphId, "UcrEither_at");
      expect(before).toEqual([
        { key: DATE_KEY, node_id: "dated", released: false },
      ]);

      expect({
        report: await store.verifyConstraintFences(),
        repair: await store.repairUniquenessClaims({ dryRun: false }),
        claims: await claimRows(store.backend, graphId, "UcrEither_at"),
        create: await outcome(() =>
          store.nodes.UcrEither.create({ name: "again", at: new Date(AT) }),
        ),
      }).toEqual({
        report: [],
        repair: {
          dryRun: false,
          declaration: ACTIVE,
          repaired: [],
          duplicates: [],
          blocked: [],
          unowned: [],
          unaudited: [{ kind: "UcrEither", constraintName: "UcrEither_at" }],
          releasedClaimsTakenOver: [],
          attestationRequired: [],
          attestedByOperator: [],
          assumedNoConcurrentWriters: true,
        },
        claims: before,
        create: "UniquenessError",
      });
    });

    it("reports a live claim whose holder row is gone and leaves it in place", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      await store.backend.insertUnique({
        graphId,
        nodeKind: "UcrDate",
        constraintName: DATE_CONSTRAINT,
        key: DATE_KEY,
        nodeId: "gone",
        concreteKind: "UcrDate",
      });
      const unowned = {
        family: "nodeUniquenessClaimStale",
        target: {
          relation: "uniques",
          graphId,
          axis: "UcrDate",
          constraintName: DATE_CONSTRAINT,
          key: DATE_KEY,
        },
        owner: { concreteKind: "UcrDate", nodeId: "gone" },
        expectedKey: undefined,
      };

      expect({
        report: await store.verifyConstraintFences(),
        repair: await store.repairUniquenessClaims({
          dryRun: false,
          ...ATTESTED,
        }),
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
      }).toEqual({
        report: [unowned],
        repair: {
          dryRun: false,
          declaration: ACTIVE,
          repaired: [],
          duplicates: [],
          blocked: [],
          unowned: [unowned],
          unaudited: [],
          releasedClaimsTakenOver: [],
          attestationRequired: [],
          attestedByOperator: [],
          assumedNoConcurrentWriters: true,
        },
        claims: [{ key: DATE_KEY, node_id: "gone", released: false }],
      });
    });

    it("reports two holders of one value whose constraints share a name at two scopes, and claims for neither", async () => {
      const store = await context.createStore(
        buildEdgeCaseGraph(nextGraphId()),
      );
      const graphId = store.graphId;
      // The base holder lost its claim (as a pre-upgrade row could); the
      // subclass holder's create then probed only its own kind and was let in.
      // A lost claim is one way into this state, not the only one: where the
      // hierarchy's claim axis is a third kind, a `kind`-scoped holder created
      // after a `kindWithSubClasses`-scoped one probes only its own kind and
      // is admitted beside it with every claim intact.
      await store.nodes.UcrBase.create({ code: "x" }, { id: "base" });
      await requireDefined(store.backend.hardDeleteUniquesByNodeIds)({
        graphId,
        concreteKind: "UcrBase",
        nodeIds: ["base"],
      });
      await store.nodes.UcrSub.create({ code: "x" }, { id: "sub" });
      const key = computeUniqueKey({ code: "x" }, ["code"], "binary");
      const baseAxis = uniquenessClaimAxis(
        "UcrBase",
        "kindWithSubClasses",
        buildKindRegistry(buildEdgeCaseGraph(graphId)),
      );

      const repair = await store.repairUniquenessClaims({ dryRun: false });
      expect({
        duplicates: repair.duplicates,
        repaired: repair.repaired,
        blocked: repair.blocked.map((finding) => [
          finding.owner.nodeId,
          finding.reason,
        ]),
        claims: await claimRows(store.backend, graphId, SCOPED_CONSTRAINT),
      }).toEqual({
        duplicates: [
          {
            family: "nodeUniqueness",
            target: {
              relation: "uniques",
              graphId,
              axis: baseAxis,
              constraintName: SCOPED_CONSTRAINT,
              key,
            },
            owners: [
              { concreteKind: "UcrBase", nodeId: "base" },
              { concreteKind: "UcrSub", nodeId: "sub" },
            ],
          },
        ],
        repaired: [],
        blocked: [["base", "duplicate"]],
        claims: [{ key, node_id: "sub", released: false }],
      });
    });

    it("gives a value's claim to its live holder rather than to a soft-deleted holder of it", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      await store.nodes.UcrDate.create(
        { name: "live", at: new Date(AT) },
        { id: "a-live" },
      );
      // The live holder lost its claim; the soft-deleted holder's released
      // claim holds the date unquoted.
      await requireDefined(store.backend.hardDeleteUniquesByNodeIds)({
        graphId,
        concreteKind: "UcrDate",
        nodeIds: ["a-live"],
      });
      await store.backend.insertNode({
        graphId,
        kind: "UcrDate",
        id: "b-deleted",
        props: { name: "deleted", at: AT },
      });
      await store.backend.deleteNode({
        graphId,
        kind: "UcrDate",
        id: "b-deleted",
      });
      await writeOldFormClaim(store.backend, {
        graphId,
        kind: "UcrDate",
        nodeId: "b-deleted",
        constraintName: DATE_CONSTRAINT,
        key: RAW_DATE_KEY,
        released: true,
      });

      const repair = await store.repairUniquenessClaims({
        dryRun: false,
        ...ATTESTED,
      });
      expect({
        repaired: repair.repaired.map((finding) => [
          finding.family,
          finding.owner.nodeId,
        ]),
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
      }).toEqual({
        repaired: [["nodeUniquenessClaimMissing", "a-live"]],
        claims: [
          { key: DATE_KEY, node_id: "a-live", released: false },
          { key: RAW_DATE_KEY, node_id: "b-deleted", released: true },
        ],
      });
    });

    it("reports a live holder's claim of a value it no longer stores, and leaves it", async () => {
      const store = await context.createStore(buildGraph(nextGraphId()));
      const graphId = store.graphId;
      await store.nodes.UcrDate.create(
        { name: "holder", at: new Date(AT) },
        { id: "holder" },
      );
      const OTHER_KEY = `"2020-01-01T00:00:00.000Z"`;
      await store.backend.insertUnique({
        graphId,
        nodeKind: "UcrDate",
        constraintName: DATE_CONSTRAINT,
        key: OTHER_KEY,
        nodeId: "holder",
        concreteKind: "UcrDate",
      });
      const stale = {
        family: "nodeUniquenessClaimStale",
        target: {
          relation: "uniques",
          graphId,
          axis: "UcrDate",
          constraintName: DATE_CONSTRAINT,
          key: OTHER_KEY,
        },
        owner: { concreteKind: "UcrDate", nodeId: "holder" },
        expectedKey: DATE_KEY,
      };
      expect({
        report: await store.verifyConstraintFences(),
        repair: await store.repairUniquenessClaims({
          dryRun: false,
          ...ATTESTED,
        }),
        claims: await claimRows(store.backend, graphId, DATE_CONSTRAINT),
      }).toEqual({
        report: [stale],
        repair: {
          dryRun: false,
          declaration: ACTIVE,
          repaired: [],
          duplicates: [],
          blocked: [{ ...stale, reason: "unproven" }],
          unowned: [],
          unaudited: [],
          releasedClaimsTakenOver: [],
          attestationRequired: [],
          attestedByOperator: [],
          assumedNoConcurrentWriters: true,
        },
        claims: [
          { key: OTHER_KEY, node_id: "holder", released: false },
          { key: DATE_KEY, node_id: "holder", released: false },
        ],
      });
    });
  });
}
