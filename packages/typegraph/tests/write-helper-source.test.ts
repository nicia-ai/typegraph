import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  searchable,
} from "../src";
import { isBundledRootAutocommitEligible } from "../src/backend/capabilities/autocommit-single-statement";
import {
  supportsNodeCreatePlan,
  supportsNodeInsertProjections,
} from "../src/backend/capabilities/node-insert-projections";
import {
  createClaimsVerdictThunk,
  uniqueSidecarBatchVerdict,
} from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  fenceTargetOf,
  type StatementSource,
  withOverrides,
} from "../src/backend/statements";
import type {
  GraphBackend,
  NodeInsertClaim,
  NodeInsertProjection,
} from "../src/backend/types";
import { ConfigurationError, UniquenessError } from "../src/errors";
import { buildKindRegistry } from "../src/registry";
import {
  alreadyAppliedRowWrite,
  withNodeCreateClaims,
} from "../src/store/claims/node-claims";
import {
  bundledRootAutocommitBackendOf,
  canFuseSchemaFenceInFirstWrite,
  isAutocommitSingleStatementWrite,
  isSchemaFencedInsertEligibleSource,
  type NodeAutocommitSingleStatementCandidate,
} from "../src/store/operations/autocommit-single-statement";
import {
  assertNodeUpdatePreconditionSupported,
  nodeUpdateClaimReads,
} from "../src/store/operations/node-row-precondition";
import {
  constraintFenceRefusal,
  resolveWriteTransactionMode,
} from "../src/store/operations/write-transaction";
import { uncapturedGraphWriteLock } from "../src/store/recorded-capture/clock";
import { requireDefined } from "../src/utils/presence";
import {
  disableTransactions,
  enterRootOperation,
  enterTransactionOperation,
} from "./test-utils";

const backends: GraphBackend[] = [];

function sqliteBackend(): Promise<GraphBackend> {
  return Promise.resolve(createLocalSqliteBackend().backend);
}

async function pgliteBackend(): Promise<GraphBackend> {
  const result = await createLocalPgliteBackend();
  return result.backend;
}

const BACKENDS = [
  ["SQLite", sqliteBackend],
  ["PGlite", pgliteBackend],
] as const;

afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

const plainSchema = z.object({ name: z.string() });
const SearchableItem = defineNode("SearchableItem", {
  schema: z.object({
    email: z.string(),
    body: searchable(),
  }),
});

function nodeCandidateFor(
  backend: StatementSource,
): NodeAutocommitSingleStatementCandidate {
  return {
    backend,
    schemaVersion: 1,
    historyEnabled: false,
    revisionTrackingEnabled: false,
    identityEnabled: false,
    idGenerated: true,
    kindRegistered: true,
    uniqueConstraintCount: 0,
    disjointKindCount: 0,
    schema: plainSchema,
  };
}

describe("write helper sources — eligibility predicates (P7 and W-O1)", () => {
  it.each(BACKENDS)(
    "resolves bundled-root and schema-fenced eligibility by backend identity (%s)",
    async (_name, makeBackend) => {
      const root = await makeBackend();
      backends.push(root);

      const rootOp = enterRootOperation(root);
      expect(bundledRootAutocommitBackendOf(rootOp)).toBe(root);
      expect(bundledRootAutocommitBackendOf(root)).toBe(root);
      expect(isSchemaFencedInsertEligibleSource(rootOp)).toBe(
        isSchemaFencedInsertEligibleSource(root),
      );
      expect(isSchemaFencedInsertEligibleSource(rootOp)).toBe(true);

      await root.transaction((tx) => {
        const sessionOp = enterTransactionOperation(tx);
        expect(bundledRootAutocommitBackendOf(sessionOp)).toBe(
          bundledRootAutocommitBackendOf(tx),
        );
        expect(bundledRootAutocommitBackendOf(sessionOp)).toBeUndefined();
        expect(isSchemaFencedInsertEligibleSource(sessionOp)).toBe(
          isSchemaFencedInsertEligibleSource(tx),
        );
        expect(isSchemaFencedInsertEligibleSource(sessionOp)).toBe(true);
        return Promise.resolve();
      });
    },
  );

  it.each(BACKENDS)(
    "preserves autocommit and schema-fence eligibility through handles and refuses overlays (%s)",
    async (_name, makeBackend) => {
      const root = await makeBackend();
      backends.push(root);

      const rootOp = enterRootOperation(root);
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: nodeCandidateFor(rootOp),
        }),
      ).toBe(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: nodeCandidateFor(root),
        }),
      );
      expect(
        canFuseSchemaFenceInFirstWrite({
          kind: "node",
          candidate: nodeCandidateFor(rootOp),
        }),
      ).toBe(true);

      expect(
        isAutocommitSingleStatementWrite({
          kind: "node",
          candidate: nodeCandidateFor(rootOp),
        }),
      ).toBe(
        isAutocommitSingleStatementWrite({
          kind: "node",
          candidate: nodeCandidateFor(root),
        }),
      );
      expect(
        isAutocommitSingleStatementWrite({
          kind: "node",
          candidate: nodeCandidateFor(rootOp),
        }),
      ).toBe(true);

      await root.transaction((tx) => {
        const sessionOp = enterTransactionOperation(tx);
        expect(
          canFuseSchemaFenceInFirstWrite({
            kind: "node",
            candidate: nodeCandidateFor(sessionOp),
          }),
        ).toBe(
          canFuseSchemaFenceInFirstWrite({
            kind: "node",
            candidate: nodeCandidateFor(tx),
          }),
        );
        expect(
          canFuseSchemaFenceInFirstWrite({
            kind: "node",
            candidate: nodeCandidateFor(sessionOp),
          }),
        ).toBe(true);
        return Promise.resolve();
      });

      const derived = deriveBackend(root, {});
      expect(isBundledRootAutocommitEligible(fenceTargetOf(derived))).toBe(
        false,
      );
      expect(bundledRootAutocommitBackendOf(derived)).toBeUndefined();

      const attenuated = withOverrides(rootOp, {}, "attenuate");
      expect(isBundledRootAutocommitEligible(fenceTargetOf(attenuated))).toBe(
        false,
      );
      expect(bundledRootAutocommitBackendOf(attenuated)).toBeUndefined();
    },
  );
});

function withAtomicNodeInsertClaims(root: GraphBackend): GraphBackend {
  if (root.capabilities.atomicNodeInsertClaims === true) return root;
  return deriveBackend(root, {
    capabilities: {
      ...root.capabilities,
      atomicNodeInsertClaims: true,
    },
    transaction: (fn, options) =>
      root.transaction(
        (tx) =>
          fn(
            deriveBackend(tx, {
              capabilities: {
                ...tx.capabilities,
                atomicNodeInsertClaims: true,
              },
            }),
          ),
        options,
      ),
  });
}

describe("write helper sources — fused-plan predicates (W-O2)", () => {
  const fulltextProjections: readonly NodeInsertProjection[] = [
    {
      kind: "fulltext",
      action: "upsert",
      content: "searchable body",
      language: "english",
    },
  ];
  const uniqueClaim: NodeInsertClaim = {
    axis: SearchableItem.kind,
    constraintName: "unique_email",
    key: "alice@example.com",
    placement: "post-insert",
    verdict: {
      kind: "uniqueness",
      probeAxes: [SearchableItem.kind],
      fields: ["email"],
    },
  };
  const claimPlan = {
    params: {
      graphId: "fused-plan-test",
      kind: SearchableItem.kind,
      id: "item-1",
      props: { email: "alice@example.com", body: "searchable body" },
    },
    idGenerated: true,
    mode: { kind: "ordinary" as const },
    claims: [uniqueClaim],
    projections: [] as readonly NodeInsertProjection[],
  };

  it.each(BACKENDS)(
    "matches root and transaction answers across operations (%s)",
    async (_name, makeBackend) => {
      const baseRoot = await makeBackend();
      backends.push(baseRoot);
      const root = withAtomicNodeInsertClaims(baseRoot);
      expect(root.capabilities.atomicNodeInsertClaims).toBe(true);

      const rootOp = enterRootOperation(root);
      expect(supportsNodeInsertProjections(rootOp, fulltextProjections)).toBe(
        supportsNodeInsertProjections(root, fulltextProjections),
      );
      expect(
        supportsNodeCreatePlan(rootOp, {
          claims: [],
          projections: fulltextProjections,
        }),
      ).toBe(
        supportsNodeCreatePlan(root, {
          claims: [],
          projections: fulltextProjections,
        }),
      );
      expect(supportsNodeCreatePlan(rootOp, claimPlan)).toBe(
        supportsNodeCreatePlan(root, claimPlan),
      );
      expect(supportsNodeCreatePlan(rootOp, claimPlan)).toBe(false);
      expect(
        supportsNodeCreatePlan(rootOp, {
          ...claimPlan,
          allowNonTransactionalClaims: true,
        }),
      ).toBe(
        supportsNodeCreatePlan(root, {
          ...claimPlan,
          allowNonTransactionalClaims: true,
        }),
      );
      expect(
        supportsNodeCreatePlan(rootOp, {
          ...claimPlan,
          allowNonTransactionalClaims: true,
        }),
      ).toBe(true);

      await root.transaction((tx) => {
        const sessionOp = enterTransactionOperation(tx);
        expect(
          supportsNodeInsertProjections(sessionOp, fulltextProjections),
        ).toBe(supportsNodeInsertProjections(tx, fulltextProjections));
        expect(
          supportsNodeCreatePlan(sessionOp, {
            claims: [],
            projections: fulltextProjections,
          }),
        ).toBe(
          supportsNodeCreatePlan(tx, {
            claims: [],
            projections: fulltextProjections,
          }),
        );
        expect(supportsNodeCreatePlan(sessionOp, claimPlan)).toBe(
          supportsNodeCreatePlan(tx, claimPlan),
        );
        expect(supportsNodeCreatePlan(sessionOp, claimPlan)).toBe(true);
        return Promise.resolve();
      });
    },
  );
});

const UniqueUser = defineNode("UniqueUser", {
  schema: z.object({
    email: z.string(),
  }),
});

const UNIQUE_USER_GRAPH = defineGraph({
  id: "write_helper_source_claims",
  nodes: {
    UniqueUser: {
      type: UniqueUser,
      unique: [
        {
          name: "unique_email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

const UNIQUE_USER_CONSTRAINTS = UNIQUE_USER_GRAPH.nodes.UniqueUser.unique;

describe("write helper sources — node claims reach the transaction (W-O3)", () => {
  it.each(BACKENDS)(
    "records insertUnique on the transaction backend and refuses duplicates (%s)",
    async (_name, makeBackend) => {
      const baseRoot = await makeBackend();
      backends.push(baseRoot);
      await createStoreWithSchema(UNIQUE_USER_GRAPH, baseRoot);

      const rootInserts: string[] = [];
      const txInserts: string[] = [];
      const recordingRoot = deriveBackend(baseRoot, {
        insertUnique: (params) => {
          rootInserts.push(params.key);
          return baseRoot.insertUnique(params);
        },
        transaction: (fn, options) =>
          baseRoot.transaction(
            (tx) =>
              fn(
                deriveBackend(tx, {
                  insertUnique: (params) => {
                    txInserts.push(params.key);
                    return tx.insertUnique(params);
                  },
                }),
              ),
            options,
          ),
      });

      const registry = buildKindRegistry(UNIQUE_USER_GRAPH);
      const claimsVerdict = createClaimsVerdictThunk(recordingRoot);
      const uniqueSidecarBatch = uniqueSidecarBatchVerdict(recordingRoot);

      await recordingRoot.transaction(async (tx) => {
        const sessionOp = enterTransactionOperation(tx);
        await withNodeCreateClaims(
          {
            graph: UNIQUE_USER_GRAPH,
            graphId: UNIQUE_USER_GRAPH.id,
            registry,
            lock: uncapturedGraphWriteLock(),
            operation: sessionOp,
            claimsVerdict,
            uniqueSidecarBatch,
          },
          {
            kind: UniqueUser.kind,
            id: "user-1",
            props: { email: "alice@example.com" },
            constraints: UNIQUE_USER_CONSTRAINTS,
          },
          sessionOp,
          alreadyAppliedRowWrite,
        );
      });

      expect(rootInserts).toEqual([]);
      expect(txInserts).toHaveLength(1);

      await expect(
        recordingRoot.transaction(async (tx) => {
          const sessionOp = enterTransactionOperation(tx);
          await withNodeCreateClaims(
            {
              graph: UNIQUE_USER_GRAPH,
              graphId: UNIQUE_USER_GRAPH.id,
              registry,
              lock: uncapturedGraphWriteLock(),
              operation: sessionOp,
              claimsVerdict,
              uniqueSidecarBatch,
            },
            {
              kind: UniqueUser.kind,
              id: "user-2",
              props: { email: "alice@example.com" },
              constraints: UNIQUE_USER_CONSTRAINTS,
            },
            sessionOp,
            alreadyAppliedRowWrite,
          );
        }),
      ).rejects.toThrow(UniquenessError);

      expect(rootInserts).toEqual([]);
      expect(txInserts).toHaveLength(2);
    },
  );
});

describe("write helper sources — boundary decision and precondition (W-O4)", () => {
  it.each(BACKENDS)(
    "matches opened, existing, none, constraintFenceRefusal, and precondition refusals (%s)",
    async (_name, makeBackend) => {
      const root = await makeBackend();
      backends.push(root);
      const rootOp = enterRootOperation(root);

      expect(resolveWriteTransactionMode(root)).toBe("opened");
      expect(resolveWriteTransactionMode(rootOp)).toBe("opened");
      expect(
        constraintFenceRefusal(
          { graphId: UNIQUE_USER_GRAPH.id },
          root,
          "nodeUniquenessClaim",
        ),
      ).toBeUndefined();
      expect(
        constraintFenceRefusal(
          { graphId: UNIQUE_USER_GRAPH.id },
          rootOp,
          "nodeUniquenessClaim",
        ),
      ).toBeUndefined();

      const nonTxRoot = disableTransactions(root);
      const nonTxRootOp = enterRootOperation(nonTxRoot);
      expect(resolveWriteTransactionMode(nonTxRoot)).toBe("none");
      expect(resolveWriteTransactionMode(nonTxRootOp)).toBe("none");

      const baseRefusal = requireDefined(
        constraintFenceRefusal(
          { graphId: UNIQUE_USER_GRAPH.id },
          nonTxRoot,
          "nodeUniquenessClaim",
        ),
      );
      const opRefusal = requireDefined(
        constraintFenceRefusal(
          { graphId: UNIQUE_USER_GRAPH.id },
          nonTxRootOp,
          "nodeUniquenessClaim",
        ),
      );
      expect(baseRefusal).toBeInstanceOf(ConfigurationError);
      expect(opRefusal).toBeInstanceOf(ConfigurationError);
      expect(opRefusal.details).toEqual(baseRefusal.details);
      expect(opRefusal.details["code"]).toBe(
        "CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
      );

      const registry = buildKindRegistry(UNIQUE_USER_GRAPH);
      const claimReads = requireDefined(
        nodeUpdateClaimReads(
          UNIQUE_USER_GRAPH.id,
          registry,
          UniqueUser.kind,
          UNIQUE_USER_CONSTRAINTS,
        ),
      );

      expect(() => {
        assertNodeUpdatePreconditionSupported(nonTxRootOp, claimReads);
      }).toThrow(
        expect.objectContaining({
          name: ConfigurationError.name,
          details: expect.objectContaining({
            code: "CONSTRAINT_WRITE_FENCE_UNSUPPORTED",
          }) as unknown,
        }),
      );

      await root.transaction((tx) => {
        const sessionOp = enterTransactionOperation(tx);
        expect(resolveWriteTransactionMode(sessionOp.backend)).toBe("existing");
        expect(resolveWriteTransactionMode(sessionOp)).toBe("existing");
        expect(
          constraintFenceRefusal(
            { graphId: UNIQUE_USER_GRAPH.id },
            sessionOp.backend,
            "nodeUniquenessClaim",
          ),
        ).toBeUndefined();
        expect(
          constraintFenceRefusal(
            { graphId: UNIQUE_USER_GRAPH.id },
            sessionOp,
            "nodeUniquenessClaim",
          ),
        ).toBeUndefined();

        expect(() => {
          assertNodeUpdatePreconditionSupported(sessionOp, claimReads);
        }).not.toThrow();

        const versionAndPropsTx = deriveBackend(tx, {
          capabilities: {
            ...tx.capabilities,
            nodeUpdatePrecondition: "version-and-props",
          },
        });
        const versionAndPropsOp = enterTransactionOperation(versionAndPropsTx);

        expect(() => {
          assertNodeUpdatePreconditionSupported(
            versionAndPropsOp.backend,
            claimReads,
          );
        }).toThrow(
          expect.objectContaining({
            name: ConfigurationError.name,
            details: expect.objectContaining({
              code: "NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ",
            }) as unknown,
          }),
        );
        expect(() => {
          assertNodeUpdatePreconditionSupported(versionAndPropsOp, claimReads);
        }).toThrow(
          expect.objectContaining({
            name: ConfigurationError.name,
            details: expect.objectContaining({
              code: "NODE_UPDATE_CLAIMS_REQUIRE_HELD_READ",
            }) as unknown,
          }),
        );
        return Promise.resolve();
      });
    },
  );
});
