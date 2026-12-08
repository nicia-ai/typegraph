/**
 * THE RATCHET for Store-layer registries keyed by an object.
 *
 * Store state kept for a transaction (savepoint checkpoints, recorded-capture
 * scopes, a merge-apply frame's composition windows) is kept in side tables keyed
 * by the identity of a backend, target, context or native handle object. Each
 * such table decides its own scope implicitly: which bindings of one native
 * transaction share an entry follows from which object a caller happens to
 * pass, so two bindings of one transaction can disagree about savepoints,
 * fences and locks. Until that state is carried explicitly, this ratchet keeps
 * the set of such tables from growing.
 *
 * The invariant: every `WeakMap` / `WeakSet` / `Map` / `Set` constructed in the
 * Store layers whose key type is an object is listed in
 * {@link OBJECT_KEYED_COLLECTIONS} with what keys it, why, and how many
 * construction sites carry its label (multiset EQUALITY, both directions, so
 * a new one fails, a second one under an existing label fails, and a removed
 * one must be delisted), and the number of construction sites keyed by a
 * transaction binding, counted from the scan, may only go down.
 *
 * The key type is resolved with the type checker, so a key typed `object` and
 * an untyped `new Map()` whose type comes from its context are both seen; a
 * branded string key (`MergeKey`, `NodeId`) is a primitive and is not.
 */
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import { assertRatchetCount } from "./guards/ratchet-helper";
import {
  createScanProgram,
  PACKAGE_ROOT,
  type ScanProgram,
} from "./helpers/operation-scope-scan";

const STORE_LAYERS = [
  "store",
  "graph-merge",
  "identity",
  "provenance",
  "interchange",
] as const;

/** What a collection's key identifies. */
type KeyedBy =
  /** A transaction binding (backend/target), or a frame on one. Debt or a binding-owned table. */
  | "transaction-binding"
  /** A root backend: state that outlives every transaction on it. */
  | "root-backend"
  /** A caller's native driver handle. */
  | "native-handle"
  /** A transaction callback's runtime port object (one per context). */
  | "callback-context"
  /** Local to one function call: built and dropped by that call. */
  | "call-local"
  /** Not a backend, target, context or native handle. */
  | "other";

type Allowance = Readonly<{
  keyedBy: KeyedBy;
  reason: string;
  /** Construction sites carrying this label; 1 when omitted. */
  sites?: number;
}>;

/**
 * Every object-keyed collection in the Store layers, by `file#label` (the
 * declaration it initializes, or the enclosing function).
 */
const OBJECT_KEYED_COLLECTIONS: Readonly<Record<string, Allowance>> = {
  // --- keyed by a transaction binding -----------------------------------
  "store/claims/uniqueness-scope-conflict.ts#conflictsByGraph": {
    keyedBy: "other",
    reason:
      "Caches the scope checks for a graph definition. Every cache miss recomputes from the graph declarations and ontology.",
  },
  "store/claims/composition-windows.ts#openCompositionWindowVerdicts": {
    keyedBy: "transaction-binding",
    reason:
      "One merge-apply write frame on one binding, visible to bindings derived from it for that frame's duration; owned by the operation.",
  },
  "store/operations/composition-create.ts#deferredExistenceFrames": {
    keyedBy: "transaction-binding",
    reason: "One merge-apply write frame, as `openCompositionWindowVerdicts`.",
  },

  // --- keyed by a root backend ------------------------------------------
  "store/fixed-schema-working-copy.ts#FIXED_SCHEMA_BACKENDS": {
    keyedBy: "root-backend",
    reason: "Marks a fixed-schema working-copy root backend for its lifetime.",
  },
  "store/materialize-removals.ts#reclaimCache": {
    keyedBy: "root-backend",
    reason: "A per-root cache of reclaim plans; no transaction state.",
  },
  "store/root-savepoint-units.ts#ONE_CALL_AT_A_TIME_ROOTS": {
    keyedBy: "root-backend",
    reason:
      "Marks the exact engine createSqlBackend built over a caller's transaction, whose members are admitted one call at a time; read through the derivation chain by rootAdmitsConcurrentCalls, so library fan-outs run in order there. Holds no per-transaction state; process lifetime.",
  },
  "store/recorded-capture/clock.ts#ENSURED_ORIGINS_RELATIONS": {
    keyedBy: "root-backend",
    reason: "Records that a root backend's DDL was ensured; process lifetime.",
  },
  // --- keyed by a transaction callback's runtime ------------------------
  "store/runtime-port.ts#transactionStoreOwners": {
    keyedBy: "callback-context",
    reason: "Which Store owns one callback's context: per binding/view.",
  },
  "store/runtime-port.ts#evolvedTransactionOriginalOwners": {
    keyedBy: "callback-context",
    reason: "The evolved callback's original Store: per binding/view.",
  },
  "store/runtime-port.ts#storeRuntimeTokens": {
    keyedBy: "other",
    reason:
      "One identity token per Store runtime, so the owner maps compare tokens rather than hold a runtime whose members demand an operation.",
  },
  "store/runtime-port.ts#ownStoreRuntimes": {
    keyedBy: "other",
    reason:
      "The runtime ports this copy's Store constructor built, so interchange can hand a call on a Store another copy of TypeGraph built to that copy, and durable operations can refuse such a Store (whose private option keys it never reads).",
  },
  "store/runtime-port.ts#interchangeRegistry": {
    keyedBy: "other",
    reason:
      "The process-wide registry, under a global symbol, of each Store runtime port's interchange entry points, filled by the copy of TypeGraph that built the Store, so another copy hands an interchange call on that Store to its own copy.",
  },
  "store/runtime-port.ts#evolvedTransactionStores": {
    keyedBy: "callback-context",
    reason: "The evolved callback's temporary view: per binding/view.",
  },
  "store/runtime-port.ts#activeTransactionContexts": {
    keyedBy: "callback-context",
    reason: "Whether one callback is still running: per attempt's callback.",
  },
  "store/runtime-port.ts#scopedTransactionRuntimes": {
    keyedBy: "callback-context",
    reason: "A measure scope's runtime → its callback's runtime.",
  },
  // --- not keyed by a backend, target, context or native handle ---------
  "graph-merge/clustering.ts#offendingSet": {
    keyedBy: "other",
    reason: "Merge clusters.",
  },
  "graph-merge/ingestion-branch.ts#PRIVATE_BRANCHES": {
    keyedBy: "other",
    reason: "Ingestion branch handles.",
  },
  "graph-merge/merge.ts#baseSurvivingEdges": {
    keyedBy: "other",
    reason: "Match edges.",
  },
  "graph-merge/mutation-plan.ts#seen": {
    keyedBy: "other",
    reason: "Cycle guard over property values.",
  },
  "graph-merge/review-evidence.ts#reviewOptionEvidence": {
    keyedBy: "other",
    reason: "Cycle guard over option values.",
  },
  "graph-merge/review-evidence.ts#nextAncestors": {
    keyedBy: "other",
    reason: "Cycle guard over option values.",
  },
  "graph-merge/union-find.ts#parent": {
    keyedBy: "other",
    reason: "Generic union-find over merge keys.",
  },
  "identity/schema-transition.ts#IDENTITY_DDL_RACES": {
    keyedBy: "other",
    reason: "Error objects.",
  },
  "identity/separation.ts#provenSeparationReadiness": {
    keyedBy: "other",
    reason: "KindRegistry.",
  },
  "interchange/import.ts#failedMoves": {
    keyedBy: "other",
    reason: "Composition moves.",
  },
  "interchange/import.ts#gaps": {
    keyedBy: "other",
    reason: "Composition moves.",
  },
  "interchange/import.ts#failures": {
    keyedBy: "other",
    reason: "Composition moves (two functions).",
    sites: 2,
  },
  "interchange/ingestion-import-target.ts#INGESTION_IMPORT_TARGETS": {
    keyedBy: "other",
    reason: "Ingestion handles.",
  },
  "interchange/stream-source.ts#sources": {
    keyedBy: "other",
    reason:
      "Process-wide. Both module formats must identify the source backend before a direct export opens its snapshot.",
  },
  "provenance/section.ts#operations": {
    keyedBy: "other",
    reason:
      "Admitted provenance calls for one graph, held by the native transaction generation's section. The entry is removed when the call exits.",
  },
  "provenance/scope.ts#evolvedScopes": {
    keyedBy: "other",
    reason: "Keyed by a Store (an evolved view).",
  },
  "store/algorithms/find-cycles.ts#pathNodes": {
    keyedBy: "call-local",
    reason: "Tracks the vertices on one depth-first search path.",
  },
  "store/algorithms/find-cycles.ts#distances": {
    keyedBy: "call-local",
    reason: "Tracks shortest return distances to one cycle start.",
  },
  "store/algorithms/find-cycles.ts#vertices": {
    keyedBy: "call-local",
    reason: "Indexes search vertices in one strongly connected component.",
  },
  "store/algorithms/find-cycles.ts#representativeHops": {
    keyedBy: "call-local",
    reason: "Chooses one outgoing edge per target vertex.",
  },
  "store/algorithms/tarjan.ts#visited": {
    keyedBy: "call-local",
    reason:
      "Tracks each vertex during a single strongly connected components traversal.",
  },
  "store/acyclicity.ts#byRegistry": {
    keyedBy: "other",
    reason: "KindRegistry.",
  },
  "store/acyclicity.ts#acyclicEdgeRelationsCache": {
    keyedBy: "other",
    reason: "GraphDef.",
  },
  "store/acyclicity.ts#acyclicEdgeKindPlacementsCache": {
    keyedBy: "other",
    reason: "GraphDef.",
  },
  "store/embedding-sync.ts#embeddingFieldsCache": {
    keyedBy: "other",
    reason: "Zod schemas.",
  },
  "store/reserved-keys.ts#assertSchemaKeysAreFree": {
    keyedBy: "other",
    reason: "Cycle guard over Zod schemas.",
  },
  "store/operation-scope.ts#handedOutSessions": {
    keyedBy: "other",
    reason:
      "Marks a TransactionSession whose surface sessionSurface handed out, so installSessionCaptureOverrides refuses a later install (SESSION_SURFACE_HANDED_OUT). Keyed by the session object itself, never by a backend or target.",
  },
  "store/operation-scope.ts#activeKernelUnits": {
    keyedBy: "other",
    reason:
      "K1b savepoint scope: the active kernel child unit of one Operation root while its Store-owned savepoint body runs. Weakly keyed by the root and restored on scope exit.",
  },
  "store/operation-scope.ts#judgedUnitFailures": {
    keyedBy: "other",
    reason:
      "The exact failure already judged inside an open Operation savepoint unit. Weakly keyed by the unit, never a backend or transaction binding.",
  },
  "store/operation-scope.ts#mintedOperations": {
    keyedBy: "other",
    reason:
      "Maps each Operation constructed by this copy, including inherited step operations and registered backend derivations, to itself; it holds no transaction binding state.",
  },
  "store/operation-scope.ts#rootCallBackends": {
    keyedBy: "call-local",
    reason:
      "Remembers the original root backend for each per-call root operation, including its overlays; keyed by that root operation.",
  },
  "backend/root-dispatch-backend.ts#ROOT_DISPATCH_BACKENDS": {
    keyedBy: "other",
    reason:
      "One root call overlay's kernel operation selects its derived member target inside invokeBase.",
  },
  "store/operation-scope.ts#resolvedKernelOperations": {
    keyedBy: "other",
    reason:
      "K1b kernel overlay cache: a per-operation resolved kernel overlay, weakly keyed by Operation and never iterated.",
  },
  "store/operation-scope.ts#sessionCaptureTables": {
    keyedBy: "other",
    reason:
      "K1b session capture snapshot: tables installed on one TransactionSession, weakly keyed by that session and never iterated across sessions; each operation records the count present when it entered.",
  },
  "store/operation-scope.ts#settledBoundSessions": {
    keyedBy: "other",
    reason:
      "Marks the TransactionSession whose bound-session binder settled, even on rejection, so a capture table cannot be installed after the session escaped that binder. Keyed by the session itself, never by a backend or native handle.",
  },
  "store/operation-scope.ts#session": {
    keyedBy: "other",
    reason:
      "A TransactionSession's root calls whose kernel call no bracket started (SESSION_UNBRACKETED): held on the session itself and keyed by the kernel call objects, so the session's generation end can end them. No backend, target or native handle keys it.",
  },
  "store/savepoint-state.ts#checkpoints": {
    keyedBy: "other",
    reason:
      "Checkpoint functions of one native transaction, held on its NativeTransactionState.",
  },
  "store/store.ts#nonEmpty": {
    keyedBy: "other",
    reason: "Schema change entries (two sites).",
    sites: 2,
  },
  "store/store.ts#IDENTITY_FACADES": {
    keyedBy: "other",
    reason: "Keyed by a Store.",
  },
  "store/subgraph.ts#sharedSubgraphPlans": {
    keyedBy: "other",
    reason: "Batch items.",
  },
  "store/subgraph.ts#introspectorCache": {
    keyedBy: "other",
    reason: "GraphDef.",
  },
  "store/claims/composition-claims.ts#compositionHoldersCache": {
    keyedBy: "other",
    reason: "KindRegistry.",
  },
};

/**
 * Baseline counts (`registry:transaction-binding-keyed`,
 * `registry:transaction-member-probes`) live in
 * `tests/guards/ratchet-baselines.json` and are enforced through the shared
 * ratchet helper (`tests/guards/ratchet-helper.ts`).
 */

const PRIMITIVE_FLAGS =
  ts.TypeFlags.StringLike |
  ts.TypeFlags.NumberLike |
  ts.TypeFlags.BooleanLike |
  ts.TypeFlags.BigIntLike |
  ts.TypeFlags.ESSymbolLike |
  ts.TypeFlags.EnumLike |
  ts.TypeFlags.Undefined |
  ts.TypeFlags.Null |
  ts.TypeFlags.Void;

/** A primitive, a union of primitives, or a branded primitive. */
function isPrimitiveKey(type: ts.Type): boolean {
  if ((type.flags & PRIMITIVE_FLAGS) !== 0) return true;
  if (type.isUnion()) return type.types.every((part) => isPrimitiveKey(part));
  if (type.isIntersection()) {
    return type.types.some((part) => isPrimitiveKey(part));
  }
  return false;
}

const COLLECTION_CONSTRUCTORS = new Set(["WeakMap", "WeakSet", "Map", "Set"]);

/** The first type argument of a collection type, unwrapping context. */
function collectionKeyType(
  checker: ts.TypeChecker,
  node: ts.NewExpression,
): ts.Type | undefined {
  const own = checker.getTypeArguments(
    checker.getTypeAtLocation(node) as ts.TypeReference,
  )[0];
  if (own !== undefined && (own.flags & ts.TypeFlags.Any) === 0) return own;
  // An untyped `new Map()` takes its type from where it is returned or
  // assigned: unwrap `undefined` and a Promise, then read the collection.
  const contextual = checker.getContextualType(node);
  if (contextual === undefined) return own;
  const unwrapped = checker.getNonNullableType(contextual);
  const awaited = checker.getAwaitedType(unwrapped) ?? unwrapped;
  const parts = awaited.isUnion() ? awaited.types : [awaited];
  return (
    parts
      .map((part) => checker.getTypeArguments(part as ts.TypeReference)[0])
      .find((key) => key !== undefined) ?? own
  );
}

function declarationName(name: ts.Node): string | undefined {
  return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) ?
      name.text
    : undefined;
}

/** The declaration a collection initializes, or its enclosing function. */
function collectionLabel(node: ts.Node): string {
  for (let current = node.parent; ; current = current.parent) {
    if (
      ts.isVariableDeclaration(current) ||
      ts.isPropertyDeclaration(current) ||
      ts.isPropertyAssignment(current)
    ) {
      const name = declarationName(current.name);
      if (name !== undefined) return name;
    }
    if (
      (ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) &&
      current.name !== undefined
    ) {
      return declarationName(current.name) ?? "anonymous";
    }
    if (ts.isSourceFile(current)) return "module";
  }
}

type ScanResult = Readonly<{
  /** `file#label` → how many construction sites carry it. */
  collections: ReadonlyMap<string, number>;
  transactionProbes: number;
}>;

function scanStoreLayers(scan: ScanProgram): ScanResult {
  const roots = STORE_LAYERS.map(
    (layer) => path.join(PACKAGE_ROOT, "src", layer) + path.sep,
  );
  const collections = new Map<string, number>();
  const rootDispatchFile = path.join(
    PACKAGE_ROOT,
    "src/backend/root-dispatch-backend.ts",
  );
  let transactionProbes = 0;
  for (const file of scan.sourceFiles) {
    if (
      !roots.some((root) => file.startsWith(root)) &&
      file !== rootDispatchFile
    )
      continue;
    const source = scan.program.getSourceFile(file);
    if (source === undefined) continue;
    const relative = path
      .relative(path.join(PACKAGE_ROOT, "src"), file)
      .replaceAll(path.sep, "/");
    const visit = (node: ts.Node): void => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        COLLECTION_CONSTRUCTORS.has(node.expression.text)
      ) {
        const key = collectionKeyType(scan.checker, node);
        if (key === undefined || !isPrimitiveKey(key)) {
          const label = `${relative}#${collectionLabel(node)}`;
          collections.set(label, (collections.get(label) ?? 0) + 1);
        }
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
        ts.isStringLiteralLike(node.left) &&
        node.left.text === "transaction"
      ) {
        transactionProbes += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { collections, transactionProbes };
}

describe("transaction registry ratchet", () => {
  // One type-checked program over `src`; coverage instrumentation slows it.
  const scanned = (() => {
    let result: ScanResult | undefined;
    return () => {
      result ??= scanStoreLayers(createScanProgram({}));
      return result;
    };
  })();

  it(
    "every object-keyed collection in the Store layers is listed, and every listing exists",
    { timeout: 180_000 },
    () => {
      const found = Object.fromEntries(
        [...scanned().collections].toSorted(([left], [right]) =>
          left.localeCompare(right),
        ),
      );
      const listed = Object.fromEntries(
        Object.entries(OBJECT_KEYED_COLLECTIONS)
          .map(([label, allowance]) => [label, allowance.sites ?? 1] as const)
          .toSorted(([left], [right]) => left.localeCompare(right)),
      );
      expect(found).toEqual(listed);
    },
  );

  it(
    "collections keyed by a transaction binding only decrease",
    { timeout: 180_000 },
    () => {
      // Counted from the construction sites the scan found, so a registry that
      // reuses a listed label, or one the listing has not caught up with, is
      // counted rather than assumed away.
      const count = [...scanned().collections]
        .filter(
          ([label]) =>
            OBJECT_KEYED_COLLECTIONS[label]?.keyedBy === "transaction-binding",
        )
        .reduce((total, [, sites]) => total + sites, 0);
      assertRatchetCount("registry:transaction-binding-keyed", count);
      expect(count).toBeGreaterThanOrEqual(0);
    },
  );

  it('"transaction" in probes only decrease', { timeout: 180_000 }, () => {
    const probes = scanned().transactionProbes;
    assertRatchetCount("registry:transaction-member-probes", probes);
    expect(probes).toBeGreaterThanOrEqual(0);
  });
});
