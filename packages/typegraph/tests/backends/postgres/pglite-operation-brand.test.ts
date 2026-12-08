import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { deriveBackend } from "../../../src/backend/derive-backend";
import { createLazyBackendFactory } from "../../../src/backend/lazy-backend";
import {
  createLocalPgliteBackend,
  type LocalPgliteBackendResult,
} from "../../../src/backend/postgres/pglite";
import {
  type LegacyStatementSource,
  type StatementSource,
} from "../../../src/backend/statements";
import type { GraphBackend } from "../../../src/backend/types";
import { defineGraph, defineNode } from "../../../src/core";
import {
  enterOperation,
  kernelOperationOf,
  openTransactionSession,
  operationEntryBackend,
  operationEntryControl,
  statementHandle,
  storeOperationOf,
  withKernelStep,
} from "../../../src/store/operation-scope";
import { createInitializedStore, createTestBackend } from "../../test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "operation_brand",
  nodes: { Person: { type: Person } },
  edges: {},
});

let pglite: LocalPgliteBackendResult | undefined;

afterAll(async () => {
  await pglite?.backend.close();
});

function lazySource(): StatementSource {
  const factory = createLazyBackendFactory<object, object>([
    { name: "member", build: () => ({ getNode: () => "unused" }) },
  ]);
  return factory({}) as LegacyStatementSource;
}

function classifiedAsOperation(source: StatementSource): boolean {
  return storeOperationOf(source) !== undefined;
}

function countedSource(source: StatementSource): Readonly<{
  source: StatementSource;
  traps: () => number;
}> {
  let trapCount = 0;
  const counted = new Proxy(source, {
    get(target, key, receiver) {
      trapCount += 1;
      return Reflect.get(target, key, receiver) as unknown;
    },
    has(target, key) {
      trapCount += 1;
      return Reflect.has(target, key);
    },
  });
  return { source: counted, traps: () => trapCount };
}

for (const engine of ["SQLite", "PGlite"] as const) {
  describe(`${engine} Operation brand`, () => {
    it("matches the BASE classification table for minted and derived sources", async () => {
      const backend: GraphBackend =
        engine === "SQLite" ? createTestBackend() : (
          (pglite ??= await createLocalPgliteBackend({ vector: false })).backend
        );
      await createInitializedStore(graph, backend);
      const derived = deriveBackend(backend, {});
      const chained = deriveBackend(derived, {});
      const lazy = lazySource();
      const foreignTransaction = { transaction: () => "unused" };
      const foreignOperationName = { "typegraph.operation": true };

      await backend.transaction((transaction) => {
        const session = openTransactionSession(transaction, "adopted");
        const rootOperation = enterOperation(session);
        const sessionOperation = enterOperation(session, rootOperation);
        withKernelStep(rootOperation, (stepSource) => {
          expect(stepSource).not.toBe(rootOperation);
          expect(classifiedAsOperation(stepSource)).toBe(true);
          return;
        });
        const derivedOperation = deriveBackend(rootOperation, {});
        const overlaidOperation = deriveBackend(rootOperation, {
          backend: sessionOperation.backend,
        });
        const chainedOperation = deriveBackend(derivedOperation, {});
        const sessionBackend = sessionOperation.backend;
        const gatewayCall = rootOperation.backend;
        const operationKey = Object.getOwnPropertySymbols(rootOperation).find(
          (key) => key.description === "typegraph.operation",
        );
        if (operationKey === undefined)
          throw new Error("Operation key missing");
        const rows: readonly (readonly [string, StatementSource, boolean])[] = [
          ["root backend", backend, false],
          ["derived backend", derived, false],
          ["twice derived backend", chained, false],
          ["lazy backend", lazy, false],
          ["transaction backend", transaction, false],
          ["gateway session", sessionBackend, false],
          ["gateway call", gatewayCall, false],
          ["root Operation", rootOperation, true],
          ["session Operation", sessionOperation, true],
          ["overlaid Operation", overlaidOperation, true],
          ["derived Operation", derivedOperation, true],
          ["twice derived Operation", chainedOperation, true],
          [
            "foreign transaction key",
            foreignTransaction as unknown as StatementSource,
            false,
          ],
          [
            "foreign operation name",
            foreignOperationName as unknown as StatementSource,
            false,
          ],
        ];
        for (const [, source, expected] of rows) {
          expect(Reflect.has(source, operationKey)).toBe(expected);
          expect(classifiedAsOperation(source)).toBe(expected);
          expect(kernelOperationOf(source) !== undefined).toBe(expected);
          expect(statementHandle(source) === source).toBe(!expected);
          expect(operationEntryBackend(source as GraphBackend) === source).toBe(
            !expected,
          );
          expect(operationEntryControl(source as GraphBackend) === source).toBe(
            !expected,
          );
        }

        // BRAND-PARITY accepts this foreign forwarding Proxy as a negative pin.
        const forwarded = new Proxy(rootOperation, {
          has(target, key) {
            return Reflect.has(target, key);
          },
        });
        expect(Reflect.has(forwarded, operationKey)).toBe(true);
        expect(classifiedAsOperation(forwarded)).toBe(false);
        return Promise.resolve();
      });
    });

    it("does not enter backend Proxy traps when classifying a source", async () => {
      const backend: GraphBackend =
        engine === "SQLite" ? createTestBackend() : (
          (pglite ??= await createLocalPgliteBackend({ vector: false })).backend
        );
      const sources = [backend, deriveBackend(backend, {}), lazySource()];
      for (const source of sources) {
        const counted = countedSource(source);
        expect(storeOperationOf(counted.source)).toBeUndefined();
        expect(kernelOperationOf(counted.source)).toBeUndefined();
        expect(statementHandle(counted.source)).toBe(counted.source);
        expect(operationEntryBackend(counted.source as GraphBackend)).toBe(
          counted.source,
        );
        expect(operationEntryControl(counted.source as GraphBackend)).toBe(
          counted.source,
        );
        expect(counted.traps()).toBe(0);
      }
    });
  });
}
