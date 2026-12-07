import { afterEach, describe, expect, it } from "vitest";

import { deriveBackend } from "../src/backend/derive-backend";
import { BUNDLED_NODE_SET_UPDATE_KEYS } from "../src/backend/node-set-update-bindings";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { isBundledStatement, withOverrides } from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import {
  enterOperation,
  openTransactionSession,
} from "../src/store/operation-scope";
import { withBackendRead } from "../src/store/statements";
import { requireDefined } from "../src/utils/presence";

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

describe("bundled set-update statement", () => {
  it("names exactly the set-update members", () => {
    expect(BUNDLED_NODE_SET_UPDATE_KEYS).toEqual([
      "updateNodeSet",
      "compareAndSetNode",
    ]);
  });

  it.each([
    ["SQLite", sqliteBackend],
    ["PGlite", pgliteBackend],
  ])(
    "recognizes the %s member and rejects an override",
    async (_name, makeBackend) => {
      const backend = await makeBackend();
      backends.push(backend);
      await backend.transaction((transaction) => {
        const operation = enterOperation(openTransactionSession(transaction));
        expect(isBundledStatement(operation, "updateNodeSet")).toBe(true);
        expect(isBundledStatement(operation, "compareAndSetNode")).toBe(true);
        const overlaid = withOverrides(
          operation,
          { updateNodeSet: (next, params) => next(params) },
          "restate",
        );
        expect(isBundledStatement(overlaid, "updateNodeSet")).toBe(false);
        // @ts-expect-error only bundled set-update keys are admitted
        isBundledStatement(operation, "insertNode");
        return Promise.resolve();
      });
      const custom = deriveBackend(backend, {
        updateNodeSet: (params) =>
          requireDefined(backend.updateNodeSet)(params),
      });
      await withBackendRead(custom, (operation) => {
        expect(isBundledStatement(operation, "updateNodeSet")).toBe(false);
        return Promise.resolve();
      });
    },
  );
});
