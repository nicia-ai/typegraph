import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  deriveBackend,
  projectBackendWithout,
} from "../src/backend/derive-backend";
import { BUNDLED_NODE_SET_UPDATE_KEYS } from "../src/backend/node-set-update-bindings";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import {
  dispatch,
  hasStatement,
  isBundledStatement,
  operationFacts,
  resolveNodeSetUpdateMember,
  type StatementSource,
  withOverrides,
} from "../src/backend/statements";
import type { GraphBackend } from "../src/backend/types";
import { sql } from "../src/query/sql-fragment";
import { asCompiledSelectSql } from "../src/query/sql-intent";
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
  it("routes accessor execution through dispatch's shared routine", () => {
    // The accessor must use the same kernel-routed dispatch as direct calls.
    const source = readFileSync(
      path.join(import.meta.dirname, "../src/backend/statements.ts"),
      "utf8",
    );
    const accessor = source
      .slice(source.lastIndexOf("export function resolveNodeSetUpdateMember<"))
      .split("/** The facts of")[0];
    expect(accessor).toMatch(/return dispatch\(source, key, \.\.\.args\)/);
    const dispatchBody = source
      .slice(source.lastIndexOf("export function dispatch("))
      .split("/** The Operation arm")[0];
    expect(dispatchBody).toMatch(
      /dispatchAndMap\(operation, unkeyed, key, args\)/,
    );
  });
  it.each([
    ["SQLite", sqliteBackend],
    ["PGlite", pgliteBackend],
  ])(
    "matches the public facade on %s root, session, overlay and custom sources",
    async (_name, makeBackend) => {
      const backend = await makeBackend();
      backends.push(backend);
      const bundledRoot = resolveNodeSetUpdateMember(backend, "updateNodeSet");
      expect(bundledRoot.present).toBe(true);
      expect(bundledRoot.bundled).toBe(true);
      const missing = resolveNodeSetUpdateMember(
        projectBackendWithout(backend, ["updateNodeSet"]),
        "updateNodeSet",
      );
      expect(missing.present).toBe(false);
      expect(missing.bundled).toBe(false);
      const calls: string[] = [];
      const params = {
        operation: "updateWhere",
        graphId: "accessor_parity",
        kind: "Person",
        patch: {},
        candidateIds: asCompiledSelectSql(sql`SELECT 'none' AS id WHERE 1 = 0`),
        candidateIdColumn: "id",
      } as const;
      const recording = deriveBackend(backend, {
        updateNodeSet: () => {
          calls.push("member");
          return Promise.resolve({ affectedCount: 0, rows: [] });
        },
      });
      async function check(source: StatementSource): Promise<void> {
        const member = resolveNodeSetUpdateMember(source, "updateNodeSet");
        expect(member.present).toBe(hasStatement(source, "updateNodeSet"));
        expect(member.bundled).toBe(
          isBundledStatement(source, "updateNodeSet"),
        );
        expect(member.facts.capabilities).toBe(
          operationFacts(source).capabilities,
        );
        expect(member.facts.dialect).toBe(operationFacts(source).dialect);
        calls.length = 0;
        const viaAccessor = await member.execute(params);
        expect(calls).toEqual(["member"]);
        calls.length = 0;
        const viaDispatch = await dispatch(source, "updateNodeSet", params);
        expect(viaAccessor).toEqual(viaDispatch);
        expect(calls).toEqual(["member"]);
      }
      await check(recording);
      await backend.transaction(async (transaction) => {
        const sessionRecording = deriveBackend(transaction, {
          updateNodeSet: () => {
            calls.push("member");
            return Promise.resolve({ affectedCount: 0, rows: [] });
          },
        });
        const operation = enterOperation(
          openTransactionSession(sessionRecording, "adopted"),
        );
        await check(operation);
        const overlaid = withOverrides(
          operation,
          {
            updateNodeSet: (next, value) => {
              calls.push("override");
              return next(value);
            },
          },
          "restate",
        );
        const member = resolveNodeSetUpdateMember(overlaid, "updateNodeSet");
        expect(member.present).toBe(hasStatement(overlaid, "updateNodeSet"));
        expect(member.bundled).toBe(
          isBundledStatement(overlaid, "updateNodeSet"),
        );
        expect(member.facts.capabilities).toBe(
          operationFacts(overlaid).capabilities,
        );
        expect(member.facts.dialect).toBe(operationFacts(overlaid).dialect);
        calls.length = 0;
        await member.execute(params);
        expect(calls).toEqual(["override", "member"]);
        calls.length = 0;
        await dispatch(overlaid, "updateNodeSet", params);
        expect(calls).toEqual(["override", "member"]);
      });
      const custom = deriveBackend(recording, {
        updateNodeSet: () => {
          calls.push("member");
          return Promise.resolve({ affectedCount: 0, rows: [] });
        },
      });
      expect(isBundledStatement(custom, "updateNodeSet")).toBe(false);
      await check(custom);
    },
  );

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
        const operation = enterOperation(
          openTransactionSession(transaction, "adopted"),
        );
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
