import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineNode, searchable } from "../src";
import { isBundledRootAutocommitEligible } from "../src/backend/capabilities/autocommit-single-statement";
import {
  supportsNodeCreatePlan,
  supportsNodeInsertProjections,
} from "../src/backend/capabilities/node-insert-projections";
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
import {
  bundledRootAutocommitBackendOf,
  canFuseSchemaFenceInFirstWrite,
  isAutocommitSingleStatementWrite,
  isSchemaFencedInsertEligibleSource,
  type NodeAutocommitSingleStatementCandidate,
} from "../src/store/operations/autocommit-single-statement";
import { enterRootOperation, enterTransactionOperation } from "./test-utils";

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
