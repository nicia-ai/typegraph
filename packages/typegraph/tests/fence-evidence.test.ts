/**
 * Unit and structural oracles for kernel fence evidence (C6b E-core):
 *
 * - E-O2: Generation binding across transactions.
 * - E-O3: Graph binding within one transaction.
 * - E-O4: Identity preservation through `withKernelStep` and memo single-flight.
 * - E-O5: No extent call left in `[SESSION_UNBRACKETED]`.
 * - E-O5b: ECORE-S3 mixed-arm pairs keep BASE's decision.
 * - E-O6: Error parity against BASE fixture (`tests/fixtures/fence-evidence-error-parity.json`).
 * - E-O7: One convergence-error owner (`matchKeyConvergenceError`).
 * - E-O8: Port token derived per exact port on every command.
 * - E-O9: Deletions (`assertFencedSnapshotIsFresh`, `graphWriteLockAcquisitionFor`, unexported `graphCommandCoordinationAcquisition`, `fenceAcquisitionOn` legacy-arm only).
 * - E-O10: Static importer pin (no `kernelOperationOf` or direct kernel value imports).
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
import * as commandContract from "../src/backend/command-contract";
import {
  assertGraphCommandConvergenceIsolation,
  assertGraphCommandCoordination,
  mintGraphCommandCoordination,
  presentFenceEvidence,
} from "../src/backend/command-contract";
import { deriveBackend } from "../src/backend/derive-backend";
import { postgresFenceSql } from "../src/backend/drizzle/postgres-fence-sql";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { fenceTargetOf, graphCommandPortOf } from "../src/backend/statements";
import type {
  GraphCommandCoordination,
  GraphCommandPort,
  GraphWriteFenceAcquisition,
  NodeCreateCommand,
  TransactionBackend,
} from "../src/backend/types";
import { CompilerInvariantError, TypeGraphError } from "../src/errors";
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
  freshSnapshotUnprovableError,
  refuseWriterBetweenSnapshotAndGraphLock,
} from "../src/store/operations/write-fence-prelude";
import * as clockModule from "../src/store/recorded-capture/clock";
import {
  acquiredGraphWriteLockFromCombinedFence,
  assertGraphWriteLockConverges,
  createRecordedGraphLockMemo,
  executeGraphCommand,
  fenceLockOnlyDecision,
  isKeyedGraphWriteLock,
  lockRecordedGraphDecision,
  lockRecordedGraphWrite,
  presentGraphWriteLock,
  uncapturedGraphWriteLock,
} from "../src/store/recorded-capture/clock";
import { requireDefined } from "../src/utils/presence";
import baseErrorParityFixture from "./fixtures/fence-evidence-error-parity.json";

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
  onCommand?: (coordination: unknown) => void;
}>;

const PARITY_NODE_COMMAND: NodeCreateCommand = {
  kind: "node.create",
  plan: {
    entity: "node",
    params: {
      graphId: "graph-a",
      kind: "Person",
      id: "p1",
      props: {},
    },
    idGenerated: true,
    mode: { kind: "ordinary" },
    claims: [],
    projections: [],
  },
};

const PARITY_REFUSAL = {
  code: "ACYCLICITY_REQUIRES_FRESH_SNAPSHOT",
  subject: "Acyclic edge check",
} as const;

type ParityRecord =
  | Readonly<{ outcome: "ok"; coordination?: "none" | "token" }>
  | Readonly<{
      outcome: "threw";
      errorClass: string;
      name: string;
      message: string;
      code: string | undefined;
      details: Readonly<Record<string, unknown>> | undefined;
      detailKeys: readonly string[];
      suggestion: string | undefined;
    }>;

function describeParityError(error: unknown): ParityRecord {
  if (!(error instanceof Error)) {
    throw new Error(`Expected Error, got ${String(error)}`);
  }
  const rawDetails =
    error instanceof TypeGraphError ? error.details : undefined;
  const serializedDetails =
    rawDetails === undefined ? undefined : (
      Object.fromEntries(
        Object.entries(rawDetails).filter(([, value]) => value !== undefined),
      )
    );
  return {
    outcome: "threw",
    errorClass: error.constructor.name,
    name: error.name,
    message: error.message,
    code: error instanceof TypeGraphError ? error.code : undefined,
    details: serializedDetails,
    detailKeys:
      rawDetails === undefined ? [] : Object.keys(rawDetails).toSorted(),
    suggestion: error instanceof TypeGraphError ? error.suggestion : undefined,
  };
}

async function captureParityOutcome(
  run: () => Promise<ParityRecord> | ParityRecord,
): Promise<ParityRecord> {
  try {
    return await run();
  } catch (error) {
    return describeParityError(error);
  }
}

function parityFreshSnapshotError(
  isolation: Parameters<typeof freshSnapshotUnprovableError>[2],
) {
  return freshSnapshotUnprovableError(
    "parity-check",
    "graph-a",
    isolation,
    "evidence",
  );
}

function collectSourceFiles(directory: string): readonly string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(entryPath);
    return entry.name.endsWith(".ts") ? [entryPath] : [];
  });
}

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
    execute(_command, context) {
      options.onCommand?.(context.coordination);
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

      // Nested pair 2: fenceLockOnlyDecision -> lockGraphDecisionOn (upgrading a non-advanced lock).
      await backend.transaction(async (rawTx) => {
        const observedCallCounts: number[] = [];
        const activeOpener: {
          current: ReturnType<typeof enterOperation> | undefined;
        } = { current: undefined };

        const keyedTx = createKeyedAdvisoryTx(rawTx, {
          hasFencesTable: true,
          onFenceStatement: () => {
            const view = kernelViewOf(requireDefined(activeOpener.current));
            observedCallCounts.push(requireDefined(view).calls.size);
          },
        });
        const session = openTransactionSession(keyedTx);
        const opener = enterOperation(session);
        activeOpener.current = opener;

        // Seed a lock whose fenceRow is "none" so fenceLockOnlyDecision's
        // nested lockGraphDecisionOn must execute acquireKeyedSnapshotFence.
        const initialLock = acquiredGraphWriteLockFromCombinedFence(
          opener,
          "g-upgrade",
          { isolation: "read_committed", fenceRow: "none" },
          undefined,
        );
        expect(observedCallCounts).toEqual([]);

        await fenceLockOnlyDecision(opener, "g-upgrade", initialLock, REFUSAL);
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

  it("E-O6: matches BASE error parity fixture across all five §3.4 consumers", async () => {
    const { backend: backendA } = createLocalSqliteBackend();
    const { backend: backendB } = createLocalSqliteBackend();
    try {
      const observed: Record<string, ParityRecord> = {};

      await backendA.transaction(async (rawTxA) => {
        await backendB.transaction(async (rawTxB) => {
          const txA = createKeyedAdvisoryTx(rawTxA, {
            isolation: "read committed",
            hasFencesTable: true,
          });
          const txAStaleNoRow = createKeyedAdvisoryTx(rawTxA, {
            isolation: "repeatable read",
            hasFencesTable: false,
          });
          const txAStaleWithRow = createKeyedAdvisoryTx(rawTxA, {
            isolation: "repeatable read",
            hasFencesTable: true,
          });
          const commandCapture: { coordination: unknown } = {
            coordination: undefined,
          };
          const txACmd = createKeyedAdvisoryTx(rawTxA, {
            isolation: "repeatable read",
            hasFencesTable: false,
            onCommand: (coord) => {
              commandCapture.coordination = coord;
            },
          });
          const txB = createKeyedAdvisoryTx(rawTxB, {
            isolation: "read committed",
            hasFencesTable: true,
          });

          const opA = enterOperation(openTransactionSession(txA));
          const opAStaleNoRow = enterOperation(
            openTransactionSession(txAStaleNoRow),
          );
          const opAStaleWithRow = enterOperation(
            openTransactionSession(txAStaleWithRow),
          );
          const opACmd = enterOperation(openTransactionSession(txACmd));
          const opB = enterOperation(openTransactionSession(txB));

          const lockA = await lockRecordedGraphWrite(opA, "graph-a", undefined);
          const lockAStaleNoRow = await lockRecordedGraphWrite(
            opAStaleNoRow,
            "graph-a",
            undefined,
          );
          const lockAStaleWithRow = await lockRecordedGraphWrite(
            opAStaleWithRow,
            "graph-a",
            undefined,
          );
          const lockACmdStale = await lockRecordedGraphWrite(
            opACmd,
            "graph-a",
            undefined,
          );
          const unkeyed = uncapturedGraphWriteLock();

          observed["fenceLockOnlyDecision:other-graph"] =
            await captureParityOutcome(async () => {
              await fenceLockOnlyDecision(
                opA,
                "graph-b",
                lockA,
                PARITY_REFUSAL,
              );
              return { outcome: "ok" };
            });
          observed["fenceLockOnlyDecision:other-transaction"] =
            await captureParityOutcome(async () => {
              await fenceLockOnlyDecision(
                opB,
                "graph-a",
                lockA,
                PARITY_REFUSAL,
              );
              return { outcome: "ok" };
            });
          observed["fenceLockOnlyDecision:stale-snapshot"] =
            await captureParityOutcome(async () => {
              await fenceLockOnlyDecision(
                opAStaleNoRow,
                "graph-a",
                lockAStaleNoRow,
                PARITY_REFUSAL,
              );
              return { outcome: "ok" };
            });
          observed["fenceLockOnlyDecision:unkeyed"] =
            await captureParityOutcome(async () => {
              await fenceLockOnlyDecision(
                opA,
                "graph-a",
                unkeyed,
                PARITY_REFUSAL,
              );
              return { outcome: "ok" };
            });

          observed["lockGraphDecisionOn:other-graph"] =
            await captureParityOutcome(async () => {
              await lockRecordedGraphDecision(opA, "graph-b", lockA);
              return { outcome: "ok" };
            });
          observed["lockGraphDecisionOn:other-transaction"] =
            await captureParityOutcome(async () => {
              await lockRecordedGraphDecision(opB, "graph-a", lockA);
              return { outcome: "ok" };
            });
          observed["lockGraphDecisionOn:stale-snapshot"] =
            await captureParityOutcome(async () => {
              await lockRecordedGraphDecision(
                opAStaleNoRow,
                "graph-a",
                lockAStaleNoRow,
              );
              return { outcome: "ok" };
            });
          observed["lockGraphDecisionOn:unkeyed"] = await captureParityOutcome(
            async () => {
              await lockRecordedGraphDecision(opA, "graph-a", unkeyed);
              return { outcome: "ok" };
            },
          );

          observed["requireFreshSnapshotAfterGraphLock:other-graph"] =
            await captureParityOutcome(() => {
              refuseWriterBetweenSnapshotAndGraphLock(
                opA,
                "graph-b",
                lockA,
                parityFreshSnapshotError,
              );
              return { outcome: "ok" };
            });
          observed["requireFreshSnapshotAfterGraphLock:other-transaction"] =
            await captureParityOutcome(() => {
              refuseWriterBetweenSnapshotAndGraphLock(
                opB,
                "graph-a",
                lockA,
                parityFreshSnapshotError,
              );
              return { outcome: "ok" };
            });
          observed["requireFreshSnapshotAfterGraphLock:stale-snapshot"] =
            await captureParityOutcome(() => {
              refuseWriterBetweenSnapshotAndGraphLock(
                opAStaleWithRow,
                "graph-a",
                lockAStaleWithRow,
                parityFreshSnapshotError,
              );
              return { outcome: "ok" };
            });
          observed["requireFreshSnapshotAfterGraphLock:unkeyed"] =
            await captureParityOutcome(() => {
              refuseWriterBetweenSnapshotAndGraphLock(
                opA,
                "graph-a",
                unkeyed,
                parityFreshSnapshotError,
              );
              return { outcome: "ok" };
            });

          observed["assertGraphWriteLockConverges:other-graph"] =
            await captureParityOutcome(() => {
              assertGraphWriteLockConverges(opA, "graph-b", lockA);
              return { outcome: "ok" };
            });
          observed["assertGraphWriteLockConverges:other-transaction"] =
            await captureParityOutcome(() => {
              assertGraphWriteLockConverges(opB, "graph-a", lockA);
              return { outcome: "ok" };
            });
          observed["assertGraphWriteLockConverges:stale-snapshot"] =
            await captureParityOutcome(() => {
              assertGraphWriteLockConverges(
                opAStaleNoRow,
                "graph-a",
                lockAStaleNoRow,
              );
              return { outcome: "ok" };
            });
          observed["assertGraphWriteLockConverges:unkeyed"] =
            await captureParityOutcome(() => {
              assertGraphWriteLockConverges(opA, "graph-a", unkeyed);
              return { outcome: "ok" };
            });

          observed["executeGraphCommand:other-graph"] =
            await captureParityOutcome(async () => {
              await executeGraphCommand(opA, PARITY_NODE_COMMAND, {
                graphId: "graph-b",
                lock: lockA,
              });
              return { outcome: "ok" };
            });
          observed["executeGraphCommand:other-transaction"] =
            await captureParityOutcome(async () => {
              await executeGraphCommand(opB, PARITY_NODE_COMMAND, {
                graphId: "graph-a",
                lock: lockA,
              });
              return { outcome: "ok" };
            });
          observed["executeGraphCommand:stale-snapshot"] =
            await captureParityOutcome(async () => {
              commandCapture.coordination = undefined;
              await executeGraphCommand(opACmd, PARITY_NODE_COMMAND, {
                graphId: "graph-a",
                lock: lockACmdStale,
              });
              return {
                outcome: "ok",
                coordination:
                  commandCapture.coordination === "none" ? "none" : "token",
              };
            });
          observed["executeGraphCommand:unkeyed"] = await captureParityOutcome(
            async () => {
              commandCapture.coordination = undefined;
              await executeGraphCommand(opACmd, PARITY_NODE_COMMAND, {
                graphId: "graph-a",
                lock: unkeyed,
              });
              return {
                outcome: "ok",
                coordination:
                  commandCapture.coordination === "none" ? "none" : "token",
              };
            },
          );
        });
      });

      const expectedCases: Readonly<Record<string, ParityRecord>> =
        baseErrorParityFixture.cases as Readonly<Record<string, ParityRecord>>;
      expect(Object.keys(observed).toSorted()).toEqual(
        Object.keys(expectedCases).toSorted(),
      );

      // Spec §3.4: E-core adds exactly one detail key (`refusal`) to the
      // CompilerInvariantError only; every other field matches BASE verbatim.
      const normalizedObserved: Record<string, ParityRecord> = {};
      const observedRefusals: Record<string, unknown> = {};
      const expectedRefusals: Record<string, string> = {};

      for (const [caseName, expected] of Object.entries(expectedCases)) {
        const actual = requireDefined(observed[caseName]);
        if (
          expected.outcome === "threw" &&
          expected.errorClass === CompilerInvariantError.name
        ) {
          expectedRefusals[caseName] =
            caseName.endsWith(":other-graph") ?
              "EVIDENCE_OTHER_GRAPH"
            : "EVIDENCE_OTHER_GENERATION";
          if (actual.outcome === "threw") {
            observedRefusals[caseName] = actual.details?.["refusal"];
            const { refusal: _refusal, ...detailsWithoutRefusal } =
              actual.details ?? {};
            normalizedObserved[caseName] = {
              ...actual,
              details: detailsWithoutRefusal,
              detailKeys: actual.detailKeys.filter((key) => key !== "refusal"),
            };
          } else {
            normalizedObserved[caseName] = actual;
          }
        } else {
          normalizedObserved[caseName] = actual;
        }
      }

      expect(observedRefusals).toEqual(expectedRefusals);
      expect(normalizedObserved).toEqual(expectedCases);
    } finally {
      await backendA.close();
      await backendB.close();
    }
  });

  it("E-O7: Store and backend convergence paths share one MATCH_KEY_CONVERGENCE_REQUIRES_FRESH_SNAPSHOT owner", async () => {
    const staleAcquisitions: readonly GraphWriteFenceAcquisition[] = [
      { isolation: "repeatable_read", fenceRow: "none" },
      { isolation: "serializable", fenceRow: "none" },
      { isolation: "unknown", fenceRow: "advanced" },
      { isolation: "unknown", fenceRow: "none" },
    ];

    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const keyedTx = createKeyedAdvisoryTx(rawTx);
        const op = enterOperation(openTransactionSession(keyedTx));
        const port = graphCommandPortOf(op);

        for (const acquisition of staleAcquisitions) {
          const lock = acquiredGraphWriteLockFromCombinedFence(
            op,
            "graph-conv",
            acquisition,
            undefined,
          );
          const coordination = mintGraphCommandCoordination(
            port,
            "graph-conv",
            acquisition,
          );

          const storeError = await captureParityOutcome(() => {
            assertGraphWriteLockConverges(op, "graph-conv", lock);
            return { outcome: "ok" };
          });
          const backendError = await captureParityOutcome(() => {
            assertGraphCommandConvergenceIsolation(
              port,
              "graph-conv",
              coordination,
            );
            return { outcome: "ok" };
          });

          expect(storeError.outcome).toBe("threw");
          expect(storeError).toEqual(backendError);
        }
      });
    } finally {
      await backend.close();
    }

    // Static check: the literal appears exactly once across all of src/.
    const literal = '"MATCH_KEY_CONVERGENCE_REQUIRES_FRESH_SNAPSHOT"';
    const sourceRoot = path.join(PACKAGE_ROOT, "src");
    const hits: string[] = [];
    for (const file of collectSourceFiles(sourceRoot)) {
      const content = fs.readFileSync(file, "utf8");
      for (
        let index = content.indexOf(literal);
        index !== -1;
        index = content.indexOf(literal, index + literal.length)
      ) {
        hits.push(path.relative(PACKAGE_ROOT, file));
      }
    }
    expect(hits).toEqual(["src/backend/command-contract.ts"]);
  });

  it("E-O8: derives a fresh port token bound to each exact transparent wrapper port", async () => {
    const { backend } = createLocalSqliteBackend();
    try {
      await backend.transaction(async (rawTx) => {
        const recorded: {
          port: GraphCommandPort;
          coordination: "none" | GraphCommandCoordination;
        }[] = [];

        function makeDistinctPort(): GraphCommandPort {
          const port: GraphCommandPort = {
            session: "transaction",
            execute(command, context) {
              if (context.coordination !== "none") {
                assertGraphCommandCoordination(
                  port,
                  command,
                  context.coordination,
                );
              }
              recorded.push({ port, coordination: context.coordination });
              return Promise.resolve({
                outcome: "rejected",
                entity: "node",
                reason: "unknown",
              });
            },
          };
          return port;
        }

        const mintPort = makeDistinctPort();
        const wrapperPortOne = makeDistinctPort();
        const wrapperPortTwo = makeDistinctPort();
        const activePort: { current: GraphCommandPort } = { current: mintPort };

        const keyedTx = createKeyedAdvisoryTx(rawTx);
        Object.defineProperty(keyedTx, "commands", {
          configurable: true,
          enumerable: true,
          get(): GraphCommandPort {
            return activePort.current;
          },
        });

        const session = openTransactionSession(keyedTx);
        const op = enterOperation(session);

        // Lock minted on mintPort (lock.coordination is bound to mintPort).
        const lock = await lockRecordedGraphWrite(op, "graph-a", undefined);
        expect(isKeyedGraphWriteLock(lock)).toBe(true);

        // Command 1 runs through wrapperPortOne (distinct wrapper, no metadata carry from mintPort).
        activePort.current = wrapperPortOne;
        await executeGraphCommand(op, PARITY_NODE_COMMAND, {
          graphId: "graph-a",
          lock,
        });

        // Command 2 runs through wrapperPortTwo (second distinct wrapper).
        activePort.current = wrapperPortTwo;
        await executeGraphCommand(op, PARITY_NODE_COMMAND, {
          graphId: "graph-a",
          lock,
        });

        expect(recorded).toHaveLength(2);
        const first = requireDefined(recorded[0]);
        const second = requireDefined(recorded[1]);

        const firstCoord = requireDefined(
          first.coordination === "none" ? undefined : first.coordination,
        );
        const secondCoord = requireDefined(
          second.coordination === "none" ? undefined : second.coordination,
        );

        expect(first.port).toBe(wrapperPortOne);
        expect(second.port).toBe(wrapperPortTwo);
        expect(firstCoord).not.toBe(lock.coordination);
        expect(secondCoord).not.toBe(lock.coordination);
        expect(firstCoord).not.toBe(secondCoord);

        // Each token is bound to its own port's session identity and refused on the other.
        expect(
          presentFenceEvidence(
            wrapperPortOne,
            firstCoord,
            "graph-a",
            "post-fence-commits",
          ).decision,
        ).toBe("admitted");
        expect(
          presentFenceEvidence(
            wrapperPortTwo,
            firstCoord,
            "graph-a",
            "post-fence-commits",
          ).decision,
        ).toBe("evidence-refused");
        expect(
          presentFenceEvidence(
            wrapperPortTwo,
            secondCoord,
            "graph-a",
            "post-fence-commits",
          ).decision,
        ).toBe("admitted");
        expect(
          presentFenceEvidence(
            wrapperPortOne,
            secondCoord,
            "graph-a",
            "post-fence-commits",
          ).decision,
        ).toBe("evidence-refused");
        expect(kernelViewOf(op)?.calls.size).toBe(0);
      });
    } finally {
      await backend.close();
    }
  });

  it("E-O9: deleted and module-private fence helpers are absent from exports and src", () => {
    // Type-level pins: re-exporting any of these breaks tsc via unused @ts-expect-error.
    const noCoordinationExport: unknown =
      // @ts-expect-error -- graphCommandCoordinationAcquisition is module-private (E-O9)
      commandContract.graphCommandCoordinationAcquisition;
    const noAssertFencedExport: unknown =
      // @ts-expect-error -- assertFencedSnapshotIsFresh is deleted (E-O9)
      commandContract.assertFencedSnapshotIsFresh;
    const noLockAcquisitionExport: unknown =
      // @ts-expect-error -- graphWriteLockAcquisitionFor is deleted (E-O9)
      clockModule.graphWriteLockAcquisitionFor;
    expect([
      noCoordinationExport,
      noAssertFencedExport,
      noLockAcquisitionExport,
    ]).toEqual([undefined, undefined, undefined]);

    expect("graphCommandCoordinationAcquisition" in commandContract).toBe(
      false,
    );
    expect("assertFencedSnapshotIsFresh" in commandContract).toBe(false);
    expect("graphWriteLockAcquisitionFor" in clockModule).toBe(false);

    // Static scan: fenceAcquisitionOn matches only inside clock.ts's legacy arm doc comment;
    // graphWriteLockCoordinationFor has 0 matches across src.
    const sourceRoot = path.join(PACKAGE_ROOT, "src");
    const fenceAcquisitionMatches: string[] = [];
    const coordinationForMatches: string[] = [];
    for (const file of collectSourceFiles(sourceRoot)) {
      const relative = path.relative(PACKAGE_ROOT, file);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.includes("fenceAcquisitionOn")) {
          fenceAcquisitionMatches.push(
            `${relative}:${index + 1}:${line.trim()}`,
          );
        }
        if (line.includes("graphWriteLockCoordinationFor")) {
          coordinationForMatches.push(`${relative}:${index + 1}`);
        }
      }
    }
    expect(coordinationForMatches).toEqual([]);
    for (const match of fenceAcquisitionMatches) {
      expect(match.startsWith("src/store/recorded-capture/clock.ts:")).toBe(
        true,
      );
      expect(match).toContain("LP):");
    }
  });

  it("E-O10: clock.ts, write-fence-prelude.ts, and command-contract.ts never import kernelOperationOf or kernel values directly", () => {
    const ownedFiles = [
      "src/store/recorded-capture/clock.ts",
      "src/store/operations/write-fence-prelude.ts",
      "src/backend/command-contract.ts",
    ];
    const violations: string[] = [];

    for (const relativePath of ownedFiles) {
      const fullPath = path.join(PACKAGE_ROOT, relativePath);
      const sourceFile = ts.createSourceFile(
        fullPath,
        fs.readFileSync(fullPath, "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      for (const statement of sourceFile.statements) {
        if (!ts.isImportDeclaration(statement)) continue;
        const specifier =
          ts.isStringLiteral(statement.moduleSpecifier) ?
            statement.moduleSpecifier.text
          : "";
        const clause = statement.importClause;
        if (clause === undefined) continue;

        // Disallow any value import from backend/kernel/**.
        if (
          (specifier.includes("backend/kernel") ||
            specifier.startsWith("./kernel")) &&
          clause.phaseModifier !== ts.SyntaxKind.TypeKeyword
        ) {
          const bindings = clause.namedBindings;
          if (
            bindings !== undefined &&
            ts.isNamedImports(bindings) &&
            bindings.elements.some((element) => !element.isTypeOnly)
          ) {
            violations.push(
              `${relativePath} imports a kernel value from ${specifier}`,
            );
          }
        }

        // Disallow importing kernelOperationOf anywhere in owned files.
        const bindings = clause.namedBindings;
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const imported = (element.propertyName ?? element.name).text;
            if (imported === "kernelOperationOf") {
              violations.push(`${relativePath} imports kernelOperationOf`);
            }
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
