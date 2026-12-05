/**
 * Unit and structural oracles for kernel fence evidence (C6b E-core):
 *
 * - E-O2: Generation binding across transactions.
 * - E-O3: Graph binding within one transaction.
 * - E-O4: Identity preservation through `withKernelStep` and memo single-flight.
 * - E-O5: No extent call left in `[SESSION_UNBRACKETED]`.
 * - E-O5b: ECORE-S3 mixed-arm pairs keep BASE's decision.
 * - E-O11: Nested minting starts no second step call (K1-S7), dynamic + static.
 * - E-O12: ECORE-S3 kernel decision is final (M1 shape).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { postgresFenceSql } from "../src/backend/drizzle/postgres-fence-sql";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { fenceTargetOf, graphCommandPortOf } from "../src/backend/statements";
import type {
  GraphCommandPort,
  TransactionBackend,
} from "../src/backend/types";
import { CompilerInvariantError } from "../src/errors";
import {
  captureStoreOperationTarget,
  operateStore,
  unwrap,
} from "../src/graph-merge";
import {
  enterOperation,
  kernelViewOf,
  openTransactionSession,
  withKernelStep,
} from "../src/store/operation-scope";
import {
  acquiredGraphWriteLockFromCombinedFence,
  createRecordedGraphLockMemo,
  fenceLockOnlyDecision,
  isKeyedGraphWriteLock,
  lockRecordedGraphDecision,
  lockRecordedGraphWrite,
  presentGraphWriteLock,
  uncapturedGraphWriteLock,
} from "../src/store/recorded-capture/clock";
import { requireDefined } from "../src/utils/presence";

const PACKAGE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const REFUSAL = {
  code: "FENCE_EVIDENCE_REQUIRES_FRESH_SNAPSHOT",
  subject: "Fence evidence decision",
} as const;

type KeyedTxOptions = Readonly<{
  isolation?: string;
  hasFencesTable?: boolean;
  onFenceStatement?: () => void;
  onPortRead?: (port: GraphCommandPort) => void;
}>;

/**
 * Derives a keyed advisory-fence transaction backend over a SQLite transaction
 * so E-core unit oracles exercise real kernel generations and fence statements
 * without booting PGlite.
 */
function createKeyedAdvisoryTx(
  baseTx: TransactionBackend,
  options: KeyedTxOptions = {},
): TransactionBackend {
  const isolation = options.isolation ?? "read committed";
  const hasFencesTable = options.hasFencesTable ?? true;
  const port: GraphCommandPort = {
    session: "transaction",
    execute() {
      return Promise.resolve({
        outcome: "rejected",
        entity: "node",
        reason: "unknown",
      });
    },
  };
  const baseTableNames = requireDefined(baseTx.tableNames);
  const tableNames =
    hasFencesTable ?
      { ...baseTableNames, fences: "typegraph_fences" }
    : { ...baseTableNames, fences: undefined };

  const derived = deriveBackend(baseTx, {
    capabilities: {
      ...baseTx.capabilities,
      writeFence: { mechanism: "advisory", drain: "none" },
    },
    fenceSql: postgresFenceSql,
    tableNames,
    commands: port,
    execute: <Row>(): Promise<readonly Row[]> => {
      options.onFenceStatement?.();
      const row =
        hasFencesTable ?
          { transaction_isolation: isolation, generation: 1 }
        : { transaction_isolation: isolation };
      return Promise.resolve([row as unknown as Row]);
    },
  });

  if (options.onPortRead !== undefined) {
    const onPortRead = options.onPortRead;
    Object.defineProperty(derived, "commands", {
      configurable: true,
      enumerable: true,
      get(): GraphCommandPort {
        onPortRead(port);
        return port;
      },
    });
  }

  return derived;
}

describe("kernel fence evidence unit oracles (C6b E-core)", () => {
  it("E-O2: refuses a lock minted in transaction A when presented in transaction B", async () => {
    const { backend: backendA } = createLocalSqliteBackend();
    const { backend: backendB } = createLocalSqliteBackend();
    try {
      await backendA.transaction(async (rawTxA) => {
        await backendB.transaction(async (rawTxB) => {
          const opA = enterOperation(
            openTransactionSession(createKeyedAdvisoryTx(rawTxA)),
          );
          const opB = enterOperation(
            openTransactionSession(createKeyedAdvisoryTx(rawTxB)),
          );

          const lockA = await lockRecordedGraphWrite(opA, "graph-a", undefined);
          expect(isKeyedGraphWriteLock(lockA)).toBe(true);
          expect(isKeyedGraphWriteLock(uncapturedGraphWriteLock())).toBe(false);

          await expect(
            fenceLockOnlyDecision(opB, "graph-a", lockA, REFUSAL),
          ).rejects.toThrow(
            expect.objectContaining({
              name: CompilerInvariantError.name,
              message:
                "A keyed graph write lock cannot serve another graph or transaction.",
              details: expect.objectContaining({
                graphId: "graph-a",
                refusal: "EVIDENCE_OTHER_GENERATION",
              }) as unknown,
            }),
          );
        });
      });
    } finally {
      await backendA.close();
      await backendB.close();
    }
  });

  it("E-O3: refuses a lock minted for g1 when presented for g2 in the same transaction", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const op = enterOperation(
          openTransactionSession(createKeyedAdvisoryTx(rawTx)),
        );
        const lock = await lockRecordedGraphWrite(op, "g1", undefined);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);

        await expect(
          fenceLockOnlyDecision(op, "g2", lock, REFUSAL),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "A keyed graph write lock cannot serve another graph or transaction.",
            details: expect.objectContaining({
              graphId: "g2",
              refusal: "EVIDENCE_OTHER_GRAPH",
            }) as unknown,
          }),
        );
      });
    } finally {
      await backend.close();
    }
  });

  it("E-O4: preserves fenceTarget, command port, and memo identity across steps with single acquisition", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        let fenceStatements = 0;
        const portsSeen: GraphCommandPort[] = [];
        const keyedTx = createKeyedAdvisoryTx(rawTx, {
          onFenceStatement: () => {
            fenceStatements += 1;
          },
          onPortRead: (port) => {
            portsSeen.push(port);
          },
        });
        const session = openTransactionSession(keyedTx);
        const memo = createRecordedGraphLockMemo(session);
        const op = enterOperation(session);

        const expectedTarget = fenceTargetOf(op);
        const expectedPort = graphCommandPortOf(op);
        const stepIdentities = withKernelStep(op, (stepSource) => ({
          target: fenceTargetOf(stepSource),
          port: graphCommandPortOf(stepSource),
        }));
        expect(stepIdentities.target).toBe(expectedTarget);
        expect(stepIdentities.port).toBe(expectedPort);

        const firstLock = await lockRecordedGraphWrite(op, "graph-id", memo);
        const secondLock = await lockRecordedGraphWrite(op, "graph-id", memo);

        // Two writes in one transaction issue exactly one fence acquisition.
        expect(fenceStatements).toBe(1);
        expect(firstLock.graphLocks).toBe(memo);
        expect(secondLock.graphLocks).toBe(memo);
        expect(fenceTargetOf(op)).toBe(expectedTarget);
        expect(graphCommandPortOf(op)).toBe(expectedPort);
        expect(portsSeen.length).toBeGreaterThanOrEqual(2);
        for (const seen of portsSeen) {
          expect(seen).toBe(portsSeen[0]);
        }

        // Combined fence seeds the same memo and keeps memo identity.
        const combinedLock = acquiredGraphWriteLockFromCombinedFence(
          op,
          "graph-combined",
          { isolation: "read_committed", fenceRow: "advanced" },
          memo,
        );
        expect(combinedLock.graphLocks).toBe(memo);
        const followUpLock = await lockRecordedGraphWrite(
          op,
          "graph-combined",
          memo,
        );
        expect(followUpLock.graphLocks).toBe(memo);
        // Still only the one acquisition for "graph-id"; combined seeded "graph-combined".
        expect(fenceStatements).toBe(1);
      });
    } finally {
      await backend.close();
    }
  });

  it("E-O5: leaves no extent call or unbracketed entry after fence steps and store-operation writes", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      // Unbracketed opener: every E-core step ends its call before returning.
      await backend.transaction(async (rawTx) => {
        const session = openTransactionSession(createKeyedAdvisoryTx(rawTx));
        const opener = enterOperation(session);
        const memo = createRecordedGraphLockMemo(session);

        expect(kernelViewOf(opener)?.calls.size).toBe(0);

        const lock = await lockRecordedGraphWrite(opener, "g-eo5", memo);
        expect(kernelViewOf(opener)?.calls.size).toBe(0);

        const decisionLock = await lockRecordedGraphDecision(
          opener,
          "g-eo5",
          lock,
          memo,
        );
        expect(kernelViewOf(opener)?.calls.size).toBe(0);

        await fenceLockOnlyDecision(opener, "g-eo5", decisionLock, REFUSAL);
        expect(kernelViewOf(opener)?.calls.size).toBe(0);

        const decision = presentGraphWriteLock(
          opener,
          "g-eo5",
          decisionLock,
          "post-fence-commits",
        );
        expect(decision?.decision).toBe("admitted");
        expect(kernelViewOf(opener)?.calls.size).toBe(0);

        const combined = acquiredGraphWriteLockFromCombinedFence(
          opener,
          "g-eo5-combined",
          { isolation: "read_committed", fenceRow: "advanced" },
          memo,
        );
        expect(isKeyedGraphWriteLock(combined)).toBe(true);
        expect(kernelViewOf(opener)?.calls.size).toBe(0);
      });

      // Store-operation opener path with two public writes in callback.
      const Item = defineNode("Eo5Item", {
        schema: z.object({ name: z.string() }),
      });
      const graph = defineGraph({
        id: "eo5_store_operation",
        nodes: { Eo5Item: { type: Item } },
        edges: {},
      });
      const [store] = await createStoreWithSchema(graph, backend, {
        history: true,
      });
      const target = await captureStoreOperationTarget(store);
      const applied = unwrap(
        await operateStore(
          store,
          {
            target,
            idempotencyKey: "eo5-key",
            metadata: { caller: "eo5" },
            mutation: { first: "a", second: "b" },
          },
          async (tx) => {
            await tx.nodes.Eo5Item.create({ name: "a" });
            await tx.nodes.Eo5Item.create({ name: "b" });
            return { ok: true };
          },
        ),
      );
      expect(applied.outcome).toBe("applied");
    } finally {
      await backend.close();
    }
  });

  it("E-O5b: mixed-arm pairs keep BASE's decision in both directions on a keyed fence", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const session = openTransactionSession(createKeyedAdvisoryTx(rawTx));
        const op = enterOperation(session);

        // Direction 1: handle-minted -> Operation-presented.
        const handleMinted = await lockRecordedGraphWrite(
          op.backend,
          "graph-mixed",
          undefined,
        );
        expect(
          presentGraphWriteLock(
            op,
            "graph-mixed",
            handleMinted,
            "every-earlier-holder",
          ),
        ).toEqual({
          decision: "admitted",
          acquisition: { isolation: "read_committed", fenceRow: "advanced" },
        });
        await expect(
          fenceLockOnlyDecision(op, "graph-mixed", handleMinted, REFUSAL),
        ).resolves.toBeUndefined();

        // Direction 2: Operation-minted -> handle-presented.
        const opMinted = await lockRecordedGraphWrite(
          op,
          "graph-mixed",
          undefined,
        );
        expect(
          presentGraphWriteLock(
            op.backend,
            "graph-mixed",
            opMinted,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "admitted",
          acquisition: { isolation: "read_committed", fenceRow: "advanced" },
        });
        await expect(
          fenceLockOnlyDecision(op.backend, "graph-mixed", opMinted, REFUSAL),
        ).resolves.toBeUndefined();
      });
    } finally {
      await backend.close();
    }
  });

  it("E-O11 (dynamic): nested minting (lockGraphDecisionOn -> lockGraphWriteOn) starts no second step call", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const observedCallCounts: number[] = [];
        const activeOpener: {
          current: ReturnType<typeof enterOperation> | undefined;
        } = { current: undefined };

        // No fences table -> acquireKeyedSnapshotFence is undefined ->
        // lockGraphDecisionOn reaches lockGraphWriteOn inside its step.
        const keyedTx = createKeyedAdvisoryTx(rawTx, {
          hasFencesTable: false,
          onFenceStatement: () => {
            const view = kernelViewOf(requireDefined(activeOpener.current));
            observedCallCounts.push(requireDefined(view).calls.size);
          },
        });
        const session = openTransactionSession(keyedTx);
        const opener = enterOperation(session);
        activeOpener.current = opener;
        const memo = createRecordedGraphLockMemo(session);

        const lock = await lockRecordedGraphDecision(
          opener,
          "g-nested",
          undefined,
          memo,
        );
        expect(isKeyedGraphWriteLock(lock)).toBe(true);
        expect(observedCallCounts).toEqual([1]);
        expect(kernelViewOf(opener)?.calls.size).toBe(0);
      });
    } finally {
      await backend.close();
    }
  });

  it("E-O11 (static): every E-core withKernelStep call passes its own parameter or outer stepSource", () => {
    const files = [
      path.join(PACKAGE_ROOT, "src/store/recorded-capture/clock.ts"),
      path.join(PACKAGE_ROOT, "src/store/operations/write-fence-prelude.ts"),
    ];
    const violations: string[] = [];

    for (const filePath of files) {
      const sourceText = fs.readFileSync(filePath, "utf8");
      const sourceFile = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
      );

      const visit = (
        node: ts.Node,
        allowedParams: ReadonlySet<string>,
        activeStepSource: string | undefined,
      ): void => {
        if (
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node)
        ) {
          const ownParams = new Set(allowedParams);
          for (const parameter of node.parameters) {
            if (ts.isIdentifier(parameter.name))
              ownParams.add(parameter.name.text);
          }
          ts.forEachChild(node, (child) => {
            visit(child, ownParams, activeStepSource);
          });
          return;
        }

        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === "withKernelStep"
        ) {
          const sourceArgument = node.arguments[0];
          const callbackArgument = node.arguments[1];
          const line =
            sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
              .line + 1;
          if (
            sourceArgument === undefined ||
            !ts.isIdentifier(sourceArgument)
          ) {
            violations.push(
              `${path.relative(PACKAGE_ROOT, filePath)}:${line} passes non-identifier to withKernelStep`,
            );
          } else if (activeStepSource !== undefined) {
            if (sourceArgument.text !== activeStepSource) {
              violations.push(
                `${path.relative(PACKAGE_ROOT, filePath)}:${line} nested withKernelStep passes ${sourceArgument.text} instead of ${activeStepSource}`,
              );
            }
          } else if (!allowedParams.has(sourceArgument.text)) {
            violations.push(
              `${path.relative(PACKAGE_ROOT, filePath)}:${line} passes ${sourceArgument.text} which is not an enclosing parameter`,
            );
          }

          if (
            callbackArgument !== undefined &&
            (ts.isArrowFunction(callbackArgument) ||
              ts.isFunctionExpression(callbackArgument))
          ) {
            const stepParam = callbackArgument.parameters[0];
            const stepParamName =
              stepParam !== undefined && ts.isIdentifier(stepParam.name) ?
                stepParam.name.text
              : undefined;
            const innerParams = new Set(allowedParams);
            for (const parameter of callbackArgument.parameters) {
              if (ts.isIdentifier(parameter.name))
                innerParams.add(parameter.name.text);
            }
            // Inside a step callback, check that nested minting/presenting
            // calls use stepParamName rather than the outer source identifier.
            const outerSourceName =
              sourceArgument !== undefined && ts.isIdentifier(sourceArgument) ?
                sourceArgument.text
              : undefined;
            const checkStepBody = (bodyNode: ts.Node): void => {
              if (
                outerSourceName !== undefined &&
                stepParamName !== undefined &&
                outerSourceName !== stepParamName &&
                ts.isCallExpression(bodyNode) &&
                ts.isIdentifier(bodyNode.expression) &&
                (bodyNode.expression.text === "lockGraphWriteOn" ||
                  bodyNode.expression.text === "lockGraphDecisionOn" ||
                  bodyNode.expression.text === "presentGraphWriteLock" ||
                  bodyNode.expression.text === "presentGraphWriteLockOn" ||
                  bodyNode.expression.text === "withKernelStep")
              ) {
                const firstArgument = bodyNode.arguments[0];
                if (
                  firstArgument !== undefined &&
                  ts.isIdentifier(firstArgument) &&
                  firstArgument.text === outerSourceName
                ) {
                  const callLine =
                    sourceFile.getLineAndCharacterOfPosition(
                      bodyNode.getStart(sourceFile),
                    ).line + 1;
                  violations.push(
                    `${path.relative(PACKAGE_ROOT, filePath)}:${callLine} calls ${bodyNode.expression.text} with outer ${outerSourceName} instead of ${stepParamName}`,
                  );
                }
              }
              ts.forEachChild(bodyNode, checkStepBody);
            };
            checkStepBody(callbackArgument.body);
            visit(callbackArgument.body, innerParams, stepParamName);
            return;
          }
        }

        ts.forEachChild(node, (child) => {
          visit(child, allowedParams, activeStepSource);
        });
      };

      visit(sourceFile, new Set<string>(), undefined);
    }

    expect(violations).toEqual([]);
  });

  it("E-O12: kernel decision is final on M1 shape (two Operation sessions over one native transaction)", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const keyedTx = createKeyedAdvisoryTx(rawTx);
        const sessionOne = openTransactionSession(keyedTx);
        const sessionTwo = openTransactionSession(keyedTx);
        const opOne = enterOperation(sessionOne);
        const opTwo = enterOperation(sessionTwo);

        const lock = await lockRecordedGraphWrite(opOne, "graph-m1", undefined);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);

        // Sanity check: the legacy proof WOULD admit opTwo's handle (same
        // underlying transaction / session backend).
        expect(
          presentGraphWriteLock(
            opTwo.backend,
            "graph-m1",
            lock,
            "post-fence-commits",
          ),
        ).toEqual({
          decision: "admitted",
          acquisition: { isolation: "read_committed", fenceRow: "advanced" },
        });

        // Kernel arm: both sides speak kernel, so kernel refuses
        // EVIDENCE_OTHER_GENERATION and never falls back to proof.legacy.
        expect(
          presentGraphWriteLock(opTwo, "graph-m1", lock, "post-fence-commits"),
        ).toEqual({
          decision: "evidence-refused",
          refusal: { code: "EVIDENCE_OTHER_GENERATION", unit: undefined },
        });

        await expect(
          fenceLockOnlyDecision(opTwo, "graph-m1", lock, REFUSAL),
        ).rejects.toThrow(
          expect.objectContaining({
            name: CompilerInvariantError.name,
            message:
              "A keyed graph write lock cannot serve another graph or transaction.",
            details: expect.objectContaining({
              graphId: "graph-m1",
              refusal: "EVIDENCE_OTHER_GENERATION",
            }) as unknown,
          }),
        );
      });
    } finally {
      await backend.close();
    }
  });
});
