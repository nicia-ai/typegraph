/**
 * The write gateway over a PostgreSQL transaction session, the one engine
 * whose sessions declare exact-session atomic batches: both gateway layers
 * keep the session's capabilities and re-register its atomic evidence, so a
 * Store call through a gateway keeps the fused atomic path it had before.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveAtomicMutationPrograms } from "../src/backend/capabilities/atomic-mutation-program";
import { resolveRegisteredAtomicSqlBatchExecutor } from "../src/backend/capabilities/atomic-sql-program";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../src/backend/postgres/pglite";
import {
  enterOperation,
  openTransactionSession,
  type StoreTransactionBackend,
} from "../src/store/operation-scope";

describe("the write gateway over a PostgreSQL transaction session", () => {
  let local: LocalPgliteBackendResult;

  beforeAll(async () => {
    local = await createLocalPgliteBackend({ vector: false });
  });

  afterAll(async () => {
    await local.backend.close();
  });

  it("keeps the session's capabilities and its atomic registration on both layers", async () => {
    await local.backend.transaction((transaction) => {
      expect(transaction.capabilities.execution.atomicBatch).toBe("session");
      expect(
        Object.keys(resolveAtomicMutationPrograms(transaction) ?? {}),
      ).not.toEqual([]);
      const session = openTransactionSession(
        transaction as unknown as StoreTransactionBackend,
      );
      const operation = enterOperation(session);
      const layers = {
        call: operation.backend,
        control: operation.control,
      };

      for (const [layer, backend] of Object.entries(layers)) {
        expect(backend.capabilities, `${layer} capabilities`).toEqual(
          transaction.capabilities,
        );
        expect(
          resolveRegisteredAtomicSqlBatchExecutor(backend),
          `${layer} atomic batch`,
        ).toBeTypeOf("function");
        expect(
          Object.keys(resolveAtomicMutationPrograms(backend) ?? {}).toSorted(),
          `${layer} atomic mutation programs`,
        ).toEqual(
          Object.keys(
            resolveAtomicMutationPrograms(transaction) ?? {},
          ).toSorted(),
        );
      }
      return Promise.resolve();
    });
  });
});
