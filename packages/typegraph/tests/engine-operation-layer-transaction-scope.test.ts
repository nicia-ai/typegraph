/**
 * The engine operation layer preserves the mutation programs available to
 * each transaction profile. On both real engines an escaped callback handle
 * refuses SQL after settlement, even when the physical connection stays open.
 */
import { describe, expect, it } from "vitest";

import { resolveAtomicMutationPrograms } from "../src/backend/capabilities/atomic-mutation-program";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { TransactionClosedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";

describe("engine operation-layer transaction-scope parity", () => {
  it("registers PostgreSQL's session mutation-program families on a real PGlite transaction", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await backend.transaction(async (tx) => {
        await tx.getNode("engine-tx-scope", "Person", "does-not-exist");
        const profile = resolveAtomicMutationPrograms(tx);
        // Registration order is incidental; only the registered set matters.
        expect(Object.keys(requireDefined(profile)).toSorted()).toEqual([
          "mutateEdges",
          "mutateNodes",
          "replaceNodes",
        ]);
      });
    } finally {
      await backend.close();
    }
  });

  it("registers no atomic mutation programs on a real better-sqlite3 transaction", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (tx) => {
        await tx.getNode("engine-tx-scope", "Person", "does-not-exist");
        expect(resolveAtomicMutationPrograms(tx)).toBeUndefined();
      });
    } finally {
      await backend.close();
    }
  });

  it.each([
    {
      name: "PostgreSQL",
      open: () => createLocalPgliteBackend({ vector: false }),
    },
    { name: "SQLite", open: () => createLocalSqliteBackend() },
  ])(
    "closes the $name callback backend while the root remains usable",
    async ({ open }) => {
      const { backend } = await open();
      try {
        const escaped = await backend.transaction((transaction) =>
          Promise.resolve(transaction),
        );
        await expect(
          escaped.getNode("engine-tx-scope", "Person", "does-not-exist"),
        ).rejects.toBeInstanceOf(TransactionClosedError);
        await expect(
          backend.getNode("engine-tx-scope", "Person", "does-not-exist"),
        ).resolves.toBeUndefined();
      } finally {
        await backend.close();
      }
    },
  );
});
