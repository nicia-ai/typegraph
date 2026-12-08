import { describe, expect, it } from "vitest";

import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import type { GraphBackend } from "../../src/backend/types";
import { CompilerInvariantError } from "../../src/errors";
import {
  enterCall,
  enterOperation,
  exitCall,
  installSessionCaptureOverrides,
  openBoundTransactionSession,
  type TransactionSession,
} from "../../src/store/operation-scope";
import { recordedCaptureOverrides } from "../../src/store/recorded-capture/write-touch";
import { requireDefined } from "../../src/utils/presence";
import { createTestBackend } from "../test-utils";

async function expectLateInstallRefused(backend: GraphBackend): Promise<void> {
  await backend.transaction(async (transaction) => {
    const { session } = await openBoundTransactionSession(
      transaction,
      "adopted",
      () => Promise.resolve(),
    );
    const call = enterCall(enterOperation(session));
    let captured = 0;
    const table = recordedCaptureOverrides({
      touchNode: () => {
        captured += 1;
      },
      touchEdge: () => {
        throw new Error("Unexpected edge touch.");
      },
      touchIdentity: () => {
        throw new Error("Unexpected identity touch.");
      },
    });
    try {
      let refused: unknown;
      try {
        installSessionCaptureOverrides(session, table);
      } catch (error) {
        refused = error;
      }
      if (refused === undefined) {
        await call.backend.insertNode({
          graphId: "late_capture",
          kind: "Person",
          id: "uncaptured",
          props: { name: "late" },
        });
        expect(captured).toBe(1);
      } else {
        expect(refused).toBeInstanceOf(CompilerInvariantError);
        expect(refused).toMatchObject({
          details: { code: "SESSION_CAPTURE_LATE_INSTALL" },
        });
      }
    } finally {
      exitCall(call);
    }
  });
}

async function expectRejectedBinderEscaped(
  backend: GraphBackend,
): Promise<void> {
  await backend.transaction(async (transaction) => {
    let opened: TransactionSession | undefined;
    await expect(
      openBoundTransactionSession(transaction, "adopted", (session) => {
        opened = session;
        installSessionCaptureOverrides(session, {});
        throw new Error("binder rejected");
      }),
    ).rejects.toThrow("binder rejected");
    expect(() => {
      installSessionCaptureOverrides(requireDefined(opened), {});
    }).toThrow(CompilerInvariantError);
    try {
      installSessionCaptureOverrides(requireDefined(opened), {});
    } catch (error) {
      expect(error).toMatchObject({
        details: { code: "SESSION_CAPTURE_LATE_INSTALL" },
      });
    }
  });
}

describe("session capture installation after binder escape", () => {
  it("refuses an active bracketed callback write on SQLite", async () => {
    await expectLateInstallRefused(createTestBackend());
  });

  it("refuses an active bracketed callback write on PGlite", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectLateInstallRefused(backend);
    } finally {
      await backend.close();
    }
  });

  it("marks a rejected binder as escaped on SQLite", async () => {
    await expectRejectedBinderEscaped(createTestBackend());
  });

  it("marks a rejected binder as escaped on PGlite", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectRejectedBinderEscaped(backend);
    } finally {
      await backend.close();
    }
  });
});
