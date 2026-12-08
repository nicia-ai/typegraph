import { afterEach, describe, expect, expectTypeOf, it } from "vitest";

import {
  batchPointReadMembers,
  bindExtraIfReachable,
  type BundleSource,
  claimsMembers,
  type LegacyBundlePort,
} from "../src/backend/capabilities/bind";
import { BATCH_POINT_READ } from "../src/backend/capabilities/bundle-registry";
import {
  batchPointReadVerdict,
  claimsVerdict,
} from "../src/backend/capabilities/resolve";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { statementMember, withOverrides } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { ConfigurationError } from "../src/errors";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";

const backends: GraphBackend[] = [];

function sqliteBackend(): Promise<GraphBackend> {
  return Promise.resolve(createLocalSqliteBackend().backend);
}

async function pgliteBackend(): Promise<GraphBackend> {
  const result = await createLocalPgliteBackend();
  return result.backend;
}

afterEach(async () => {
  await Promise.all(backends.splice(0).map((backend) => backend.close()));
});

describe("bundle binding source types", () => {
  it("accepts operations and graph backends, but excludes generic keys", async () => {
    const backend = createLocalSqliteBackend().backend;
    backends.push(backend);
    const verdict = batchPointReadVerdict(backend);
    expect(
      bindExtraIfReachable(
        backend,
        verdict.extras.getNodes,
        BATCH_POINT_READ.id,
      ),
    ).toBeDefined();
    await backend.transaction((transaction) => {
      const operation = enterOperation(
        openTransactionSession(transaction, "adopted"),
      );
      expect(
        bindExtraIfReachable(
          operation,
          verdict.extras.getNodes,
          BATCH_POINT_READ.id,
        ),
      ).toBeDefined();
      // @ts-expect-error execute has a dedicated generic dispatch overload
      expectTypeOf<BundleSource<"execute">>().toEqualTypeOf<never>();
      // @ts-expect-error transaction is not a dispatched statement
      expectTypeOf<BundleSource<"transaction">>().toEqualTypeOf<never>();
      expectTypeOf<LegacyBundlePort<"getNodes">>().toEqualTypeOf<
        LegacyBundlePort<"getNodes">
      >();
      // @ts-expect-error execute has a dedicated generic dispatch overload
      statementMember(operation, "execute");
      // @ts-expect-error transaction is not a dispatched statement
      statementMember(operation, "transaction");
      // @ts-expect-error lineage.revision takes a session argument
      statementMember(operation, "lineage.revision");
      return Promise.resolve();
    });
  });

  it.each([
    ["SQLite", sqliteBackend],
    ["PGlite", pgliteBackend],
  ])(
    "holds %s members from the selected handle",
    async (_name, makeBackend) => {
      const backend = await makeBackend();
      backends.push(backend);
      const claims = claimsVerdict(backend);
      if (!claims.supported) throw new Error("The backend must support claims");
      const rootBinding = claimsMembers(backend, claims);
      expect(rootBinding.claimEdgeCardinality).toBe(
        backend.claimEdgeCardinality,
      );
      expect(rootBinding.claimEdgeCardinalityBatch).toBe(
        backend.claimEdgeCardinalityBatch,
      );
      expect(rootBinding.purgeEdgeClaims).toBe(backend.purgeEdgeClaims);
      expect(rootBinding.hardDeleteUniquesByConcreteKind).toBe(
        backend.hardDeleteUniquesByConcreteKind,
      );

      await backend.transaction(async (transaction) => {
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
        const binding = claimsMembers(operation, claims);
        expect(binding.claimEdgeCardinality).not.toBe(
          operation.backend.claimEdgeCardinality,
        );
        expect(binding.claimEdgeCardinalityBatch).not.toBe(
          operation.backend.claimEdgeCardinalityBatch,
        );
        expect(binding.purgeEdgeClaims).not.toBe(
          operation.backend.purgeEdgeClaims,
        );
        expect(binding.hardDeleteUniquesByConcreteKind).not.toBe(
          operation.backend.hardDeleteUniquesByConcreteKind,
        );
        const handle = operation.backend;
        const handleBinding = claimsMembers(handle, claims);
        expect(handleBinding.claimEdgeCardinality).toBe(
          handle.claimEdgeCardinality,
        );
        expect(handleBinding.claimEdgeCardinalityBatch).toBe(
          handle.claimEdgeCardinalityBatch,
        );
        expect(handleBinding.purgeEdgeClaims).toBe(handle.purgeEdgeClaims);
        expect(handleBinding.hardDeleteUniquesByConcreteKind).toBe(
          handle.hardDeleteUniquesByConcreteKind,
        );

        const readVerdict = batchPointReadVerdict(backend);
        const overrideCalls: string[] = [];
        const overlaid = withOverrides(
          operation,
          {
            getNodes: () => {
              overrideCalls.push("getNodes");
              return Promise.resolve([]);
            },
          },
          "restate",
        );
        const readBinding = batchPointReadMembers(overlaid, readVerdict);
        expect(readBinding.getNodes).not.toBe(operation.backend.getNodes);
        await readBinding.getNodes?.("test", "Person", []);
        expect(overrideCalls).toEqual(["getNodes"]);
      });
    },
  );

  it.each([
    ["SQLite", sqliteBackend],
    ["PGlite", pgliteBackend],
  ])(
    "reports the first missing %s claims member",
    async (_name, makeBackend) => {
      const backend = await makeBackend();
      backends.push(backend);
      const verdict = claimsVerdict(backend);
      if (!verdict.supported)
        throw new Error("The backend must support claims");
      const malformedBackend = deriveBackend(backend, {});
      Object.defineProperty(malformedBackend, "claimEdgeCardinalityBatch", {
        value: undefined,
      });

      let caught: unknown;
      try {
        claimsMembers(malformedBackend, verdict);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ConfigurationError);
      if (!(caught instanceof ConfigurationError)) {
        throw new Error("Expected a configuration refusal");
      }
      expect(caught.details["member"]).toBe("claimEdgeCardinalityBatch");
    },
  );
});
