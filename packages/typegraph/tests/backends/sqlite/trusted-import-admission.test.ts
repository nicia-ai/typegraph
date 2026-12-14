/**
 * A SQLite trusted import's prepared statements are physical dispatches of
 * the transaction it owns (R1-SPEC D1), as on PostgreSQL: a session kept past
 * its transaction sends nothing.
 */
import { describe, expect, it } from "vitest";

import { createLocalSqliteBackend } from "../../../src/backend/sqlite/local";
import type {
  InsertNodeParams,
  TrustedImportSession,
} from "../../../src/backend/types";
import { TransactionClosedError } from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";

const GRAPH_ID = "sqlite_trusted_import_admission";

function node(id: string): InsertNodeParams {
  return { graphId: GRAPH_ID, kind: "Item", id, props: { text: id } };
}

describe("SQLite trusted import dispatch admission", () => {
  it("refuses a statement from a session kept past its transaction", async () => {
    const { backend: root } = createLocalSqliteBackend();
    try {
      const trustedImport = requireDefined(root.trustedImport);
      let kept: TrustedImportSession | undefined;
      await trustedImport(async (session) => {
        kept = session;
        await session.insertNodes([node("inside")]);
      });
      const late = await requireDefined(kept)
        .insertNodes([node("late")])
        .then(
          () => "sent" as const,
          (error: unknown) => error,
        );
      expect(await root.getNode(GRAPH_ID, "Item", "inside")).not.toBe(
        undefined,
      );
      expect(await root.getNode(GRAPH_ID, "Item", "late")).toBe(undefined);
      expect(late).toBeInstanceOf(TransactionClosedError);
    } finally {
      await root.close();
    }
  });
});
