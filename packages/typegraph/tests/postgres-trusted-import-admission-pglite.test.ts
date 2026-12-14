/**
 * A PostgreSQL trusted import's raw statements are physical dispatches of
 * the transaction it owns (R1-SPEC D1/D3): once a statement fails and
 * PostgreSQL aborts the transaction, the next import statement is refused
 * before the driver runs and the owned transaction rolls back; and a session
 * kept past its transaction sends nothing.
 */
import { describe, expect, it } from "vitest";

import type {
  InsertNodeParams,
  TrustedImportSession,
} from "../src/backend/types";
import { TransactionClosedError, TransactionDoomedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";
import {
  openTracedPgliteConnection,
  prefixedTableNames,
} from "./helpers/traced-connection";

const GRAPH_ID = "trusted_import_admission";

function node(id: string): InsertNodeParams {
  return { graphId: GRAPH_ID, kind: "Item", id, props: { text: id } };
}

describe("PostgreSQL trusted import dispatch admission (PGlite)", () => {
  it("refuses the statement after an aborting failure with no driver call, and rolls the import back", async () => {
    const connection = await openTracedPgliteConnection([
      prefixedTableNames("ti_abort"),
    ]);
    const root = requireDefined(connection.backends[0]);
    try {
      const trustedImport = requireDefined(root.trustedImport);
      let failure: unknown;
      let refusal: unknown;
      let statementsAtFailure = -1;
      let statementsAfterRefusal = -1;
      const outcome = await trustedImport(async (session) => {
        await session.insertNodes([node("first")]);
        try {
          // The same row again: a unique violation aborts the transaction.
          await session.insertNodes([node("first")]);
        } catch (error) {
          failure = error;
        }
        statementsAtFailure = connection.statements().length;
        try {
          await session.insertNodes([node("second")]);
        } catch (error) {
          refusal = error;
        }
        statementsAfterRefusal = connection.statements().length;
      }).then(
        () => "committed" as const,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(Error);
      expect(refusal).toBeInstanceOf(TransactionDoomedError);
      expect(statementsAfterRefusal).toBe(statementsAtFailure);
      expect(outcome).toBeInstanceOf(Error);
      expect(await root.getNode(GRAPH_ID, "Item", "first")).toBe(undefined);
      expect(await root.getNode(GRAPH_ID, "Item", "second")).toBe(undefined);
    } finally {
      await connection.close();
    }
  });

  it("refuses a statement from a session kept past its transaction with no driver call", async () => {
    const connection = await openTracedPgliteConnection([
      prefixedTableNames("ti_closed"),
    ]);
    const root = requireDefined(connection.backends[0]);
    try {
      const trustedImport = requireDefined(root.trustedImport);
      let kept: TrustedImportSession | undefined;
      await trustedImport(async (session) => {
        kept = session;
        await session.insertNodes([node("inside")]);
      });
      const statementsAtEnd = connection.statements().length;
      const late = await requireDefined(kept)
        .insertNodes([node("late")])
        .then(
          () => "sent" as const,
          (error: unknown) => error,
        );
      expect(late).toBeInstanceOf(TransactionClosedError);
      expect(connection.statements().length).toBe(statementsAtEnd);
      expect(await root.getNode(GRAPH_ID, "Item", "inside")).not.toBe(
        undefined,
      );
      expect(await root.getNode(GRAPH_ID, "Item", "late")).toBe(undefined);
    } finally {
      await connection.close();
    }
  });
});
