/**
 * TypeGraph Error Hierarchy
 *
 * All errors extend TypeGraphError with:
 * - `code`: Machine-readable error code for programmatic handling
 * - `category`: Classification for error handling strategies
 * - `suggestion`: Optional recovery guidance for users
 * - `details`: Structured context about the error
 *
 * @example
 * ```typescript
 * try {
 *   await store.nodes.Person.create({ name: "" });
 * } catch (error) {
 *   if (isTypeGraphError(error)) {
 *     console.error(error.toUserMessage());
 *     if (isUserRecoverable(error)) {
 *       // Show to user for correction
 *     }
 *   }
 * }
 * ```
 */

import type { EdgeCardinalityDeclaration } from "../backend/types";
import type { KindEntity } from "../core/types";
import type { OntologyChange } from "../schema/migration";
import type { SchemaDiff } from "../schema/migration";
import type { UniquenessClaimGate } from "../schema/uniqueness-claim-gate";
import type { EdgeCardinalityDirection } from "../store/claims/edge-claims";
import type { ConstraintFenceViolation } from "../store/claims/verify";
// Type-only imports: `materialize-indexes.ts` and `claims/verify.ts`
// value-import `ConfigurationError` / `MigrationError` from this file, but
// type-only imports are erased at runtime so these back-edges do not create
// a value cycle.
import type { MaterializeIndexesResult } from "../store/materialize-indexes";
import type { CompositionCascadedPart } from "../store/types";
import { formatBaseSchemaVersion } from "../utils/base-schema-version";

// ============================================================
// Types
// ============================================================

/**
 * Error category for programmatic handling.
 *
 * - `user`: Caused by invalid input or incorrect usage. Recoverable by fixing input.
 * - `constraint`: Business rule or schema constraint violation. Recoverable by changing data.
 * - `system`: Internal error or infrastructure issue. May require investigation or retry.
 */
export type ErrorCategory = "user" | "constraint" | "system";

/**
 * Options for TypeGraphError constructor.
 */
export type TypeGraphErrorOptions = Readonly<{
  /** Structured context about the error */
  details?: Record<string, unknown>;
  /** Error category for handling strategies */
  category: ErrorCategory;
  /** Recovery guidance for users */
  suggestion?: string;
  /** Underlying cause of the error */
  cause?: unknown;
}>;

function formatCause(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.stack ?? cause.message;
  }
  if (typeof cause === "string") {
    return cause;
  }
  if (
    typeof cause === "number" ||
    typeof cause === "boolean" ||
    typeof cause === "bigint"
  ) {
    return String(cause);
  }
  if (typeof cause === "symbol") {
    return cause.description ?? "Symbol";
  }
  if (cause === undefined) {
    return "Unknown cause";
  }

  try {
    return JSON.stringify(cause);
  } catch (error) {
    return `Unserializable cause: ${
      error instanceof Error ? error.message : "Unknown error"
    }`;
  }
}

// ============================================================
// Base Error
// ============================================================

/**
 * Base error class for all TypeGraph errors.
 *
 * Provides structured error information for both programmatic handling
 * and user-friendly messages.
 */
export class TypeGraphError extends Error {
  /** Machine-readable error code (e.g., "VALIDATION_ERROR") */
  readonly code: string;

  /** Error category for handling strategies */
  readonly category: ErrorCategory;

  /** Structured context about the error */
  readonly details: Readonly<Record<string, unknown>>;

  /** Recovery guidance for users */
  readonly suggestion?: string;

  constructor(message: string, code: string, options: TypeGraphErrorOptions) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "TypeGraphError";
    this.code = code;
    this.category = options.category;
    this.details = Object.freeze(options.details ?? {});
    if (options.suggestion !== undefined) {
      this.suggestion = options.suggestion;
    }
  }

  /**
   * Returns a user-friendly error message with suggestion if available.
   */
  toUserMessage(): string {
    if (this.suggestion) {
      return `${this.message}\n\nSuggestion: ${this.suggestion}`;
    }
    return this.message;
  }

  /**
   * Returns a detailed string representation for logging.
   */
  toLogString(): string {
    const lines = [
      `[${this.code}] ${this.message}`,
      `  Category: ${this.category}`,
    ];

    if (this.suggestion) {
      lines.push(`  Suggestion: ${this.suggestion}`);
    }

    const detailKeys = Object.keys(this.details);
    if (detailKeys.length > 0) {
      lines.push(`  Details: ${JSON.stringify(this.details)}`);
    }

    if (this.cause) {
      lines.push(`  Cause: ${formatCause(this.cause)}`);
    }

    return lines.join("\n");
  }
}

// ============================================================
// Validation Errors (category: "user")
// ============================================================

/**
 * Validation issue from Zod or custom validation.
 */
export type ValidationIssue = Readonly<{
  /** Path to the invalid field (e.g., "address.city") */
  path: string;
  /** Human-readable error message */
  message: string;
  /** Zod error code if from Zod validation */
  code?: string;
  /**
   * The identity assertion the issue is about, carried structurally so
   * consumers (e.g. interchange import error reporting) never have to parse
   * the human-readable message for it.
   */
  assertionId?: string;
}>;

/**
 * The stable {@link ValidationIssue.code} every inverted-validity-window
 * refusal carries, so a caller can recognize that specific failure without
 * matching on the message. `ValidationError`'s own code is the family-wide
 * `VALIDATION_ERROR`, so the discriminator lives on the issue — mirroring the
 * identity-import window refusal (`IDENTITY_IMPORT_INVALID_WINDOW`).
 *
 * A write carrying it was refused because `validTo` precedes the row's
 * effective `validFrom`: the row would have stopped being true before it
 * started, observable at no `asOf` coordinate at all. Zero-width windows
 * (`validTo === validFrom`) are legal and never raise it.
 */
export const INVERTED_VALIDITY_WINDOW_CODE = "INVERTED_VALIDITY_WINDOW";

/**
 * The stable {@link ValidationIssue.code} carried by a refusal to accept a
 * `validFrom` the write cannot apply: the target row is LIVE, and an in-place
 * update never rewrites a live row's lower bound — that bound is history.
 * `ValidationError`'s own code is the family-wide `VALIDATION_ERROR`, so the
 * discriminator lives on the issue — mirroring
 * {@link INVERTED_VALIDITY_WINDOW_CODE}.
 *
 * Only a bound naming a DIFFERENT instant than the row already stores raises it.
 * Restating the stored bound is legal and writes nothing new, and a resurrection
 * — which does rewrite `valid_from` — applies a stated bound rather than
 * refusing it.
 *
 * The message names both instants: the one stated and the one the row stores, so
 * the caller can restate the stored bound without a second read.
 */
export const IMMUTABLE_VALIDITY_LOWER_BOUND_CODE =
  "IMMUTABLE_VALIDITY_LOWER_BOUND";

/**
 * Stable {@link ValidationIssue.code} for an edge-id ownership mismatch.
 *
 * Edge ids are graph-global. A collection-scoped write therefore has to prove
 * that the stored row has the collection's kind and, when the caller supplies
 * endpoints, the same immutable endpoints. This refusal prevents a collection
 * from mutating another kind's row and prevents an upsert from silently
 * ignoring an attempted repoint.
 */
export const EDGE_IDENTITY_MISMATCH_CODE = "EDGE_IDENTITY_MISMATCH";

/**
 * The stable {@link ValidationIssue.code} carried when two different values a
 * query compiles to SQL would share one generated SQL name. The comparison is
 * the strictest one a supported engine applies: PostgreSQL clips an identifier
 * to its first 63 bytes, and both PostgreSQL (for unquoted names) and SQLite
 * compare relation and column names without regard to ASCII letter case. Such
 * a query fails, or returns another value's data, on at least one engine, so
 * it is refused on every engine before any SQL is sent.
 *
 * Each issue's `path` names the SQL scope (the WITH list, the columns of one
 * CTE, or the result columns) and its message names both generated names.
 * Use aliases that differ in more than letter case and early in the name, or
 * rename the selected value so the two no longer meet.
 */
export const SQL_IDENTIFIER_COLLISION_CODE = "SQL_IDENTIFIER_COLLISION";

/**
 * The stable {@link ValidationIssue.code} carried when a result column the
 * library reads back by name (a selected field, a node or edge column, or an
 * `aggregate()` key) would be longer than PostgreSQL's 63-byte identifier
 * limit. PostgreSQL clips the name, so the value would come back under a
 * different key; the query is refused on every engine instead. Shorten the
 * alias or the key.
 */
export const SQL_IDENTIFIER_TOO_LONG_CODE = "SQL_IDENTIFIER_TOO_LONG";

/**
 * The stable {@link ValidationIssue.code} every "this id is already taken"
 * create refusal carries, whichever way the create found out: its own existence
 * probe, or the engine refusing the INSERT. `ValidationError`'s own code is the
 * family-wide `VALIDATION_ERROR`, so the discriminator lives on the issue —
 * mirroring {@link INVERTED_VALIDITY_WINDOW_CODE}.
 *
 * `details.entityType` says whether a node or an edge was refused and
 * `details.kind` names its kind. `details.id` names the taken id, and is absent
 * only when the refused statement inserted MORE THAN ONE row: the engine reports
 * that the statement collided without saying which row did.
 */
export const ENTITY_ALREADY_EXISTS_CODE = "ENTITY_ALREADY_EXISTS";

/**
 * The stable {@link ValidationIssue.code} carried when a write over an
 * existing row would not keep the stored value of a property it does not
 * change: the kind's schema, which re-validates the whole row, refuses that
 * value or turns it into another one. The issue's `path` names the property.
 *
 * Nothing is written. State the property in the update, as a create would
 * state it, or make the schema accept its own output unchanged.
 */
export const STORED_PROPERTY_NOT_PRESERVED_CODE =
  "STORED_PROPERTY_NOT_PRESERVED";

/**
 * Details for ValidationError.
 */
export type ValidationErrorDetails = Readonly<{
  /** Type of entity being validated */
  entityType?: KindEntity;
  /** Kind/type name of the entity */
  kind?: string;
  /** Operation being performed */
  operation?: "create" | "update" | "delete" | "hardDelete";
  /** Entity ID if updating */
  id?: string;
  /** Individual validation issues */
  issues: readonly ValidationIssue[];
}>;

/**
 * Thrown when schema validation fails during node or edge operations.
 *
 * @example
 * ```typescript
 * try {
 *   await store.nodes.Person.create({ email: "invalid" });
 * } catch (error) {
 *   if (error instanceof ValidationError) {
 *     console.log(error.details.issues);
 *     // [{ path: "email", message: "Invalid email" }]
 *   }
 * }
 * ```
 */
export class ValidationError extends TypeGraphError {
  declare readonly details: ValidationErrorDetails;

  constructor(
    message: string,
    details: ValidationErrorDetails,
    options?: { cause?: unknown; suggestion?: string },
  ) {
    const fieldList =
      details.issues.length > 0 ?
        details.issues.map((index) => index.path || "(root)").join(", ")
      : "unknown";

    super(message, "VALIDATION_ERROR", {
      details,
      category: "user",
      suggestion:
        options?.suggestion ??
        `Check the following fields: ${fieldList}. See error.details.issues for specific validation failures.`,
      cause: options?.cause,
    });
    this.name = "ValidationError";
  }
}

// ============================================================
// Not Found Errors (category: "user")
// ============================================================

/**
 * Details for NodeNotFoundError.
 */
export type NodeNotFoundErrorDetails = Readonly<{
  kind: string;
  id: string;
}>;

/**
 * Thrown when a node is not found.
 *
 * @example
 * ```typescript
 * try {
 *   await store.nodes.Person.get("nonexistent-id");
 * } catch (error) {
 *   if (error instanceof NodeNotFoundError) {
 *     console.log(error.details.kind, error.details.id);
 *   }
 * }
 * ```
 */
export class NodeNotFoundError extends TypeGraphError {
  declare readonly details: NodeNotFoundErrorDetails;

  constructor(kind: string, id: string, options?: { cause?: unknown }) {
    super(`Node not found: ${kind}/${id}`, "NODE_NOT_FOUND", {
      details: { kind, id },
      category: "user",
      suggestion: `Verify the node ID "${id}" exists and has not been deleted.`,
      cause: options?.cause,
    });
    this.name = "NodeNotFoundError";
  }
}

/**
 * Details for EdgeNotFoundError.
 */
export type EdgeNotFoundErrorDetails = Readonly<{
  kind: string;
  id: string;
}>;

/**
 * Thrown when an edge is not found.
 */
export class EdgeNotFoundError extends TypeGraphError {
  declare readonly details: EdgeNotFoundErrorDetails;

  constructor(kind: string, id: string, options?: { cause?: unknown }) {
    super(`Edge not found: ${kind}/${id}`, "EDGE_NOT_FOUND", {
      details: { kind, id },
      category: "user",
      suggestion: `Verify the edge ID "${id}" exists and has not been deleted.`,
      cause: options?.cause,
    });
    this.name = "EdgeNotFoundError";
  }
}

/**
 * Details for KindNotFoundError.
 */
export type KindNotFoundErrorDetails = Readonly<{
  kindName: string;
  entity: KindEntity;
  graphId?: string;
}>;

/**
 * Thrown when an operation references a kind that isn't registered on
 * the graph — `getNodeCollectionOrThrow` against an unknown kind, a
 * `materializeIndexes({ kinds })` filter naming a missing kind, an
 * extension referencing an unresolved endpoint, search facade typos,
 * etc. Carries the offending `kindName` and `entity` plus the host
 * `graphId` so logs are unambiguous when multiple stores share a
 * process.
 */
export class KindNotFoundError extends TypeGraphError {
  declare readonly details: KindNotFoundErrorDetails;
  readonly kindName: string;
  readonly entity: KindEntity;

  constructor(
    kindName: string,
    entity: KindEntity,
    options?: Readonly<{
      graphId?: string;
      suggestion?: string;
      cause?: unknown;
    }>,
  ) {
    const where =
      options?.graphId === undefined ? "" : ` on graph "${options.graphId}"`;
    super(
      `${entity === "node" ? "Node" : "Edge"} kind "${kindName}" is not registered${where}.`,
      "KIND_NOT_FOUND",
      {
        details: {
          kindName,
          entity,
          ...(options?.graphId === undefined ?
            {}
          : { graphId: options.graphId }),
        },
        category: "user",
        suggestion:
          options?.suggestion ??
          "Compile-time kinds come from defineGraph; extension kinds appear after store.evolve() returns. Check store.introspect() for the registered set.",
        cause: options?.cause,
      },
    );
    this.name = "KindNotFoundError";
    this.kindName = kindName;
    this.entity = entity;
  }
}

export type RuntimeKindTokenFailure =
  | "invalid"
  | "wrong-entity"
  | "wrong-kind"
  | "wrong-store"
  | "stale"
  | "schema-mismatch"
  | "unreconciled";

/**
 * Refuses runtime-kind evidence that was forged, misapplied, or licensed for a
 * different reconciled store schema.
 */
export class RuntimeKindTokenError extends TypeGraphError {
  readonly reason: RuntimeKindTokenFailure;

  constructor(
    reason: RuntimeKindTokenFailure,
    entity: KindEntity,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    const messages: Record<RuntimeKindTokenFailure, string> = {
      invalid: "Runtime-kind evidence is not a TypeGraph-issued token.",
      "wrong-entity": `Runtime-kind evidence does not describe a ${entity} kind.`,
      "wrong-kind": "Runtime-kind evidence was altered after it was issued.",
      "wrong-store":
        "Runtime-kind evidence belongs to a different Store instance.",
      stale:
        "Runtime-kind evidence does not match the Store's reconciled schema.",
      "schema-mismatch": `The supplied graph-extension definition does not match the registered ${entity} kind.`,
      unreconciled:
        "Runtime-kind evidence requires a Store with reconciled schema metadata.",
    };
    super(messages[reason], "RUNTIME_KIND_TOKEN_ERROR", {
      category: "user",
      details: { reason, entity, ...details },
      suggestion:
        reason === "stale" || reason === "wrong-store" ?
          "Mint a new token from the Store instance that will execute the operation."
        : "Mint tokens with store.runtimeNodeKind(...) or store.runtimeEdgeKind(...).",
    });
    this.name = "RuntimeKindTokenError";
    this.reason = reason;
  }
}

/**
 * Details for NodeConstraintNotFoundError.
 */
export type NodeConstraintNotFoundErrorDetails = Readonly<{
  constraintName: string;
  kind: string;
}>;

/**
 * Thrown when a uniqueness constraint name is not found on a node kind.
 */
export class NodeConstraintNotFoundError extends TypeGraphError {
  declare readonly details: NodeConstraintNotFoundErrorDetails;

  constructor(
    constraintName: string,
    kind: string,
    options?: { cause?: unknown },
  ) {
    super(
      `Constraint not found: "${constraintName}" on node kind "${kind}"`,
      "CONSTRAINT_NOT_FOUND",
      {
        details: { constraintName, kind },
        category: "user",
        suggestion: `Verify the constraint name "${constraintName}" is defined in the unique constraints for "${kind}".`,
        cause: options?.cause,
      },
    );
    this.name = "NodeConstraintNotFoundError";
  }
}

/**
 * Details for NodeIndexNotFoundError.
 */
export type NodeIndexNotFoundErrorDetails = Readonly<{
  indexName: string;
  kind: string;
}>;

/**
 * Thrown when a declared node index name is not found on a node kind.
 */
export class NodeIndexNotFoundError extends TypeGraphError {
  declare readonly details: NodeIndexNotFoundErrorDetails;

  constructor(indexName: string, kind: string, options?: { cause?: unknown }) {
    super(
      `Index not found: "${indexName}" on node kind "${kind}"`,
      "INDEX_NOT_FOUND",
      {
        details: { indexName, kind },
        category: "user",
        suggestion: `Verify the index name "${indexName}" is declared via defineNodeIndex for "${kind}" and passed to defineGraph({ indexes }).`,
        cause: options?.cause,
      },
    );
    this.name = "NodeIndexNotFoundError";
  }
}

// ============================================================
// Constraint Errors (category: "constraint")
// ============================================================

/**
 * Details for EndpointNotFoundError.
 */
export type EndpointNotFoundErrorDetails = Readonly<{
  edgeKind: string;
  endpoint: "from" | "to";
  nodeKind: string;
  nodeId: string;
}>;

/**
 * Thrown when edge endpoint node does not exist or is deleted.
 */
export class EndpointNotFoundError extends TypeGraphError {
  declare readonly details: EndpointNotFoundErrorDetails;

  constructor(
    details: EndpointNotFoundErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Endpoint node not found for edge "${details.edgeKind}": ${details.nodeKind}/${details.nodeId} (${details.endpoint})`,
      "ENDPOINT_NOT_FOUND",
      {
        details,
        category: "constraint",
        suggestion: `Ensure the ${details.endpoint} node exists before creating the edge.`,
        cause: options?.cause,
      },
    );
    this.name = "EndpointNotFoundError";
  }
}

/**
 * Details for EndpointError.
 */
export type EndpointErrorDetails = Readonly<{
  edgeKind: string;
  /** All requested kinds for a disjunctive traversal. */
  edgeKinds?: readonly string[];
  endpoint: "from" | "to";
  actualKind: string;
  expectedKinds: readonly string[];
}>;

/**
 * Thrown when edge endpoint has wrong node type on "from" or "to".
 */
export class EndpointError extends TypeGraphError {
  declare readonly details: EndpointErrorDetails;

  constructor(details: EndpointErrorDetails, options?: { cause?: unknown }) {
    const expected = details.expectedKinds.join(" | ");
    const edges =
      details.edgeKinds?.map((kind) => `"${kind}"`).join(" | ") ??
      `"${details.edgeKind}"`;
    super(
      `Invalid ${details.endpoint} endpoint for edge ${edges}: got "${details.actualKind}", expected ${expected}`,
      "ENDPOINT_ERROR",
      {
        details,
        category: "constraint",
        suggestion: `Use a node of type ${expected} as the ${details.endpoint} endpoint.`,
        cause: options?.cause,
      },
    );
    this.name = "EndpointError";
  }
}

/**
 * Details for EndpointPairError.
 */
export type EndpointPairErrorDetails = Readonly<{
  edgeKind: string;
  endpoint: "pair";
  fromKind: string;
  toKind: string;
  allowedPairs: readonly Readonly<{ from: string; to: string }>[];
}>;

/**
 * Thrown when an edge connects an invalid/undeclared endpoint pair.
 */
export class EndpointPairError extends TypeGraphError {
  declare readonly details: EndpointPairErrorDetails;

  constructor(
    details: Readonly<{
      edgeKind: string;
      fromKind: string;
      toKind: string;
      allowedPairs: readonly Readonly<{ from: string; to: string }>[];
    }>,
    options?: { cause?: unknown },
  ) {
    const fullDetails: EndpointPairErrorDetails = {
      ...details,
      endpoint: "pair",
    };
    const allowed = fullDetails.allowedPairs
      .map((pair) => `(${pair.from} -> ${pair.to})`)
      .join(", ");
    super(
      `Invalid endpoint pair for edge "${fullDetails.edgeKind}": cannot connect source "${fullDetails.fromKind}" to target "${fullDetails.toKind}". Allowed pairs: [${allowed}]`,
      "ENDPOINT_PAIR_ERROR",
      {
        details: fullDetails,
        category: "constraint",
        suggestion: `Connect endpoints matching one of the allowed pairs: [${allowed}].`,
        cause: options?.cause,
      },
    );
    this.name = "EndpointPairError";
  }
}

/**
 * Details for UniquenessError.
 */
export type UniquenessErrorDetails = Readonly<{
  constraintName: string;
  kind: string;
  existingId: string;
  newId: string;
  fields: readonly string[];
  /**
   * The claim row's `node_kind` — the axis this violation was found at.
   * Optional so a third-party backend implementing the documented "throws
   * `UniquenessError`" contract keeps working unchanged; when a throw site
   * omits it, a caller loses only the disambiguation this field exists for,
   * never correctness of the refusal itself.
   *
   * `constraintName` alone cannot tell two disjoint pairs apart — every
   * `disjointWith` pair shares the single reserved `DISJOINT_CONSTRAINT_NAME`
   * — so `mapClaimRefusal` (`store/claims/node-claims.ts`) matches on this
   * field together with `constraintName` and the key, which is exactly the
   * claim row's primary key and therefore unambiguous.
   */
  axis?: string;
}>;

/**
 * Thrown when uniqueness constraint is violated.
 */
export class UniquenessError extends TypeGraphError {
  declare readonly details: UniquenessErrorDetails;

  constructor(details: UniquenessErrorDetails, options?: { cause?: unknown }) {
    const fieldList = details.fields.join(", ");
    super(
      `Uniqueness violation on "${details.kind}": constraint "${details.constraintName}" (fields: ${fieldList}) conflicts with existing node ${details.existingId}`,
      "UNIQUENESS_VIOLATION",
      {
        details,
        category: "constraint",
        suggestion: `Change the values for fields [${fieldList}] to be unique, or update the existing node ${details.existingId} instead.`,
        cause: options?.cause,
      },
    );
    this.name = "UniquenessError";
  }
}

/** A direct edge write collided with its schema-declared match identity. */
export class EdgeMatchIdentityConflictError extends TypeGraphError {
  constructor(
    details: Readonly<{
      attempted: readonly Readonly<{
        id: string;
        identityName: string;
        kind: string;
      }>[];
    }>,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    super(
      "Edge write conflicts with an existing schema-declared match identity",
      "EDGE_MATCH_IDENTITY_CONFLICT",
      {
        category: "constraint",
        details,
        suggestion:
          "Use getOrCreateByEndpoints() to return the identity owner, or change the declared identity values.",
        cause: options?.cause,
      },
    );
    this.name = "EdgeMatchIdentityConflictError";
  }
}

/**
 * Details for CardinalityError.
 */
export type CardinalityErrorDetails = Readonly<{
  edgeKind: string;
  /** Which endpoint's population the write overran. */
  direction: EdgeCardinalityDirection;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
  cardinality: string;
  existingCount: number;
  /**
   * The id of a stored edge that occupies the slot the write overran, so a
   * caller can act on it without a second query: the claim holder, the edge
   * a stored-edge read named, or the earlier edge of the same batch. Absent
   * when the refusing check counted the population but no stored edge could
   * be named (a pending row a backend overlay holds).
   */
  incumbentEdgeId?: string;
}>;

/**
 * The remediation suggestion for a {@link CardinalityError}, naming the
 * option the caller actually set rather than the source-side one by default:
 * a `direction: "target"` violation is never fixed by setting `cardinality`,
 * so the suggestion must name `targetCardinality` for it.
 */
function cardinalityErrorSuggestion(details: CardinalityErrorDetails): string {
  const option =
    details.direction === "target" ? "targetCardinality" : "cardinality";
  return details.cardinality === "one" || details.cardinality === "unique" ?
      `Delete the existing edge before creating a new one, or use ${option} "many".`
    : `Check if the ${option} constraint "${details.cardinality}" is correct for your use case.`;
}

/**
 * Thrown when cardinality constraint is violated.
 */
export class CardinalityError extends TypeGraphError {
  declare readonly details: CardinalityErrorDetails;

  constructor(details: CardinalityErrorDetails, options?: { cause?: unknown }) {
    super(
      details.direction === "target" ?
        `Cardinality violation: "${details.edgeKind}" targeting ${details.toKind}/${details.toId} allows "${details.cardinality}" but ${details.existingCount} edge(s) already exist`
      : `Cardinality violation: "${details.edgeKind}" from ${details.fromKind}/${details.fromId} allows "${details.cardinality}" but ${details.existingCount} edge(s) already exist`,
      "CARDINALITY_ERROR",
      {
        details,
        category: "constraint",
        suggestion: cardinalityErrorSuggestion(details),
        cause: options?.cause,
      },
    );
    this.name = "CardinalityError";
  }
}

/** One return path in an acyclic relation, oriented in that relation's direction. */
export type EdgeCycleWitness = Readonly<{
  /** The refused/proposed edge closed by this path (not included in `edges`). */
  edgeId: string;
  /** Ordered node references, from the proposed edge's relation-oriented `to`. */
  nodes: readonly Readonly<{ kind: string; id: string }>[];
  /** `edges[i]` connects `nodes[i]` to `nodes[i + 1]` in relation orientation. */
  edges: readonly Readonly<{
    edgeKind: string;
    edgeId: string;
    /** Proposed rows need not have been stored yet. */
    source: "stored" | "proposed";
  }>[];
  /** Only the first 64 edges are reported when the return path is longer. */
  truncated: boolean;
}>;

/**
 * Details for EdgeAcyclicityError.
 */
export type EdgeAcyclicityErrorDetails = Readonly<{
  relation: string;
  edgeKind: string;
  edgeId: string;
  fromKind: string;
  fromId: string;
  toKind: string;
  toId: string;
  /** True when `from` and `to` are the same node: a cycle of length one. */
  selfLoop: boolean;
  /** Return path when diagnostic limits permit collection; also optional on caller-created errors. */
  witness?: EdgeCycleWitness;
}>;

/**
 * Thrown when a write would give a declared `acyclic: true` edge relation a
 * cycle. Store refusals carry one capped return path in `details.witness`,
 * collected only after the exhaustive probe proves a cycle.
 */
export class EdgeAcyclicityError extends TypeGraphError {
  declare readonly details: EdgeAcyclicityErrorDetails;

  constructor(
    details: EdgeAcyclicityErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      details.selfLoop ?
        `Acyclicity violation: "${details.edgeKind}" edge ${details.edgeId} is a self-loop (${details.fromKind}/${details.fromId} -> ${details.toKind}/${details.toId}), a cycle of length one.`
      : `Acyclicity violation: "${details.edgeKind}" edge ${details.edgeId} would close a cycle in the "${details.relation}" relation (${details.toKind}/${details.toId} already reaches ${details.fromKind}/${details.fromId}).`,
      "EDGE_ACYCLICITY_ERROR",
      {
        details,
        category: "constraint",
        suggestion:
          "Inspect details.witness for a path that closes the cycle; a truncated witness reports only its first 64 edges. store.verifyConstraintFences() lists every offending edge in the relation.",
        cause: options?.cause,
      },
    );
    this.name = "EdgeAcyclicityError";
  }
}

/**
 * Details for EdgeAcyclicityIndeterminateError.
 */
export type EdgeAcyclicityIndeterminateErrorDetails = Readonly<{
  relation: string;
  operation: string;
  graphId: string;
}>;

/**
 * Thrown when the engine cut an acyclicity reachability search short
 * (statement timeout, resource exhaustion) before it could prove or refute a
 * cycle. An incomplete search is never reported as "no cycle" — see
 * `isStatementCutShortError` in `src/utils/sql-errors.ts`.
 */
export class EdgeAcyclicityIndeterminateError extends TypeGraphError {
  declare readonly details: EdgeAcyclicityIndeterminateErrorDetails;

  constructor(
    details: EdgeAcyclicityIndeterminateErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Acyclicity check for "${details.relation}" could not complete: the engine cut the reachability search short during "${details.operation}".`,
      "EDGE_ACYCLICITY_INDETERMINATE",
      {
        details,
        category: "system",
        suggestion:
          "Raise the statement budget for this operation, or drop `acyclic: true` from the edge and enforce acyclicity in application code.",
        cause: options?.cause,
      },
    );
    this.name = "EdgeAcyclicityIndeterminateError";
  }
}

/**
 * Details for DisjointError.
 */
export type DisjointErrorDetails = Readonly<{
  nodeId: string;
  attemptedKind: string;
  conflictingKind: string;
}>;

/**
 * Thrown when disjointness constraint is violated.
 *
 * Disjoint types cannot share the same ID - a node cannot be both
 * a Person and an Organization if they are declared disjoint.
 */
export class DisjointError extends TypeGraphError {
  declare readonly details: DisjointErrorDetails;

  constructor(details: DisjointErrorDetails, options?: { cause?: unknown }) {
    super(
      `Disjoint constraint violation: cannot create ${details.attemptedKind} with ID "${details.nodeId}" - conflicts with existing ${details.conflictingKind}`,
      "DISJOINT_ERROR",
      {
        details,
        category: "constraint",
        suggestion: `Use a different ID for the new ${details.attemptedKind} node, or delete the existing ${details.conflictingKind}/${details.nodeId} first.`,
        cause: options?.cause,
      },
    );
    this.name = "DisjointError";
  }
}

export type IdentityContradictionErrorDetails = Readonly<{
  /**
   * The identity write that could not stand. `merge` is the post-write
   * affected-class assertion a graph merge runs inside its commit
   * transaction, which names the whole merge rather than a single assertion
   * because the contradiction is a property of the state the merge would
   * leave behind.
   */
  operation: "assertSame" | "assertDifferent" | "fold" | "import" | "merge";
  a: Readonly<{ kind: string; id: string }>;
  b: Readonly<{ kind: string; id: string }>;
  reason: "different-assertion" | "same-class" | "disjoint-kinds";
  conflictingAssertionId?: string;
  conflictingKinds?: readonly [string, string];
}>;

/** Thrown when an identity mutation would make the ledger contradictory. */
export class IdentityContradictionError extends TypeGraphError {
  declare readonly details: IdentityContradictionErrorDetails;

  constructor(
    details: IdentityContradictionErrorDetails,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    super(
      `Identity contradiction: ${details.a.kind}/${details.a.id} and ${details.b.kind}/${details.b.id} cannot satisfy ${details.operation}.`,
      "IDENTITY_CONTRADICTION",
      {
        details,
        category: "constraint",
        suggestion:
          "Retract the conflicting identity assertion or correct the graph ontology before retrying.",
        cause: options?.cause,
      },
    );
    this.name = "IdentityContradictionError";
  }
}

export type IdentityValidityWindowErrorDetails = Readonly<{
  reason:
    | "future-valid-from"
    | "future-valid-to"
    | "inverted"
    | "overlapping-open-window";
  validFrom: string;
  validTo?: string;
  operationInstant: string;
}>;

/** Thrown when an identity assertion validity window cannot be applied. */
export class IdentityValidityWindowError extends TypeGraphError {
  declare readonly details: IdentityValidityWindowErrorDetails;

  constructor(details: IdentityValidityWindowErrorDetails) {
    const code =
      details.reason === "future-valid-from" ? "IDENTITY_VALIDITY_FUTURE_START"
      : details.reason === "future-valid-to" ? "IDENTITY_VALIDITY_FUTURE_END"
      : details.reason === "inverted" ? "IDENTITY_VALIDITY_INVERTED"
      : "IDENTITY_VALIDITY_OPEN_WINDOW_CONFLICT";
    super(
      `Identity assertion validity window cannot be applied: ${details.reason}.`,
      code,
      {
        details,
        category:
          details.reason === "overlapping-open-window" ? "constraint" : "user",
        suggestion:
          details.reason === "inverted" ? "Pass validFrom at or before validTo."
          : details.reason === "overlapping-open-window" ?
            "Retract the existing open assertion before creating a different open validity window for the same relation and pair."
          : "Use a boundary at or before the current operation clock; future-scheduled identity transitions are not supported.",
      },
    );
    this.name = "IdentityValidityWindowError";
  }
}

export type IdentityEndpointValidityErrorDetails = Readonly<{
  endpoint: Readonly<{ kind: string; id: string }>;
  assertionWindow: Readonly<{ validFrom: string; validTo?: string }>;
  endpointWindow: Readonly<{
    validFrom?: string;
    validTo?: string;
    deletedAt?: string;
  }>;
}>;

/** Thrown when an identity endpoint does not exist throughout the assertion window. */
export class IdentityEndpointValidityError extends TypeGraphError {
  declare readonly details: IdentityEndpointValidityErrorDetails;

  constructor(details: IdentityEndpointValidityErrorDetails) {
    super(
      `Identity endpoint ${details.endpoint.kind}/${details.endpoint.id} does not exist throughout the requested assertion validity window.`,
      "IDENTITY_ENDPOINT_VALIDITY",
      {
        details,
        category: "constraint",
        suggestion:
          "Choose an assertion window contained by both endpoint validity windows.",
      },
    );
    this.name = "IdentityEndpointValidityError";
  }
}

export type IdentitySeparationViolationErrorDetails = Readonly<{
  graphId: string;
  /**
   * `"database"` when the CHECK constraint on the separation relation aborted
   * the write — the backstop firing as designed. `"writer"` when the write was
   * accepted, which means the relation was provisioned without its constraint
   * and only the writer's own re-check caught the contradiction.
   */
  enforcedBy: "database" | "writer";
  /** The single class key both endpoints collapsed onto. */
  classKey: string;
  /** The `different` assertion whose endpoints landed in one class. */
  assertionId: string;
  a: Readonly<{ kind: string; id: string }>;
  b: Readonly<{ kind: string; id: string }>;
}>;

/**
 * Thrown when the derived separation relation refuses a write that would place
 * both endpoints of a current `different` assertion in one identity class.
 *
 * This is the database-level backstop beneath the plan-time simulation and the
 * applier's validation. Reaching it means an earlier layer let a contradiction
 * through: the transaction is aborted rather than committed, but the layer that
 * should have refused it typed and early is worth investigating.
 */
export class IdentitySeparationViolationError extends TypeGraphError {
  declare readonly details: IdentitySeparationViolationErrorDetails;

  constructor(
    details: IdentitySeparationViolationErrorDetails,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    super(
      `Identity separation violated: ${details.a.kind}/${details.a.id} and ${details.b.kind}/${details.b.id} are held apart by assertion ${details.assertionId}, but this write would put both in identity class ${details.classKey}.`,
      "IDENTITY_SEPARATION_VIOLATION",
      {
        details,
        category: "constraint",
        suggestion:
          "Retract the conflicting different assertion before merging these identity classes. If no application call requested this merge, the write reached the ledger through a path that skipped identity validation.",
        cause: options?.cause,
      },
    );
    this.name = "IdentitySeparationViolationError";
  }
}

/** The transition-log operation a store without a TypeGraph transition log refused. */
export type IdentityTransitionLogOperation =
  | "transitionsOf"
  | "replay"
  | "pruneIdentityTransitions"
  | "archival transition restore";

export type IdentityReplayErrorDetails =
  | Readonly<{
      code: "IDENTITY_REPLAY_REQUIRES_HISTORY";
      graphId: string;
      operation: IdentityTransitionLogOperation;
    }>
  | Readonly<{
      code: "IDENTITY_REPLAY_ENGINE_NATIVE_UNSUPPORTED";
      graphId: string;
      operation: IdentityTransitionLogOperation;
    }>
  | Readonly<{
      code: "IDENTITY_REPLAY_HISTORY_TRUNCATED";
      /**
       * The caller's OWN `fromRecorded`, present only when the caller
       * actually supplied one. `requestedTo` is `toRecorded`, always present
       * (this refusal only fires when a bounded range — `toRecorded` given —
       * lies entirely below the watermark). Never fabricated from the other:
       * an open-ended request (no `fromRecorded`) must not read back a
       * `requestedFrom` it never named.
       */
      requestedFrom?: string;
      requestedTo: string;
      /** The instant the prune that set the watermark was made at, on this graph's axis: pass it as `fromRecorded` to read the retained range. */
      prunedBefore: string;
    }>
  | Readonly<{
      code: "IDENTITY_REPLAY_WALK_INCOMPLETE";
      ceiling: number;
    }>
  | Readonly<{
      code: "IDENTITY_PRUNE_BEYOND_RECORDED_CLOCK";
      /** The caller's own `beforeRecorded`. */
      requestedBefore: string;
      requestedRevision: number;
      /** The highest revision a prune can name: the next commit's revision, or one past the highest retained (possibly restored) transition. */
      highestPrunableRevision: number;
    }>;

/**
 * Thrown by `store.identity.replay` / `transitionsOf` (and
 * `pruneIdentityTransitions`'s own history precondition) when the transition
 * log cannot answer a request: history capture is off, the requested range
 * lies entirely below the retention watermark, or the lineage walk's own
 * internal read ceiling was reached before the seed set converged. A range
 * with more boundaries than the caller's `limit` is NOT a refusal — it pages,
 * through the `nextCursor` on the result. `pruneIdentityTransitions` also
 * raises it for a `beforeRecorded` beyond the graph's recorded clock.
 */
export class IdentityReplayError extends TypeGraphError {
  declare readonly details: IdentityReplayErrorDetails;

  constructor(
    message: string,
    details: IdentityReplayErrorDetails,
    options?: Readonly<{ suggestion?: string }>,
  ) {
    super(message, details.code, {
      details,
      category: "constraint",
      ...(options?.suggestion === undefined ?
        {}
      : { suggestion: options.suggestion }),
    });
    this.name = "IdentityReplayError";
  }
}

/**
 * Details for RestrictedDeleteError.
 */
export type RestrictedDeleteErrorDetails = Readonly<{
  nodeKind: string;
  nodeId: string;
  edgeCount: number;
  edgeKinds: readonly string[];
}>;

/**
 * Thrown when deletion is blocked due to existing edges (restrict behavior).
 */
export class RestrictedDeleteError extends TypeGraphError {
  declare readonly details: RestrictedDeleteErrorDetails;

  constructor(
    details: RestrictedDeleteErrorDetails,
    options?: { cause?: unknown },
  ) {
    const edgeList = details.edgeKinds.join(", ");
    super(
      `Cannot delete ${details.nodeKind}/${details.nodeId}: ${details.edgeCount} connected edge(s) exist (${edgeList})`,
      "RESTRICTED_DELETE",
      {
        details,
        category: "constraint",
        suggestion: `Delete the connected edges first, or change onDelete behavior to "cascade" (auto-delete edges) or "disconnect" (soft-delete edges).`,
        cause: options?.cause,
      },
    );
    this.name = "RestrictedDeleteError";
  }
}

/**
 * Details for CompositionCycleError.
 */
export type CompositionCycleErrorDetails = Readonly<{
  wholeKind: string;
  wholeId: string;
  revisitedKind: string;
  revisitedId: string;
}>;

/**
 * Thrown when a composition parts closure revisits a node already in the
 * walk — an INSTANCE-level cycle, not a library invariant violation.
 *
 * Reflexive composition (a kind declaring `partOf`/`hasPart` against itself)
 * is permitted at the kind level, and the store refuses the corresponding
 * INSTANCE cycle at write time: every realizing edge kind belongs to the
 * oriented composition union, which is probed for acyclicity on each
 * composition edge write. A ring therefore only reaches this walk through
 * rows that bypassed that fence — written before the `partOf`/`hasPart`
 * pair was declared, by trusted import, or by direct SQL. The cascade's
 * visited set catches it deterministically rather than looping or silently
 * truncating, but the affected nodes stay undeletable through the ordinary
 * delete path until the cycle is broken by hand.
 */
export class CompositionCycleError extends TypeGraphError {
  declare readonly details: CompositionCycleErrorDetails;

  constructor(
    details: CompositionCycleErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Composition parts closure of "${details.wholeKind}/${details.wholeId}" revisited "${details.revisitedKind}/${details.revisitedId}": an instance-level cycle exists among reflexive composition edges.`,
      "COMPOSITION_CYCLE_DETECTED",
      {
        details,
        category: "constraint",
        suggestion: `Delete or reassign one of the composition edges that closes this cycle (the "${details.revisitedKind}/${details.revisitedId}" ↔ ancestor link), then retry the delete.`,
        cause: options?.cause,
      },
    );
    this.name = "CompositionCycleError";
  }
}

/**
 * Details for NodeDeletePlanMismatchError, one shape per `situation`.
 *
 * - `"notLive"`: the node is absent or already deleted, so the delete has no
 *   plan to compare.
 * - `"changed"`: the delete's own plan differs from `expect`. `addedParts` and
 *   `addedEdgeIds` are in the delete's plan but not in `expect`;
 *   `droppedParts` and `droppedEdgeIds` are in `expect` but no longer in the
 *   delete's plan. A part is one entry per `(kind, id, whole, viaEdgeKind)`, so
 *   a part whose whole or edge kind changed appears in both lists.
 */
export type NodeDeletePlanMismatchErrorDetails = Readonly<{
  kind: string;
  id: string;
}> &
  (
    | Readonly<{ situation: "notLive" }>
    | Readonly<{
        situation: "changed";
        addedParts: readonly CompositionCascadedPart[];
        droppedParts: readonly CompositionCascadedPart[];
        addedEdgeIds: readonly string[];
        droppedEdgeIds: readonly string[];
      }>
  );

function describeNodeDeletePlanMismatch(
  details: NodeDeletePlanMismatchErrorDetails,
): string {
  const target = `${details.kind}/${details.id}`;
  if (details.situation === "notLive") {
    return `Delete of ${target} was given an expected plan, but the node is absent or already deleted.`;
  }
  return `Delete of ${target} no longer matches the expected plan: ${details.addedParts.length} part(s) added, ${details.droppedParts.length} dropped; ${details.addedEdgeIds.length} edge id(s) added, ${details.droppedEdgeIds.length} dropped.`;
}

/**
 * Thrown by `nodes.<Kind>.delete(id, { expect })` when the plan the delete
 * computes for itself is not the `expect` plan a caller took from
 * `planDelete(id)` — parts or edges changed since the preview, or the node is
 * no longer live. Reached before any write. Category `"constraint"`, like
 * {@link RestrictedDeleteError}: the graph's current state refuses the delete
 * the caller confirmed, and the remedy is a fresh preview the user confirms
 * again.
 */
export class NodeDeletePlanMismatchError extends TypeGraphError {
  declare readonly details: NodeDeletePlanMismatchErrorDetails;

  constructor(
    details: NodeDeletePlanMismatchErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      describeNodeDeletePlanMismatch(details),
      "NODE_DELETE_PLAN_MISMATCH",
      {
        details,
        category: "constraint",
        suggestion: `Preview again with planDelete(id), confirm the new plan, and retry delete(id, { expect: newPlan }).`,
        cause: options?.cause,
      },
    );
    this.name = "NodeDeletePlanMismatchError";
  }
}

/**
 * Details for CompositionError, one shape per `situation`.
 *
 * - `"occupied"` (`COMPOSITION_WHOLE_OCCUPIED`): the write would give the part
 *   a second whole. `incumbentEdgeId` is omitted only when a caller builds
 *   this error with no claim outcome in hand at all; every claim-issuing call
 *   site has one and supplies it. It names the EDGE that already holds the
 *   axis — the one fact the claim statement's `holder_edge_id` actually
 *   reports — never the incumbent whole's own kind/id, which would need a
 *   second read this refusal path does not make.
 * - `"futureStart"` (`COMPOSITION_VALIDITY_FUTURE_START`) and `"futureEnd"`
 *   (`COMPOSITION_VALIDITY_FUTURE_END`): a composition edge write states a
 *   `validFrom` or `validTo` later than the operation clock. `bound` is the
 *   stated value. `partId` is absent when the part is being created with a
 *   generated id (`partOf` on a create), `edgeId` when the edge does not
 *   exist yet.
 * - `"futureMove"` (`COMPOSITION_MOVE_FUTURE`): `reparent`/`bulkReparent`
 *   names an `at` later than the operation clock.
 * - `"moveBeforeIncumbent"` (`COMPOSITION_MOVE_BEFORE_INCUMBENT`):
 *   `reparent`/`bulkReparent` names an `at` earlier than the `validFrom` of
 *   the `population: "oneActive"` attachment the move would end, so the
 *   ended window would close before it opened. `incumbentEdgeKind` /
 *   `incumbentEdgeId` name that attachment's realizing edge.
 * - `"boundedAttachment"` (`COMPOSITION_ATTACHMENT_WINDOW_BOUNDED`): a stated
 *   attachment (`partOf.validTo`) on a `population: "oneActive"` pair, where
 *   only an open window is a membership, so the edge it would write would not
 *   attach the part. `partId` is absent while the part is being created with
 *   a generated id.
 * - `"windowOverlap"` (`COMPOSITION_WINDOW_OVERLAP`): on a
 *   `population: "oneActive"` pair, the write would leave two composition
 *   edges of one part whose valid-time windows share an instant, so
 *   `store.asOf(t)` would show the part with two wholes. `edgeKind` /
 *   `edgeId` / `validFrom` / `validTo` are the written edge's window as the
 *   write leaves it, and the `incumbent*` fields the other edge's — the one
 *   the write would overlap. An omitted bound is unbounded on that side.
 * - `"moveGap"` (`COMPOSITION_MOVE_GAP`): a move of an
 *   `existence: "required"` part ends its attachment (edge `endedEdgeKind` /
 *   `endedEdgeId`, to the whole `endedWholeKind` / `endedWholeId`, window
 *   `endedValidFrom`–`endedValidTo`) at an instant before the attachment that
 *   replaces it (`edgeKind` / `edgeId`, to `wholeKind` / `wholeId`, window
 *   from `validFrom`) opens, so the part would hold no whole on valid-time
 *   reads during `gapFrom`–`gapTo`. `validFromStated` is `false` when the new
 *   attachment states no `validFrom`: `validFrom` is then the instant the
 *   import judged the move at, the bound such an attachment is written with
 *   when its move is accepted. A required part's move must abut, as
 *   `reparent`'s one instant makes it. Raised by `importGraph`, which reports
 *   it per row.
 * - `"existing"` (`COMPOSITION_WHOLE_CONFLICT`): a `getOrCreateByConstraint`
 *   call whose `partOf` postcondition the already-existing node CONTRADICTS.
 *   `currentWhole`/`currentVia` and `requestedWhole`/`requestedVia` name both
 *   sides so a caller can see the move it would have to make: the whole (and
 *   realizing edge) the node holds now, and the one the call asked for.
 *   `requestedVia` is the RESOLVED realizing edge of the pair the stated
 *   `partOf` names (`resolveCompositionAttachment`), not an echo of a stated
 *   `via`. `currentVia` is absent when the contradiction is a differing whole
 *   rather than a differing realizing edge only.
 * - `"props"` (`COMPOSITION_PROPS_CONFLICT`): a `getOrCreateByConstraint` or
 *   `reparent` call whose attachment is already satisfied (same whole, same
 *   realizing edge — named by `edgeKind`/`edgeId`) but whose stated
 *   `partOf.props` are schema-valid and canonically DIFFERENT from the edge's
 *   live stored props. Neither call writes on an already-satisfied
 *   attachment, so a valid-but-different `props` is an accepted option this
 *   API cannot honor — it is refused rather than silently dropped, exactly
 *   like a differing whole or realizing edge.
 * - `"window"` (`COMPOSITION_ATTACHMENT_WINDOW_CONFLICT`): the same refusal
 *   for a stated window bound — a `getOrCreateByConstraint` whose
 *   already-satisfied attachment stores a different `partOf.validFrom` /
 *   `partOf.validTo`, or a `reparent` to the whole the part already holds
 *   whose `at` is not the edge's stored `validFrom`. `option` names the stated
 *   option, `stated` and `stored` both instants.
 *
 * Composition membership is a fact of a row, not of an instant: a row with
 * no `validTo` is the part's current attachment and an ended row is history,
 * which is what lets one claim row, the cascade and the acyclicity relation
 * agree on it. A window scheduled to start or end later would make a row
 * current at one read instant and history at another, so it is refused on
 * every write path rather than half-honored.
 */
export type CompositionErrorDetails =
  | Readonly<{
      situation: "occupied";
      partKind: string;
      partId: string;
      wholeKind: string;
      wholeId: string;
      edgeKind: string;
      incumbentEdgeId?: string;
    }>
  | Readonly<{
      situation: "futureStart" | "futureEnd";
      partKind: string;
      partId?: string;
      wholeKind: string;
      wholeId: string;
      edgeKind: string;
      edgeId?: string;
      bound: string;
      operationInstant: string;
    }>
  | Readonly<{
      situation: "futureMove";
      partKind: string;
      partId: string;
      wholeKind: string;
      wholeId: string;
      at: string;
      operationInstant: string;
    }>
  | Readonly<{
      situation: "moveBeforeIncumbent";
      partKind: string;
      partId: string;
      wholeKind: string;
      wholeId: string;
      incumbentEdgeKind: string;
      incumbentEdgeId: string;
      incumbentValidFrom: string;
      at: string;
    }>
  | Readonly<{
      situation: "boundedAttachment";
      partKind: string;
      partId?: string;
      wholeKind: string;
      wholeId: string;
      edgeKind: string;
      validTo: string;
    }>
  | Readonly<{
      situation: "windowOverlap";
      partKind: string;
      partId: string;
      wholeKind: string;
      wholeId: string;
      edgeKind: string;
      edgeId: string;
      validFrom?: string;
      validTo?: string;
      incumbentEdgeKind: string;
      incumbentEdgeId: string;
      incumbentWholeKind: string;
      incumbentWholeId: string;
      incumbentValidFrom?: string;
      incumbentValidTo?: string;
    }>
  | Readonly<{
      situation: "moveGap";
      partKind: string;
      partId: string;
      endedEdgeKind: string;
      endedEdgeId: string;
      endedWholeKind: string;
      endedWholeId: string;
      endedValidFrom?: string;
      endedValidTo: string;
      edgeKind: string;
      edgeId: string;
      wholeKind: string;
      wholeId: string;
      validFrom: string;
      validFromStated: boolean;
      gapFrom: string;
      gapTo: string;
    }>
  | Readonly<{
      situation: "existing";
      partKind: string;
      partId: string;
      currentWhole: Readonly<{ kind: string; id: string }>;
      currentVia?: string;
      requestedWhole: Readonly<{ kind: string; id: string }>;
      requestedVia: string;
    }>
  | Readonly<{
      situation: "props";
      partKind: string;
      partId: string;
      edgeKind: string;
      edgeId: string;
      currentProps: Record<string, unknown>;
      requestedProps: Record<string, unknown>;
    }>
  | Readonly<{
      situation: "window";
      partKind: string;
      partId: string;
      edgeKind: string;
      edgeId: string;
      /** The option that stated the bound: `partOf.validFrom`, `partOf.validTo` or `options.at`. */
      option: string;
      /** The stated bound; `null` states "no lower bound". */
      stated: string | null;
      /** The bound the realizing edge stores; absent when it stores none. */
      stored?: string;
    }>;

function compositionWindowLabel(
  validFrom: string | undefined,
  validTo: string | undefined,
): string {
  return `[${validFrom ?? "unbounded"}, ${validTo ?? "unbounded"})`;
}

function compositionPartLabel(
  details: Readonly<{ partKind: string; partId?: string | undefined }>,
): string {
  return `${details.partKind}${details.partId === undefined ? "" : `/${details.partId}`}`;
}

function compositionRequestedWholeLabel(
  details: Readonly<{ wholeKind: string; wholeId: string }>,
): string {
  return `${details.wholeKind}/${details.wholeId}`;
}

function compositionWholeLabel(
  whole: Readonly<{ kind: string; id: string }>,
  via: string | undefined,
): string {
  return `${whole.kind}/${whole.id}${via === undefined ? "" : ` (via "${via}")`}`;
}

/**
 * What one {@link CompositionErrorDetails} situation reads as: its code, its
 * message, and the way out — one switch, so a code never drifts from the
 * message it is raised with.
 */
function describeCompositionRefusal(
  details: CompositionErrorDetails,
): Readonly<{ code: string; message: string; suggestion: string }> {
  const partLabel = compositionPartLabel(details);
  switch (details.situation) {
    case "occupied": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      return {
        code: "COMPOSITION_WHOLE_OCCUPIED",
        message:
          `Cannot attach ${partLabel} to ${wholeLabel} via "${details.edgeKind}": ` +
          `it already has a whole${
            details.incumbentEdgeId === undefined ?
              ""
            : ` (held by edge ${details.incumbentEdgeId})`
          }, and composition allows exactly one.`,
        suggestion:
          "Call `store.nodes.<PartKind>.reparent(partId, { whole, via? })` to move the part — it retires the incumbent attachment and creates the new one in one transaction. A second composition edge create can never succeed while the first one holds the part.",
      };
    }
    case "futureStart":
    case "futureEnd": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      const field =
        details.situation === "futureStart" ? "validFrom" : "validTo";
      return {
        code:
          details.situation === "futureStart" ?
            "COMPOSITION_VALIDITY_FUTURE_START"
          : "COMPOSITION_VALIDITY_FUTURE_END",
        message: `Cannot write composition edge "${details.edgeKind}"${
          details.edgeId === undefined ? "" : ` ${details.edgeId}`
        } between ${partLabel} and ${wholeLabel}: ${field} "${details.bound}" is later than the operation clock "${details.operationInstant}".`,
        suggestion: `Use a ${field} at or before the current time. A composition attachment is current while its window is open and history once it ends; scheduling either transition for later is not supported — make the change when it happens, with \`reparent\` to move a part.`,
      };
    }
    case "futureMove": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      return {
        code: "COMPOSITION_MOVE_FUTURE",
        message: `Cannot move ${partLabel} to ${wholeLabel} at "${details.at}": the move instant is later than the operation clock "${details.operationInstant}".`,
        suggestion:
          "Omit `at` to move the part now, or pass an instant at or before the current time. A move cannot be scheduled for later.",
      };
    }
    case "moveBeforeIncumbent": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      return {
        code: "COMPOSITION_MOVE_BEFORE_INCUMBENT",
        message: `Cannot move ${partLabel} to ${wholeLabel} at "${details.at}": its current attachment (edge "${details.incumbentEdgeKind}" ${details.incumbentEdgeId}) starts at "${details.incumbentValidFrom}", so ending it at the move instant would close it before it opened.`,
        suggestion:
          "Pass an `at` at or after the current attachment's validFrom, or omit `at` to move the part at the later of the current time and that validFrom.",
      };
    }
    case "boundedAttachment": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      return {
        code: "COMPOSITION_ATTACHMENT_WINDOW_BOUNDED",
        message: `Cannot attach ${partLabel} to ${wholeLabel} via "${details.edgeKind}" with \`partOf.validTo\` "${details.validTo}": the pair's population is "oneActive", where only an open window is a membership, so the edge would not attach the part.`,
        suggestion: `Omit \`partOf.validTo\` to attach the part. To record a bounded membership as history, write the edge itself with \`store.edges.${details.edgeKind}.create(...)\`.`,
      };
    }
    case "windowOverlap": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      return {
        code: "COMPOSITION_WINDOW_OVERLAP",
        message: `Cannot write composition edge "${details.edgeKind}" ${details.edgeId} between ${partLabel} and ${wholeLabel} with window ${compositionWindowLabel(details.validFrom, details.validTo)}: it overlaps the window ${compositionWindowLabel(details.incumbentValidFrom, details.incumbentValidTo)} of edge "${details.incumbentEdgeKind}" ${details.incumbentEdgeId}, which attaches the part to ${details.incumbentWholeKind}/${details.incumbentWholeId}. A part holds one whole at every valid-time instant.`,
        suggestion:
          "Give the edge a window that ends at or before the other edge's validFrom, or starts at or after its validTo (windows are half-open, so touching windows do not overlap). To move the part, call `store.nodes.<PartKind>.reparent(partId, { whole, at? })`, which ends the current window at the instant the new one opens. To correct recorded history, end or delete the overlapping edge first.",
      };
    }
    case "moveGap": {
      const wholeLabel = compositionRequestedWholeLabel(details);
      const opens =
        details.validFromStated ?
          `opens at "${details.validFrom}"`
        : `states no validFrom, so it opens at the instant the import judged the move ("${details.validFrom}")`;
      return {
        code: "COMPOSITION_MOVE_GAP",
        message: `Cannot move ${partLabel} to ${wholeLabel}: edge "${details.endedEdgeKind}" ${details.endedEdgeId} ends its attachment to ${details.endedWholeKind}/${details.endedWholeId}, window ${compositionWindowLabel(details.endedValidFrom, details.endedValidTo)}, and edge "${details.edgeKind}" ${details.edgeId}, which attaches it again, ${opens}, so the part would hold no whole during ${compositionWindowLabel(details.gapFrom, details.gapTo)}. This kind requires a whole (\`existence: "required"\`), so a move must open the new attachment at the instant it ends the old one.`,
        suggestion: `Give the new attachment a validFrom equal to the ended attachment's validTo ("${details.endedValidTo}"), or move the part with \`store.nodes.${details.partKind}.reparent(partId, { whole, at? })\`, which ends the old attachment and opens the new one at one instant.`,
      };
    }
    case "existing": {
      const held = `whole ${compositionWholeLabel(details.currentWhole, details.currentVia)}`;
      const asked = compositionWholeLabel(
        details.requestedWhole,
        details.requestedVia,
      );
      return {
        code: "COMPOSITION_WHOLE_CONFLICT",
        message: `Cannot apply \`partOf\` to ${partLabel}: the node already exists with ${held}, not ${asked}.`,
        suggestion: `Call \`store.nodes.<Kind>.reparent(id, { whole, via? })\` to MOVE the part to the requested whole; getOrCreateByConstraint's \`partOf\` asserts an attachment, it never re-homes one.`,
      };
    }
    case "props": {
      return {
        code: "COMPOSITION_PROPS_CONFLICT",
        message: `Cannot apply \`partOf.props\` to ${partLabel}: it already holds this whole via "${details.edgeKind}" (edge ${details.edgeId}) with different properties.`,
        suggestion: `Call \`store.edges.${details.edgeKind}.update(${JSON.stringify(details.edgeId)}, props)\` to change the realizing edge's own properties directly — \`partOf\` on an already-satisfied attachment only asserts placement, it never rewrites the edge.`,
      };
    }
    case "window": {
      const stated =
        details.stated === null ? "no lower bound" : `"${details.stated}"`;
      const stored =
        details.stored === undefined ? "no such bound" : `"${details.stored}"`;
      return {
        code: "COMPOSITION_ATTACHMENT_WINDOW_CONFLICT",
        message: `Cannot apply \`${details.option}\` to ${partLabel}: it already holds this whole via "${details.edgeKind}" (edge ${details.edgeId}), which stores ${stored}, not the stated ${stated}.`,
        suggestion: `Omit \`${details.option}\` or restate the stored bound; an already-satisfied attachment only asserts placement. Change the window on the realizing edge with \`store.edges.${details.edgeKind}.update(${JSON.stringify(details.edgeId)}, ...)\`.`,
      };
    }
  }
}

/**
 * Thrown when a composition edge (`partOf`/`hasPart`) write breaks one of the
 * rules that keep a part's attachment a fact of the row: a part holds exactly
 * one whole across every declared composition relation (enforced by one
 * claim row per part — `typegraph_edge_claims`, the reserved composition
 * axis), at every valid-time instant on a `oneActive` pair (no two of a
 * part's composition windows overlap), and an attachment's window never
 * starts or ends later than the write that states it.
 *
 * Also thrown when a get-or-create or attach request disagrees with the
 * attachment the part already has — a different whole, different edge
 * `props`, or a different validity window (`"existing"`, `"props"`,
 * `"window"`) — an accepted option the call cannot honor without silently
 * dropping it.
 *
 * One class, one code per situation ({@link CompositionErrorDetails}), so a
 * caller that routes on `code` can tell a second whole from a scheduled
 * window.
 */
export class CompositionError extends TypeGraphError {
  declare readonly details: CompositionErrorDetails;

  constructor(details: CompositionErrorDetails, options?: { cause?: unknown }) {
    const refusal = describeCompositionRefusal(details);
    super(refusal.message, refusal.code, {
      details,
      category: "constraint",
      suggestion: refusal.suggestion,
      cause: options?.cause,
    });
    this.name = "CompositionError";
  }
}

/**
 * Details for CompositionExistenceError.
 *
 * `partId` is absent on a bare create refusal (`situation: "create"`): the
 * node has not been assigned an id yet at the point the refusal is decided,
 * since deciding it is what keeps the row from ever being written.
 * `edgeKind`/`edgeId` are present only on `situation: "detach"`, where an
 * existing composition edge row is what the caller is trying to end,
 * soft-delete, or hard-delete.
 *
 * `situation` and the error's `code` say the same thing in two vocabularies —
 * `"create"`/`COMPOSITION_WHOLE_REQUIRED`,
 * `"detach"`/`COMPOSITION_DETACH_REFUSED` — from one owner
 * ({@link describeCompositionExistenceRefusal}), so a caller may branch on
 * either. The details are a union discriminated by `situation`, so narrowing
 * on it types exactly the fields that situation carries.
 */
export type CompositionExistenceErrorDetails =
  | Readonly<{ situation: "create"; partKind: string; partId?: string }>
  | Readonly<{
      situation: "detach";
      partKind: string;
      partId: string;
      edgeKind: string;
      edgeId: string;
    }>;

/**
 * What one {@link CompositionExistenceErrorDetails} situation reads as: its
 * machine-readable code, its message, and the way out.
 *
 * One switch rather than three parallel ones (a code map, a message builder,
 * a suggestion ladder): a situation added to the union teaches exactly one
 * function, and a code can never drift from the message it is raised with.
 */
function describeCompositionExistenceRefusal(
  details: CompositionExistenceErrorDetails,
): Readonly<{ code: string; message: string; suggestion: string }> {
  const partLabel = compositionPartLabel(details);
  switch (details.situation) {
    case "create": {
      return {
        code: "COMPOSITION_WHOLE_REQUIRED",
        message: `Cannot create ${partLabel}: this kind requires a whole (\`existence: "required"\`), and no \`partOf\` was given.`,
        suggestion: `Pass \`partOf: { whole }\` naming a live, declared whole, or soft-delete/hard-delete the part instead of creating it bare.`,
      };
    }
    case "detach": {
      return {
        code: "COMPOSITION_DETACH_REFUSED",
        message: `Cannot detach ${partLabel} from its whole via "${details.edgeKind}" (edge ${details.edgeId}): this kind requires a whole (\`existence: "required"\`) and the part is still live.`,
        suggestion: `Soft-delete or hard-delete the part itself first (which frees its composition edge), or call \`store.nodes.${details.partKind}.reparent(partId, { whole, via? })\` — reparent retires the old attachment and creates the new one in one transaction, so the part is never left detached.`,
      };
    }
  }
}

/**
 * Thrown when a write would leave a required-existence composition part
 * (`existence: "required"`) with no live whole: a bare create with no
 * `partOf` (`situation: "create"`), or a detach that would orphan a
 * currently-live part (`situation: "detach"`).
 *
 * Its own class rather than a `CompositionError` code: `CompositionError` is
 * the "at most one whole" refusal and the attachment-request conflicts; this
 * is the "at least one whole while live" refusal — a different invariant with
 * a different shape (no incumbent edge to name on the create leg). Shares
 * `CompositionError`'s `"constraint"` category.
 *
 * One class, two codes — one per situation, since a bare create and a refused
 * detach are different things to handle and a caller that routes on `code`
 * alone must be able to tell them apart.
 */
export class CompositionExistenceError extends TypeGraphError {
  declare readonly details: CompositionExistenceErrorDetails;

  constructor(
    details: CompositionExistenceErrorDetails,
    options?: { cause?: unknown },
  ) {
    const refusal = describeCompositionExistenceRefusal(details);
    super(refusal.message, refusal.code, {
      details,
      category: "constraint",
      suggestion: refusal.suggestion,
      cause: options?.cause,
    });
    this.name = "CompositionExistenceError";
  }
}

/** Why a fact named to a provenance `assertHolds` call does not hold. */
export type FactNotHoldingReason =
  | "not-current"
  | "tombstoned"
  | "no-justification"
  | "no-firing-justification"
  | "composition-whole-unsupported";

/** Why one premise keeps its justification from firing. */
export type FactNotHoldingPremiseReason =
  "retracted" | "not-current" | "unsupported";

/** One premise that keeps a justification from firing. */
export type FactNotHoldingPremise = Readonly<{
  premise: Readonly<{ kind: string; id: string }>;
  reason: FactNotHoldingPremiseReason;
}>;

/** One justification that derives a failing fact and does not fire. */
export type FactNotHoldingJustification = Readonly<{
  justification: Readonly<{ kind: string; id: string }>;
  premises: readonly FactNotHoldingPremise[];
}>;

/**
 * One fact that does not hold, and why.
 *
 * Exactly one `reason` applies, chosen in this order:
 *
 * - `"not-current"`: the fact has no row at the read instant — never written,
 *   or outside its validity window.
 * - `"tombstoned"`: the fact is supported, but its row is soft-deleted.
 * - `"no-justification"`: no current justification derives the fact.
 * - `"no-firing-justification"`: justifications derive the fact and none
 *   fires. `justifications` lists each with the premises that stop it.
 * - `"composition-whole-unsupported"`: a justification fires, but the fact is
 *   a required composition part whose whole is missing or unsupported.
 *
 * `justifications` is empty for every reason but `"no-firing-justification"`.
 * A source premise is `"retracted"` when it is current with its retracted
 * flag set and `"not-current"` when it is missing, soft-deleted or outside its
 * validity window; a fact premise is `"unsupported"`, without saying why.
 */
export type FactNotHoldingFailure = Readonly<{
  fact: Readonly<{ kind: string; id: string }>;
  reason: FactNotHoldingReason;
  justifications: readonly FactNotHoldingJustification[];
}>;

/**
 * Details for FactNotHoldingError.
 */
export type FactNotHoldingErrorDetails = Readonly<{
  failures: readonly FactNotHoldingFailure[];
}>;

const FACT_NOT_HOLDING_MESSAGE_FACT_LIMIT = 5;

function describeFactNotHoldingFailures(
  failures: readonly FactNotHoldingFailure[],
): string {
  const named = failures
    .slice(0, FACT_NOT_HOLDING_MESSAGE_FACT_LIMIT)
    .map(
      (failure) =>
        `${failure.fact.kind}/${failure.fact.id} (${failure.reason})`,
    );
  const unnamed = failures.length - named.length;
  return unnamed === 0 ?
      named.join(", ")
    : `${named.join(", ")} and ${unnamed} more`;
}

/**
 * Thrown by a provenance capability's `assertHolds(tx, facts)` when a named
 * fact is not believed: one error naming EVERY failing fact, sorted by kind
 * and id, each with the reason it does not hold.
 *
 * Nothing is closed or reconciled on the caller's behalf. The throw rejects
 * the caller's transaction callback, so the writes that produced the
 * unsupported fact roll back with it.
 */
export class FactNotHoldingError extends TypeGraphError {
  declare readonly details: FactNotHoldingErrorDetails;

  /** Every fact that does not hold; the same list as `details.failures`. */
  readonly failures: readonly FactNotHoldingFailure[];

  constructor(
    details: FactNotHoldingErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `${details.failures.length} fact(s) do not hold: ${describeFactNotHoldingFailures(details.failures)}.`,
      "FACT_NOT_HOLDING",
      {
        details,
        category: "constraint",
        suggestion:
          "Derive the fact from premises that currently hold: un-retract or replace the premises named in `failures`, attach a required part to a supported whole, or do not write the fact.",
        cause: options?.cause,
      },
    );
    this.name = "FactNotHoldingError";
    this.failures = details.failures;
  }
}

// ============================================================
// Concurrency Errors (category: "system")
// ============================================================

/**
 * Details for TransactionConflictError.
 */
export type TransactionConflictErrorDetails = Readonly<{
  operation: string;
  attempts: number;
}>;

/**
 * Thrown when every available transaction attempt encountered a conflict.
 * A driver may report a serialization failure or deadlock. TypeGraph may
 * refuse to wait for a lock out of order and require a fresh transaction.
 *
 * The last attempt's failure is kept as `cause`. Retry the whole transaction
 * from the top.
 */
export class TransactionConflictError extends TypeGraphError {
  declare readonly details: TransactionConflictErrorDetails;

  constructor(
    details: TransactionConflictErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Transaction conflict on ${details.operation}: the transaction must restart after ${details.attempts} attempt(s)`,
      "TRANSACTION_CONFLICT",
      {
        details,
        category: "system",
        suggestion: "Re-run the whole transaction from the top.",
        cause: options?.cause,
      },
    );
    this.name = "TransactionConflictError";
  }
}

/**
 * Details for TransactionRolledBackError.
 */
export type TransactionRolledBackErrorDetails = Readonly<{
  /**
   * Whether the failure that ended the transaction was a serialization failure
   * or a deadlock. One it recovered from, by rolling back to a savepoint, does
   * not count, nor does one followed by a statement whose reply was lost (a
   * client-side timeout), which may have been that rollback. Such a transaction
   * is safe to re-run from the top, and `store.transaction(fn, { retry })` re-runs it. Always `false`
   * for a transaction whose native handle (`tx.sql`) or another raw-SQL port
   * was handed out: such an attempt is never retried automatically.
   */
  conflict: boolean;
  /**
   * How TypeGraph learned that the database rolled the transaction back:
   *
   * - `"commit-reply"`: the database answered the closing `COMMIT` with
   *   `ROLLBACK` (node-postgres, neon-serverless, PGlite, postgres-js 4);
   * - `"refused-statement"`: a statement sent before the `COMMIT` — work of
   *   TypeGraph's own after the callback returned, or the callback's — was
   *   refused because the transaction was already aborted (`25P02`);
   * - `"driver"`: the driver refused to commit because a statement of the
   *   transaction had failed, and rolled back instead (postgres-js).
   */
  detectedBy: "commit-reply" | "refused-statement" | "driver";
  /**
   * Whether TypeGraph observed an engine error in the transaction; when it
   * did, the first one is the `cause`. `false` when the failure that aborted
   * the transaction never reached the client — for example a statement a
   * node-postgres `query_timeout` abandoned on the client and that then
   * failed on the server — and the error has no `cause`.
   */
  causeObserved: boolean;
}>;

/**
 * Thrown when a transaction TypeGraph opened was rolled back by the database
 * although its callback returned normally.
 *
 * On PostgreSQL, a statement that fails inside a transaction aborts the whole
 * transaction, even when the callback catches the error or never sees it (a
 * client-side timeout that abandoned a statement which then failed on the
 * server): every later statement is refused, and the database answers the
 * closing `COMMIT` with `ROLLBACK`. TypeGraph reads that reply and rejects
 * with this error instead of reporting success. Nothing the transaction wrote
 * was saved. `cause` is the first engine error the transaction observed, if
 * any (`details.causeObserved`).
 */
export class TransactionRolledBackError extends TypeGraphError {
  declare readonly details: TransactionRolledBackErrorDetails;

  constructor(
    details: TransactionRolledBackErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      details.causeObserved ?
        "Transaction rolled back: a statement failed inside it and aborted the transaction, so nothing it wrote was saved"
      : "Transaction rolled back: the database aborted the transaction (no failure reached the client), so nothing it wrote was saved",
      "TRANSACTION_ROLLED_BACK",
      {
        details,
        category: "system",
        suggestion:
          "A database error inside a PostgreSQL transaction ends it, even when the callback catches the error or a client-side timeout abandoned the statement. Let the error propagate, or run the failing statement inside a savepoint and roll back to it before continuing; then re-run the transaction.",
        cause: options?.cause,
      },
    );
    this.name = "TransactionRolledBackError";
  }
}

/**
 * Details for TransactionOutcomeUnknownError.
 */
export type TransactionOutcomeUnknownErrorDetails = Readonly<{
  /**
   * Why TypeGraph cannot vouch for the outcome.
   *
   * - `"transaction-ended"`: the callback returned, but the marker TypeGraph
   *   set when the native handle was read was gone before its `COMMIT`, so
   *   the session was no longer inside the transaction TypeGraph opened.
   *   TypeGraph sent no `COMMIT`.
   * - `"native-handle-released"`: the attempt failed after the native handle
   *   (or another raw-SQL port) was handed out — the transaction was
   *   aborted, or a serialization failure or deadlock rejected the callback
   *   or the `COMMIT`. `cause` is that failure. Through the handle the
   *   callback could have committed TypeGraph's transaction and begun
   *   another, and an aborted transaction cannot be queried, so nothing
   *   proves that the transaction that failed is the one TypeGraph opened.
   *   (Any other error the callback throws is rejected with as it is: it is
   *   never retried.)
   * - `"commit-reply-unread"`: TypeGraph sent the `COMMIT` and has no reply
   *   to it, so it cannot tell whether the database committed or rolled back.
   *   Either the driver resolved without a reply that TypeGraph can read, or
   *   the reply was lost and the driver then rejected with another error, such
   *   as the failure of its own `ROLLBACK`. `cause` is the lost reply in the
   *   second case. A driver that rejects with the lost reply itself has that
   *   error passed on.
   */
  reason:
    "transaction-ended" | "native-handle-released" | "commit-reply-unread";
  /**
   * Whether a conflict ended the attempt: a serialization failure, a
   * deadlock, or a `TransactionConflictError` (which is then the `cause`, no
   * longer the error the transaction rejects with). One that the callback
   * recovered from, by rolling back to a savepoint, does not count, nor does
   * one followed by a statement whose reply was lost (a client-side timeout, a
   * closed connection): that statement may have been the rollback, or the
   * `COMMIT`. Of several failures the last one decides, as several statements
   * sent as one text get a single reply, which does not show that the first of
   * them recovered the transaction. `false` therefore does not say that there was no conflict. Re-run
   * the whole transaction when this is `true` and its callback sends no `COMMIT`,
   * `ROLLBACK` or `BEGIN` through the native handle: nothing was saved.
   * TypeGraph cannot check that second condition, so it never re-runs such a
   * transaction itself. TypeGraph always sets it, to `false` unless `reason`
   * is `"native-handle-released"`; it is optional so that code which builds
   * these details itself keeps compiling.
   */
  conflict?: boolean;
}>;

/** The message of each {@link TransactionOutcomeUnknownErrorDetails.reason}. */
const TRANSACTION_OUTCOME_UNKNOWN_MESSAGES: Readonly<
  Record<TransactionOutcomeUnknownErrorDetails["reason"], string>
> = {
  "transaction-ended":
    "Transaction outcome unknown: the transaction TypeGraph opened was ended by a statement TypeGraph did not issue, so TypeGraph did not commit it and cannot tell what was saved",
  "native-handle-released":
    "Transaction outcome unknown: the transaction failed after its native handle was read, so TypeGraph cannot tell whether the transaction that failed is the one it opened, and does not retry it",
  "commit-reply-unread":
    "Transaction outcome unknown: the database's reply to COMMIT could not be read, so TypeGraph cannot tell whether the transaction committed",
};

/**
 * Thrown when TypeGraph cannot tell whether a transaction it opened
 * committed.
 *
 * Mostly raised for a transaction whose native handle (`tx.sql`, or the
 * second argument of a `transactionWithNative` callback) or another raw-SQL
 * port was handed out. Sending transaction control (`COMMIT`, `ROLLBACK`,
 * `BEGIN`) through such a port inside a TypeGraph transaction is unsupported;
 * as a defence, once a port was handed out an attempt is reported as
 * committed only when TypeGraph found its marker in the transaction right
 * before its own `COMMIT` and that `COMMIT` committed. A missing marker, an
 * aborted transaction, or a serialization failure or deadlock is this error;
 * any other error the callback throws is rejected with unchanged. What the
 * callback wrote may or may not have been saved: a native `COMMIT` saved it,
 * a native `ROLLBACK` discarded it, and a statement sent after either ran
 * outside that transaction.
 *
 * This error is never retried automatically, `retry: { attempts }`
 * included, even when its `cause` is a serialization failure or a deadlock:
 * re-running the callback could repeat writes that were already committed.
 * A caller that knows its callback sends no transaction control re-runs it
 * itself when `details.conflict` is `true`.
 * `details.reason` says what TypeGraph found; `cause` is the failure when
 * the attempt failed, or the first engine error it observed.
 */
export class TransactionOutcomeUnknownError extends TypeGraphError {
  declare readonly details: TransactionOutcomeUnknownErrorDetails;

  constructor(
    details: TransactionOutcomeUnknownErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      TRANSACTION_OUTCOME_UNKNOWN_MESSAGES[details.reason],
      "TRANSACTION_OUTCOME_UNKNOWN",
      {
        details,
        category: "system",
        suggestion:
          "Do not send COMMIT, ROLLBACK or BEGIN through tx.sql or any other raw-SQL port inside a TypeGraph transaction: it is unsupported; use savepoints for a partial rollback. A transaction that read tx.sql is never retried automatically: check what it wrote, or, when details.conflict is true and the callback sends no transaction control, re-run the transaction yourself (the original failure is the cause).",
        cause: options?.cause,
      },
    );
    this.name = "TransactionOutcomeUnknownError";
  }
}

/** One node or edge row a read-set fence names, as `{ kind, id }`. */
export type ReadSetChangedKey = Readonly<{ kind: string; id: string }>;

/** Which edges at a node a read-set neighbourhood covers, relative to that node. */
export type ReadSetEdgeDirection = "out" | "in" | "both";

/**
 * A read-set scope as the fence resolved it: the kinds and ids it covers,
 * never the objects the caller passed in, so a refusal carries no row
 * properties.
 */
export type ReadSetScopeDescriptor =
  | Readonly<{ target: "node"; kind: string; id: string }>
  | Readonly<{ target: "edge"; kind: string; id: string }>
  | Readonly<{
      target: "edgesAt";
      nodeKind: string;
      nodeId: string;
      direction: ReadSetEdgeDirection;
      edgeKind: string | undefined;
    }>
  | Readonly<{ target: "nodeKind"; kind: string }>
  | Readonly<{ target: "edgeKind"; kind: string }>
  | Readonly<{ target: "graph" }>;

/**
 * One declared read-set scope that changed after the anchor, with the node
 * and edge keys that changed inside it. `index` is the scope's position in
 * the list passed to `tx.assertUnchangedSince()`.
 *
 * Each key list is bounded: it holds at most the first 100 changed keys in
 * `(kind, id)` code-point order, and its `*Truncated` flag is `true` exactly
 * when more keys changed than it lists. Treat a truncated scope as "re-read
 * everything in it".
 */
export type ReadSetScopeChange = Readonly<{
  index: number;
  scope: ReadSetScopeDescriptor;
  nodes: readonly ReadSetChangedKey[];
  edges: readonly ReadSetChangedKey[];
  nodesTruncated: boolean;
  edgesTruncated: boolean;
}>;

/** Details for {@link ReadSetChangedError}. */
export type ReadSetChangedErrorDetails = Readonly<{
  graphId: string;
  anchor: string;
  changes: readonly ReadSetScopeChange[];
}>;

/**
 * Thrown by `tx.assertUnchangedSince()` when a row inside a declared read-set
 * scope changed after the anchor revision. Every changed scope is listed with
 * the keys that changed in it, up to a bounded number per scope (see
 * {@link ReadSetScopeChange}). The caller re-reads its inputs under a fresh
 * anchor and retries.
 */
export class ReadSetChangedError extends TypeGraphError {
  declare readonly details: ReadSetChangedErrorDetails;

  constructor(details: ReadSetChangedErrorDetails) {
    super(
      `${details.changes.length} declared read-set scope(s) changed after the anchor revision; the write was refused.`,
      "READ_SET_CHANGED",
      {
        details,
        category: "system",
        suggestion:
          "Capture a new anchor with store.lineageRevisionNow(), re-read the inputs, recompute, and retry the transaction.",
      },
    );
    this.name = "ReadSetChangedError";
  }
}

/** Details for {@link ReadSetUnverifiableError}. */
export type ReadSetUnverifiableErrorDetails = Readonly<{
  graphId: string;
  anchor: string;
}>;

/**
 * Thrown by `tx.assertUnchangedSince()` when the store's lineage source cannot
 * bound the changes since the anchor: the anchor is unknown or was minted
 * before `store.clear()`, or a revision in the span left no evidence. Retrying
 * with the same anchor cannot succeed.
 */
export class ReadSetUnverifiableError extends TypeGraphError {
  declare readonly details: ReadSetUnverifiableErrorDetails;

  constructor(details: ReadSetUnverifiableErrorDetails) {
    super(
      "The store cannot prove which rows changed since the anchor revision, so it cannot prove the read set is unchanged; the write was refused.",
      "READ_SET_UNVERIFIABLE",
      {
        details,
        category: "system",
        suggestion:
          "Capture a new anchor with store.lineageRevisionNow() from this store, re-read the inputs, and retry. Route every write to the graph through a revision-tracked or history Store.",
      },
    );
    this.name = "ReadSetUnverifiableError";
  }
}

// ============================================================
// Schema Errors (category: "system")
// ============================================================

/**
 * Details for SchemaMismatchError.
 */
export type SchemaMismatchErrorDetails = Readonly<{
  graphId: string;
  expectedHash: string;
  actualHash: string;
}>;

/**
 * Thrown when the schema in code doesn't match the schema in the database.
 */
export class SchemaMismatchError extends TypeGraphError {
  declare readonly details: SchemaMismatchErrorDetails;

  constructor(
    details: SchemaMismatchErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Schema mismatch for graph "${details.graphId}": code schema differs from database schema`,
      "SCHEMA_MISMATCH",
      {
        details,
        category: "system",
        suggestion: `Run schema migration to update the database, or use createStoreWithSchema() for automatic migration.`,
        cause: options?.cause,
      },
    );
    this.name = "SchemaMismatchError";
  }
}

/**
 * Details for MigrationError.
 */
/**
 * Why a migration operation failed. A stable discriminant so callers can
 * branch on the outcome instead of matching the message text, which is free
 * to be reworded in any release.
 */
export const MIGRATION_FAILURE_REASONS = [
  /**
   * The persisted schema is behind the code graph. Raised on the
   * least-privilege runtime path, which cannot run DDL — a privileged
   * migrator must advance the schema first. Inspect `details.diff`
   * (`hasBreakingChanges`) to tell an additive change from an incompatible
   * one.
   */
  "schema-behind",
  /** Breaking changes were detected while `throwOnBreaking` was set. */
  "breaking-change",
  /** No active schema version exists for the graph. */
  "no-active-version",
  /** The requested schema version does not exist for the graph. */
  "version-not-found",
  /**
   * The schema about to be committed drops node or edge kinds that still
   * hold rows. Committing would make those rows unreachable, and the next
   * `materializeRemovals()` — which re-derives removals from schema history —
   * would delete them. Inspect `details.droppedKinds` for the names. Use
   * `Store.removeKinds()`, the removal path that queues cleanup explicitly,
   * or pass `discardDroppedKindRows` to `migrateSchema` if losing the rows is
   * the intent.
   */
  "kind-removal",
  /** A declared edge match identity changed while its edge kind held rows. */
  "edge-match-identity-rekey",
  /**
   * A schema tightening other than an edge cardinality is false against
   * existing rows: an ontology axiom (`disjointWith` / `subClassOf` /
   * `equivalentTo` / `sameAs` / `partOf` / `hasPart` added, or a
   * `subClassOf` / `equivalentTo` / `sameAs` removed), `acyclic: true`, a
   * narrowed edge endpoint declaration, a mid-chain kind removal, or an edge
   * kind re-added over leftover rows. Inspect `details.violations` — in
   * exactly the shape `store.verifyConstraintFences()` returns, every
   * violated family included — for the rows that must be resolved before
   * retrying.
   */
  "ontology-tightening-violated",
  /**
   * An edge cardinality tightening (`cardinality` or `targetCardinality`
   * newly constrained, or moved to a stricter constrained value) is false
   * against existing rows. Inspect `details.violations` — in exactly the
   * shape `store.verifyConstraintFences()` returns, every violated family
   * included, not only the cardinality rows — for the rows that must be
   * resolved before retrying.
   */
  "edge-cardinality-tightening-violated",
  /**
   * The commit would leave a uniqueness constraint unenforced over existing
   * rows: it adds or reshapes a unique constraint on a kind that holds rows,
   * or moves a `kindWithSubClasses` claim axis away from where that kind's
   * existing claims sit. A schema commit neither validates existing rows
   * against a unique constraint nor rebuilds its claims, so the kind must be
   * empty. Inspect `details.constraints`.
   */
  "unique-constraint-requires-empty-kind",
  /**
   * `store.evolve()`, `store.planEvolution()` or `store.removeKinds()` would
   * drop a stored relation whose meta-edge is not built in, the last copy of
   * a relation the graph can no longer declare. Inspect `details.relations`,
   * move them into `defineGraph({ annotations })`, then commit with
   * `migrateSchema()`.
   */
  "custom-relation-removal",
] as const;

export type MigrationFailureReason = (typeof MIGRATION_FAILURE_REASONS)[number];

/**
 * The facts every schema-tightening refusal reports, whichever family
 * refused first, so a caller repairs the rows once.
 */
export type SchemaTighteningRefusalDetails = Readonly<{
  /**
   * The ontology changes that required a data check — every classified
   * relation change in the diff that owes one. A change that owes none (a
   * `safe` or `breaking` one) never appears here. Empty when only an edge
   * kind's own registration tightened.
   */
  changes: readonly OntologyChange[];
  /**
   * The edge kinds whose own registration this commit tightens: a newly
   * constrained `cardinality` / `targetCardinality`, `acyclic: true`, or an
   * endpoint pair no longer admitted. Sorted. Empty when only ontology
   * relations tightened.
   */
  edgeKinds: readonly string[];
  /** The edge-cardinality axes this commit newly constrains. */
  axes: readonly EdgeCardinalityDeclaration[];
  /**
   * The rows that make the proposed schema false, in exactly the shape
   * `store.verifyConstraintFences()` returns for it, EVERY violated family
   * included — so the same rows that block the migration can be listed,
   * resolved, and the migration retried once.
   */
  violations: readonly ConstraintFenceViolation[];
}>;

/**
 * Structured context for a {@link MigrationError}, discriminated on `reason`.
 *
 * Modelled as a union rather than one shape with optional fields so the
 * payload a reason promises is the payload it must carry: narrowing on
 * `reason === "kind-removal"` gives you a non-optional `droppedKinds`, and the
 * constructor cannot be handed a `kind-removal` without one.
 *
 * The common fields are repeated per member rather than factored into a shared
 * base alias, which would be a hoisted-unexported symbol on the public
 * entrypoint.
 */
export type MigrationErrorDetails =
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      /** Stable discriminant — branch on this, not the message. */
      reason: "schema-behind" | "breaking-change";
      /**
       * The structured diff behind the failure. Carries per-change `severity`
       * alongside `hasChanges` / `hasBreakingChanges`, so a caller can decide
       * "additive → proceed, incompatible → ask the user" without re-querying.
       */
      diff?: SchemaDiff;
    }>
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      reason: "no-active-version" | "version-not-found";
    }>
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      reason: "kind-removal";
      /**
       * The dropped kinds that still held rows, and so caused the refusal. A
       * kind the commit drops but that is already empty is permitted and does
       * NOT appear here. Both lists are sorted; at least one is non-empty.
       */
      droppedKinds: Readonly<{
        nodes: readonly string[];
        edges: readonly string[];
      }>;
    }>
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      reason: "edge-match-identity-rekey";
      edgeKinds: readonly string[];
    }>
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      reason: "unique-constraint-requires-empty-kind";
      /**
       * The uniqueness constraints the commit would leave unenforced over
       * existing rows — added, reshaped, or left reading a subclass component
       * that lost a member their claims may sit at — on a kind that still
       * holds rows. A
       * gated constraint whose kind is empty is permitted and does NOT appear
       * here. Never empty.
       */
      constraints: readonly UniquenessClaimGate[];
    }>
  | (SchemaTighteningRefusalDetails &
      Readonly<{
        graphId: string;
        fromVersion: number;
        toVersion: number;
        /**
         * Existing rows violate the proposed schema and NO edge-cardinality
         * row does: an ontology axiom, an `acyclic: true`, an endpoint
         * narrowing, a composition declaration, or an edge kind re-added over
         * leftover rows.
         */
        reason: "ontology-tightening-violated";
      }>)
  | (SchemaTighteningRefusalDetails &
      Readonly<{
        graphId: string;
        fromVersion: number;
        toVersion: number;
        /**
         * At least one existing row violates a cardinality this commit newly
         * constrains. `violations` still lists EVERY family the commit
         * violates, so one repair covers the whole refusal.
         */
        reason: "edge-cardinality-tightening-violated";
      }>)
  | Readonly<{
      graphId: string;
      fromVersion: number;
      toVersion: number;
      /**
       * `store.evolve()`, `store.planEvolution()` or `store.removeKinds()`
       * would drop a stored relation whose meta-edge is not built in. The
       * stored schema holds its last copy, so only an explicit
       * `migrateSchema()` may drop it.
       */
      reason: "custom-relation-removal";
      /**
       * Each such relation as `{ metaEdge, from, to }`, such as
       * `governs(Team, Project)` as `{ metaEdge: "governs", from: "Team",
       * to: "Project" }`: the `removedCustomRelation` of every change that
       * drops one, ready to move into `defineGraph({ annotations })`
       * without parsing text.
       */
      relations: readonly Readonly<{
        metaEdge: string;
        from: string;
        to: string;
      }>[];
    }>;

/**
 * Thrown when schema migration fails.
 */
export class MigrationError extends TypeGraphError {
  declare readonly details: MigrationErrorDetails;

  constructor(
    message: string,
    details: MigrationErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, "MIGRATION_ERROR", {
      details,
      category: "system",
      suggestion: `Review the schema changes and ensure they are backwards compatible, or implement a data migration.`,
      cause: options?.cause,
    });
    this.name = "MigrationError";
  }
}

export type BaseSchemaMigrationErrorDetails = Readonly<{
  /**
   * The version the database holds. Versions after 10 are stored as
   * `major * 1000 + minor`: 10001 is 10.1.
   */
  installedVersion: number | undefined;
  /** The version this release was built for, stored the same way. */
  requiredVersion: number;
  /**
   * `"newer"` only for a later major version. A release opens a database whose
   * minor version is later than its own.
   */
  reason: "missing" | "stale" | "newer";
}>;

/**
 * Thrown when the deployment-wide TypeGraph base relations have not been
 * adopted to the physical schema required by this library version.
 *
 * Unlike {@link MigrationError}, this is not about one graph's serialized
 * schema document. It is the zero-DDL runtime refusal that tells an operator
 * to run privileged store preparation before attaching a DML-only role.
 */
export class BaseSchemaMigrationError extends TypeGraphError {
  declare readonly details: BaseSchemaMigrationErrorDetails;

  constructor(
    details: BaseSchemaMigrationErrorDetails,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    const installed =
      details.installedVersion === undefined ?
        "no installation marker"
      : `base schema version ${formatBaseSchemaVersion(details.installedVersion)}`;
    super(
      details.reason === "newer" ?
        `The database has ${installed}, which is newer than this TypeGraph release supports (version ${formatBaseSchemaVersion(details.requiredVersion)}).`
      : `The database has ${installed}; this TypeGraph release requires base schema version ${formatBaseSchemaVersion(details.requiredVersion)}.`,
      "BASE_SCHEMA_MIGRATION_REQUIRED",
      {
        category: "system",
        details,
        suggestion:
          details.reason === "newer" ?
            "Use a TypeGraph release that supports the installed base schema version."
          : "Run createStoreWithSchema() or createAdapterStoreWithSchema() once with a privileged DDL-capable database role before attaching the runtime role.",
        cause: options?.cause,
      },
    );
    this.name = "BaseSchemaMigrationError";
  }
}

/** Deployment-wide additive adoption could not acquire its table lock within the wait budget. */
export class BaseSchemaAdoptionTimeoutError extends TypeGraphError {
  declare readonly details: Readonly<{
    tableName: string;
    waitBudgetMs: number;
  }>;
  constructor(tableName: string, waitBudgetMs: number, cause?: unknown) {
    super(
      `Timed out adopting base-schema table ${tableName}.`,
      "BASE_SCHEMA_ADOPTION_TIMEOUT",
      {
        category: "system",
        details: { tableName, waitBudgetMs },
        suggestion:
          "Retry privileged base-schema adoption after transactions using this table have completed.",
        cause,
      },
    );
    this.name = "BaseSchemaAdoptionTimeoutError";
  }
}

/**
 * Details for EagerMaterializationError.
 */
export type EagerMaterializationErrorDetails = Readonly<{
  graphId: string;
  failedIndexNames: readonly string[];
}>;

/**
 * Thrown by `Store.evolve(extension, { eager })` when the schema
 * commit succeeded but the follow-on `materializeIndexes()` produced
 * one or more failed entries.
 *
 * Recovery: the schema commit is NOT rolled back. The new `Store` is
 * fully constructed and (when `options.ref` was supplied) `ref.current`
 * already points to it — the caller can read the new store via the ref
 * and decide how to handle the failed indexes (retry, skip, alert).
 * The full `MaterializeIndexesResult` is attached as `.materialization`.
 *
 * @example
 * ```ts
 * const ref = { current: store };
 * try {
 *   await store.evolve(extension, { ref, eager: {} });
 * } catch (error) {
 *   if (error instanceof EagerMaterializationError) {
 *     // schema is committed; ref.current is the new store
 *     log.warn(
 *       { failed: error.failedIndexNames },
 *       "indexes did not materialize; will retry",
 *     );
 *     await ref.current.materializeIndexes();
 *   } else {
 *     throw error;
 *   }
 * }
 * ```
 */
export class EagerMaterializationError extends TypeGraphError {
  declare readonly details: EagerMaterializationErrorDetails;

  /**
   * The full materialization result, including successful and failed
   * entries. Same shape as `Store.materializeIndexes()` returns.
   */
  readonly materialization: MaterializeIndexesResult;

  constructor(materialization: MaterializeIndexesResult, graphId: string) {
    const names = collectFailedIndexNames(materialization);
    super(
      `Eager materialization failed for ${names.length} index(es) on graph "${graphId}": ${names.join(", ")}. The schema commit succeeded; the new Store is available via the ref handle (when supplied) and the failed indexes can be retried via store.materializeIndexes().`,
      "EAGER_MATERIALIZATION_FAILED",
      {
        details: { graphId, failedIndexNames: names },
        category: "system",
        suggestion: `Inspect error.materialization for per-index errors. Each failure preserves any prior successful materialization timestamp; the schema is committed regardless.`,
      },
    );
    this.name = "EagerMaterializationError";
    this.materialization = materialization;
  }

  /**
   * Names of just the indexes that failed — derived from
   * `materialization.results` so the two views can never disagree.
   */
  get failedIndexNames(): readonly string[] {
    return collectFailedIndexNames(this.materialization);
  }
}

function collectFailedIndexNames(
  materialization: MaterializeIndexesResult,
): readonly string[] {
  const names: string[] = [];
  for (const entry of materialization.results) {
    if (entry.status === "failed") names.push(entry.indexName);
  }
  return names;
}

/**
 * Details for StaleVersionError. `actual` is the active version the rejecting
 * read observed, and is `0` only when the graph genuinely has no active version
 * (an initial-commit race where another writer initialized first, or a graph
 * whose schema rows were removed out of band). A concurrent advance always
 * reports the newly active version, so `0` is a reliable signal of absence
 * rather than of contention.
 */
export type StaleVersionErrorDetails = Readonly<{
  graphId: string;
  expected: number;
  actual: number;
}>;

/**
 * Thrown by `commitSchemaVersion`, `setActiveVersion`, and the schema write
 * fence a schema-managed Store write takes, when the caller's view of the
 * active schema version is out of date — another writer has already advanced
 * it.
 *
 * Recovery: re-read the active version with `getActiveSchema(graphId)`,
 * recompute against the new baseline, and retry. This is a routine
 * concurrency signal, not a bug.
 */
export class StaleVersionError extends TypeGraphError {
  declare readonly details: StaleVersionErrorDetails;

  constructor(
    details: StaleVersionErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Schema version was advanced by another writer for graph "${details.graphId}": expected active version ${details.expected}, actual is ${details.actual}`,
      "STALE_SCHEMA_VERSION",
      {
        details,
        category: "system",
        suggestion: `Re-read the active schema version, recompute the new version against that baseline, and retry the commit.`,
        cause: options?.cause,
      },
    );
    this.name = "StaleVersionError";
  }
}

/**
 * Details for SchemaContentConflictError.
 */
export type SchemaContentConflictErrorDetails = Readonly<{
  graphId: string;
  version: number;
  existingHash: string;
  incomingHash: string;
}>;

/**
 * Thrown by `commitSchemaVersion` when a row already exists at the
 * target version with a *different* schema hash — i.e. two writers
 * committed materially different schemas at the same version number.
 *
 * Distinct from `StaleVersionError`: this is not a refetch-and-retry
 * situation, it's a content disagreement that needs operator
 * intervention. Typically caused by inconsistent application
 * deployments writing schemas that hash differently.
 */
export class SchemaContentConflictError extends TypeGraphError {
  declare readonly details: SchemaContentConflictErrorDetails;

  constructor(
    details: SchemaContentConflictErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(
      `Schema content conflict for graph "${details.graphId}" at version ${details.version}: existing hash ${details.existingHash} differs from incoming hash ${details.incomingHash}`,
      "SCHEMA_CONTENT_CONFLICT",
      {
        details,
        category: "system",
        suggestion: `Two writers committed different schemas at the same version. Reconcile the application deployments so they produce the same canonical schema, then retry.`,
        cause: options?.cause,
      },
    );
    this.name = "SchemaContentConflictError";
  }
}

// ============================================================
// Configuration Errors (category: "user")
// ============================================================

/**
 * Thrown when graph configuration is invalid.
 *
 * This includes invalid schema definitions, ontology conflicts,
 * and other configuration issues detected at graph creation time.
 */
export class ConfigurationError extends TypeGraphError {
  constructor(
    message: string,
    details: Record<string, unknown> = {},
    options?: { cause?: unknown; suggestion?: string },
  ) {
    super(message, "CONFIGURATION_ERROR", {
      details,
      category: "user",
      suggestion:
        options?.suggestion ?? `Review your graph definition for errors.`,
      cause: options?.cause,
    });
    this.name = "ConfigurationError";
  }
}

/** The composition codes a {@link CompositionConfigurationError} carries. */
export type CompositionConfigurationCode =
  | "COMPOSITION_WHOLE_NOT_DECLARED"
  | "COMPOSITION_VIA_NOT_DECLARED"
  | "COMPOSITION_VIA_AMBIGUOUS"
  | "COMPOSITION_NOT_A_PART"
  | "COMPOSITION_NO_PARTS_DECLARED"
  | "COMPOSITION_NO_WHOLES_DECLARED"
  | "COMPOSITION_UNKNOWN_ALIAS"
  | "COMPOSITION_UNIT_INDETERMINATE";

/**
 * A composition call that names something the declared composition relation
 * does not have — no pair between two kinds, a `via` that realizes none, an
 * ambiguous attachment, a kind with no parts or wholes, an unknown alias — or
 * a composition unit an engine cut short before it could be read whole.
 *
 * A `ConfigurationError`, so existing `instanceof ConfigurationError` checks
 * and `details.code` reads still hold, whose `code` is the specific composition
 * code rather than the generic `CONFIGURATION_ERROR`: every composition
 * refusal — this class, `CompositionError` and `CompositionExistenceError` —
 * carries its `COMPOSITION_*` code on `error.code`, so a caller routing on
 * composition refusals reads one place.
 */
export class CompositionConfigurationError extends ConfigurationError {
  declare readonly details: Readonly<
    { code: CompositionConfigurationCode } & Record<string, unknown>
  >;
  override readonly code: CompositionConfigurationCode;

  constructor(
    message: string,
    details: Readonly<
      { code: CompositionConfigurationCode } & Record<string, unknown>
    >,
    options?: { cause?: unknown; suggestion?: string },
  ) {
    super(message, details, options);
    this.code = details.code;
    this.name = "CompositionConfigurationError";
  }
}

/** A checkpoint, fence, or request names a foreign or retired allocation. */
export class GraphAllocationMismatchError extends ConfigurationError {
  override readonly code = "GRAPH_ALLOCATION_OWNER_MISMATCH";
  constructor(details: Readonly<Record<string, unknown>> = {}) {
    super(
      "The request belongs to a different or retired graph allocation.",
      { ...details, code: "GRAPH_ALLOCATION_OWNER_MISMATCH" },
      {
        suggestion:
          "Use the current allocation owner and reacquire its checkpoints or plans. Rotate an unpublished physical fork before permitting independent writes.",
      },
    );
    this.name = "GraphAllocationMismatchError";
  }
}

/** The lock acquisition phase that exhausted the schema-fence wait budget. */
export type SchemaFencePhase = "schema-advisory" | "schema-row" | "writer-slot";

/** Identifies the graph, lock phase, and requested wait budget for a timeout. */
export type SchemaFenceTimeoutErrorDetails = Readonly<{
  graphId: string;
  phase: SchemaFencePhase;
  waitBudgetMs: number;
}>;

/** The caller-owned transaction could not acquire its schema fence in time. */
export class SchemaFenceTimeoutError extends TypeGraphError {
  /** The graph and lock acquisition that exceeded the caller's budget. */
  declare readonly details: SchemaFenceTimeoutErrorDetails;
  constructor(
    graphId: string,
    phase: SchemaFencePhase,
    waitBudgetMs: number,
    cause?: unknown,
  ) {
    super(
      `Timed out acquiring the schema fence for graph ${graphId}.`,
      "SCHEMA_FENCE_TIMEOUT",
      {
        category: "system",
        details: { graphId, phase, waitBudgetMs },
        suggestion:
          "Roll back the complete caller transaction before retrying it.",
        cause,
      },
    );
    this.name = "SchemaFenceTimeoutError";
  }
}

/**
 * Why a destructive contribution rebuild is refused.
 *
 * - `vector-source-unavailable` — the projection is vector storage.
 *   TypeGraph stores caller-supplied embeddings and nothing else: the
 *   vectors exist only in the table a rebuild would drop, so there is no
 *   source to reconstruct them from. Dropping anyway would silently
 *   destroy the embeddings and hand back storage that looks healthy and
 *   returns nothing. `store.reembedVectorField(kind, fieldPath, {
 *   embed })` is the sanctioned destructive path — it takes the callback
 *   that can regenerate what the drop destroys.
 * - `no-drop-ddl` — the active strategy declares no `dropDdl` for the
 *   contribution, so TypeGraph does not know how to tear its storage
 *   down. Synthesizing a `DROP TABLE` from the resolved name would
 *   guess at a teardown the strategy never sanctioned.
 * - `no-schema-fence` — the backend exposes no transactional schema
 *   fence (`schemaWriteTransaction`), so the drop, recreate, refill, and
 *   stamp could not be made atomic. Running them unfenced could leave
 *   storage attested but empty, or a concurrent schema writer
 *   interleaved with the drop.
 * - `shared-storage-in-use` — the contribution's recorded shape is stale,
 *   so only recreating its storage repairs it, but that storage is one
 *   table holding other graphs' rows as well. Their content is derived
 *   from their own nodes through their own schemas, so this process cannot
 *   put it back. A rebuild that dropped anyway would leave every other
 *   graph's search silently empty; one that re-stamped this graph's marker
 *   without the drop would bless a physical shape nothing verified.
 * - `fulltext-unavailable` — the backend declares no fulltext capability (`fulltext: false`, or no `capabilities.fulltext`),
 *   so there is no fulltext contribution to rebuild at all.
 */
export type ContributionRebuildRefusal =
  | "vector-source-unavailable"
  | "no-drop-ddl"
  | "no-schema-fence"
  | "shared-storage-in-use"
  | "fulltext-unavailable";

const CONTRIBUTION_REBUILD_REFUSAL_MESSAGE: Readonly<
  Record<ContributionRebuildRefusal, string>
> = {
  "vector-source-unavailable":
    "Vector contributions cannot be rebuilt: TypeGraph stores the vectors " +
    "callers supply and never the inputs that produced them, so the " +
    "embeddings exist only in the storage a rebuild would drop.",
  "no-drop-ddl":
    "The active strategy declares no teardown DDL for this contribution, so " +
    "its storage cannot be dropped and recreated.",
  "no-schema-fence":
    "This backend exposes no transactional schema fence, so a rebuild's " +
    "drop, recreate, refill, and marker stamp cannot be made atomic.",
  "shared-storage-in-use":
    "This contribution's storage is provisioned at a different shape than " +
    "the current declaration, and the only repair — recreating it — would " +
    "destroy fulltext content belonging to other graphs that share the same " +
    "table and can only be rebuilt from their own processes.",
  "fulltext-unavailable":
    "This backend declares no fulltext capability, so there is no " +
    "fulltext contribution to rebuild.",
};

const CONTRIBUTION_REBUILD_REFUSAL_SUGGESTION: Readonly<
  Record<ContributionRebuildRefusal, string>
> = {
  "vector-source-unavailable":
    "Run store.reembedVectorField(kind, fieldPath, { embed }) instead: it " +
    "recreates the field's storage and takes the callback that regenerates " +
    "the embeddings the recreate discards.",
  "no-drop-ddl":
    "Declare dropDdl on the contribution returned from the strategy's " +
    "ownedTables(), or drop and recreate the table out of band and then run " +
    "store.repairContributions() to re-stamp its marker.",
  "no-schema-fence":
    "Use a backend that implements schemaWriteTransaction, or perform the " +
    "drop and recreate out of band during a maintenance window and then run " +
    "store.repairContributions() followed by store.search.rebuildFulltext().",
  "shared-storage-in-use":
    "Recreate the shared table during a maintenance window with every graph " +
    "that uses it offline: drop it out of band, then run " +
    'store.rebuildContribution("fulltext") once per graph on this database. ' +
    "Each run recreates the table from the current DDL and refills that " +
    "graph's rows from its own nodes.",
  "fulltext-unavailable":
    "Recreate this backend without `fulltext: false` if fulltext search is " +
    "needed for this graph.",
};

/**
 * Thrown when `store.rebuildContribution()` cannot honor a rebuild.
 *
 * A refusal, never a partial attempt: nothing has been dropped when this
 * throws. The point is that the alternative — proceeding — destroys data
 * that cannot be reconstructed, so the operation declines instead of
 * quietly doing less than its name promises.
 */
export class ContributionRebuildUnsupportedError extends TypeGraphError {
  readonly reason: ContributionRebuildRefusal;

  constructor(
    reason: ContributionRebuildRefusal,
    details: Readonly<Record<string, unknown>> = {},
    options?: { cause?: unknown },
  ) {
    super(
      CONTRIBUTION_REBUILD_REFUSAL_MESSAGE[reason],
      "CONTRIBUTION_REBUILD_UNSUPPORTED",
      {
        details: { ...details, reason },
        category: "user",
        suggestion: CONTRIBUTION_REBUILD_REFUSAL_SUGGESTION[reason],
        cause: options?.cause,
      },
    );
    this.name = "ContributionRebuildUnsupportedError";
    this.reason = reason;
  }
}

/**
 * Thrown when an iterative graph algorithm exhausts its caller-visible round
 * budget before reaching its convergence predicate.
 */
export class GraphAlgorithmConvergenceError extends TypeGraphError {
  constructor(
    algorithm: string,
    maxIterations: number,
    options: Readonly<{ oscillating?: boolean }> = {},
  ) {
    const oscillating = options.oscillating === true;
    super(
      oscillating ?
        `${algorithm} entered a periodic label oscillation and can never converge.`
      : `${algorithm} did not converge within ${maxIterations} iterations.`,
      "GRAPH_ALGORITHM_CONVERGENCE_ERROR",
      {
        details: {
          algorithm,
          maxIterations,
          ...(oscillating ? { oscillating } : {}),
        },
        category: "user",
        suggestion:
          oscillating ?
            'Pass onMaxIterations: "return" to accept the fixed-round labeling, or exclude the oscillating component from the selection.'
          : "Increase maxIterations or reduce the selected graph before retrying.",
      },
    );
    this.name = "GraphAlgorithmConvergenceError";
  }
}

/** Thrown when a graph algorithm's selected working set exceeds its bound. */
export class GraphAlgorithmWorkingSetLimitError extends TypeGraphError {
  constructor(algorithm: string, maxWorkingSetSize: number) {
    super(
      `${algorithm} exceeded its working set limit of ${maxWorkingSetSize} rows.`,
      "GRAPH_ALGORITHM_WORKING_SET_LIMIT_EXCEEDED",
      {
        details: { algorithm, maxWorkingSetSize },
        category: "user",
        suggestion:
          "Reduce the selected graph or increase maxWorkingSetSize before retrying.",
      },
    );
    this.name = "GraphAlgorithmWorkingSetLimitError";
  }
}

/** Thrown when a bounded graph search exhausts its work budget. */
export class GraphAlgorithmSearchLimitError extends TypeGraphError {
  constructor(algorithm: string, maxSearchSteps: number) {
    super(
      `${algorithm} exceeded its search budget of ${maxSearchSteps} steps.`,
      "GRAPH_ALGORITHM_SEARCH_LIMIT_EXCEEDED",
      {
        details: { algorithm, maxSearchSteps },
        category: "user",
        suggestion:
          "Reduce the selected graph, lower maxLength or maxCycles, or increase maxSearchSteps before retrying.",
      },
    );
    this.name = "GraphAlgorithmSearchLimitError";
  }
}

/** Stable reasons a weighted traversal can reject an edge's weight value. */
export type InvalidEdgeWeightReason =
  "missing" | "negative" | "non_numeric" | "out_of_range";

/** Details for InvalidEdgeWeightError. */
export type InvalidEdgeWeightErrorDetails = Readonly<{
  /** Id of the first offending edge, in binary-collation order. */
  edgeId: string;
  /** Kind of the offending edge. */
  edgeKind: string;
  /** The audited weight property. */
  property: string;
  /** Why the weight was rejected. */
  reason: InvalidEdgeWeightReason;
  /** The offending value, when one was present and renderable. */
  value?: string;
}>;

const EDGE_WEIGHT_REASONS: Readonly<
  Record<
    InvalidEdgeWeightReason,
    Readonly<{ message: string; suggestion: string }>
  >
> = {
  missing: {
    message: "has no value for weight property",
    suggestion:
      "Set the property on every selected edge, or provide defaultWeight for edges without it.",
  },
  negative: {
    message: "has a negative value for weight property",
    suggestion:
      "Weighted traversal requires non-negative weights; repair the edge data before retrying.",
  },
  non_numeric: {
    message: "has a non-numeric value for weight property",
    suggestion:
      "Store the weight property as a JSON number on every selected edge before retrying.",
  },
  out_of_range: {
    message: "has a value outside the supported range for weight property",
    suggestion:
      "Keep weight magnitudes within the range weightedShortestPath documents (large enough to be a normal IEEE 754 double, small enough that path sums cannot overflow).",
  },
};

/**
 * Thrown when a weighted graph algorithm finds an edge whose weight property
 * violates the weighted-traversal contract (missing without a default,
 * non-numeric, or negative). Raised before any traversal rounds run, so a
 * weighted call either observes a fully valid weight domain or fails fast.
 */
export class InvalidEdgeWeightError extends TypeGraphError {
  declare readonly details: InvalidEdgeWeightErrorDetails;

  constructor(details: InvalidEdgeWeightErrorDetails) {
    super(
      `Edge '${details.edgeId}' (kind '${details.edgeKind}') ${EDGE_WEIGHT_REASONS[details.reason].message} '${details.property}'${
        details.value === undefined ? "" : ` (value: ${details.value})`
      }.`,
      "INVALID_EDGE_WEIGHT",
      {
        details: { ...details },
        category: "user",
        suggestion: EDGE_WEIGHT_REASONS[details.reason].suggestion,
      },
    );
    this.name = "InvalidEdgeWeightError";
  }
}

/** Thrown when an operation requires a backend capability it does not expose. */
export class UnsupportedBackendCapabilityError extends TypeGraphError {
  constructor(
    operation: string,
    capability: string,
    details: Readonly<Record<string, unknown>> = {},
    suggestion?: string,
    // Appended to the generated message, never to `suggestion`: every other
    // capability-refusal gate places its batch-engine explanation
    // (`batchRefusalSuffix`) in the message, and this constructor's message
    // is otherwise fixed shape, so a caller with that explanation needs a
    // seam to reach it rather than smuggling it into the advice sentence.
    messageSuffix?: string,
  ) {
    super(
      `${operation} requires backend capability '${capability}'.${messageSuffix ?? ""}`,
      "UNSUPPORTED_BACKEND_CAPABILITY",
      {
        details: { operation, capability, ...details },
        category: "user",
        suggestion:
          suggestion ??
          "Use a backend that advertises this capability before invoking the operation.",
      },
    );
    this.name = "UnsupportedBackendCapabilityError";
  }
}

/** Stable reasons an intentionally trusted initial import can be rejected. */
export type TrustedImportErrorReason =
  | "acyclicity_unsupported"
  | "backend_unsupported"
  | "cardinality_unsupported"
  | "composition_unsupported"
  | "database_not_empty"
  | "fulltext_unsupported"
  | "history_unsupported"
  | "identity_unsupported"
  | "invalid_stream"
  | "revision_tracking_unsupported"
  | "uniqueness_unsupported"
  | "vector_unsupported";

/** Thrown when the trusted initial-import contract is unavailable or violated. */
export class TrustedImportError extends TypeGraphError {
  constructor(
    message: string,
    reason: TrustedImportErrorReason,
    details: Readonly<Record<string, unknown>> = {},
    options?: Readonly<{ cause?: unknown; suggestion?: string }>,
  ) {
    super(message, "TRUSTED_IMPORT_ERROR", {
      details: { ...details, reason },
      category: "user",
      suggestion:
        options?.suggestion ??
        "Use the validating bulk or interchange import APIs unless every trusted-import precondition is satisfied.",
      cause: options?.cause,
    });
    this.name = "TrustedImportError";
  }
}

/**
 * Thrown to a graph export stream's consumer when the caller's `AbortSignal`
 * settled the stream instead of it reaching its end.
 *
 * Raised only after the export has given back everything it took, so receiving
 * it means the connection is already usable again. WHAT it took depends on the
 * backend: an export on one reporting `capabilities.execution.interactiveTransactions` holds a
 * repeatable-read snapshot (and, on a serialized connection, that connection's
 * stream lease), and both are settled before this is thrown; an export on a
 * backend without transactions holds neither, and its remaining reads are
 * simply abandoned — its already-delivered chunks were never one snapshot to
 * begin with. The message says which case applies. `cause` carries the signal's
 * own `reason` when the caller supplied one.
 */
export class ExportStreamCancelledError extends TypeGraphError {
  constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    options?: Readonly<{ cause?: unknown; suggestion?: string }>,
  ) {
    super(message, "INTERCHANGE_EXPORT_STREAM_ABORTED", {
      details,
      category: "user",
      suggestion:
        options?.suggestion ??
        "Start a new export; the aborted one released its snapshot transaction and the connection it held.",
      cause: options?.cause,
    });
    this.name = "ExportStreamCancelledError";
  }
}

/**
 * Thrown when an export stream's consumer leaves a delivered chunk
 * unacknowledged for longer than its configured idle timeout.
 *
 * The timeout measures consumer idleness only: it starts when a chunk is
 * yielded and stops when the consumer asks for the next one. Receiving this
 * error means the timed-out export has settled its snapshot transaction and
 * released any serialized connection lease it held. `details.idleTimeoutMs`
 * carries the configured bound.
 */
export class ExportStreamIdleTimeoutError extends TypeGraphError {
  constructor(graphId: string, idleTimeoutMs: number, transactional: boolean) {
    super(
      transactional ?
        `The graph export stream consumer did not request its next chunk within ${idleTimeoutMs}ms: its repeatable-read snapshot has been rolled back and the connection it held released.`
      : `The graph export stream consumer did not request its next chunk within ${idleTimeoutMs}ms: its remaining reads were abandoned. This backend does not support transactions, so the export held no snapshot and no connection.`,
      "INTERCHANGE_EXPORT_STREAM_IDLE_TIMEOUT",
      {
        details: { graphId, idleTimeoutMs },
        category: "user",
        suggestion:
          transactional ?
            "Start a new export and consume each chunk within the configured idle timeout, increase idleTimeoutMs, or cancel explicitly with an AbortSignal."
          : "Start a new export and consume each chunk within the configured idle timeout, increase idleTimeoutMs, or cancel explicitly with an AbortSignal; discard the partial export unless mutually-inconsistent chunks are acceptable.",
      },
    );
    this.name = "ExportStreamIdleTimeoutError";
  }
}

/**
 * The stable `details.code` values raised by the recorded-capture guards on a
 * history- or revision-tracked store. These are the sanctioned branch points
 * for a portable caller that must pick a transaction strategy without
 * substring-matching {@link ConfigurationError} messages.
 *
 * - `RECORDED_CAPTURE_REQUIRES_CALLBACK_TRANSACTION`: `store.withTransaction`
 *   was called on a history-enabled store, which has no flush point before the
 *   caller commits — use `store.withRecordedTransaction` instead.
 * - `RECORDED_CAPTURE_RAW_SQL_DISABLED`: a raw SQL escape (`tx.sql`,
 *   `backend.executeStatement`/`executeDdl`) was reached on a history-enabled
 *   store, where it would bypass recorded-time capture.
 * - `REVISION_TRACKING_RAW_SQL_DISABLED`: the same raw SQL escape on a
 *   revision-tracked store, where it would bypass the revision anchor.
 *
 * @see isRecordedCaptureGuardError
 */
export const RECORDED_CAPTURE_GUARD_CODES = [
  "RECORDED_CAPTURE_REQUIRES_CALLBACK_TRANSACTION",
  "RECORDED_CAPTURE_RAW_SQL_DISABLED",
  "REVISION_TRACKING_RAW_SQL_DISABLED",
] as const;

/** A stable, branchable code raised by a recorded-capture guard. */
export type RecordedCaptureGuardCode =
  (typeof RECORDED_CAPTURE_GUARD_CODES)[number];

/**
 * A {@link ConfigurationError} narrowed to carry a {@link RecordedCaptureGuardCode}
 * in `details.code` — the shape {@link isRecordedCaptureGuardError} guarantees.
 * `C` narrows `details.code` to a single code when the guard was called with a
 * specific one; it defaults to the full union.
 */
export type RecordedCaptureGuardError<
  C extends RecordedCaptureGuardCode = RecordedCaptureGuardCode,
> = ConfigurationError & Readonly<{ details: Readonly<{ code: C }> }>;

function isRecordedCaptureGuardCode(
  value: unknown,
): value is RecordedCaptureGuardCode {
  // Widen the readonly tuple so `includes` accepts an `unknown` needle.
  return (RECORDED_CAPTURE_GUARD_CODES as readonly unknown[]).includes(value);
}

/**
 * Type guard for the recorded-capture guard errors, so a portable caller can
 * branch on the invariant a store enforced instead of substring-matching the
 * message. Pass `code` to narrow to a single guard; omit it to match any.
 *
 * Distinguishes "history capture forbids raw SQL here" from "this backend has
 * no transactions" (the latter carries no guard code — see
 * `TransactionContext.sqlAvailability` for the capability discriminant).
 *
 * Passing `code` also narrows `details.code` to that literal on the guarded
 * branch, so a caller can read the payload without re-checking.
 *
 * @example
 * ```typescript
 * // `withTransaction` is a compile error on a history-enabled store, so widen
 * // to the base Store surface to reach the runtime guard this branches on.
 * const store: Store<typeof graph> = historyStore;
 * try {
 *   store.withTransaction(externalTx);
 * } catch (error) {
 *   if (
 *     isRecordedCaptureGuardError(
 *       error,
 *       "RECORDED_CAPTURE_REQUIRES_CALLBACK_TRANSACTION",
 *     )
 *   ) {
 *     // error.details.code is now the literal, not the union.
 *     await historyStore.withRecordedTransaction(externalTx, run);
 *   } else {
 *     throw error;
 *   }
 * }
 * ```
 */
export function isRecordedCaptureGuardError<C extends RecordedCaptureGuardCode>(
  error: unknown,
  code: C,
): error is RecordedCaptureGuardError<C>;
export function isRecordedCaptureGuardError(
  error: unknown,
): error is RecordedCaptureGuardError;
export function isRecordedCaptureGuardError(
  error: unknown,
  code?: RecordedCaptureGuardCode,
): error is RecordedCaptureGuardError {
  if (!(error instanceof ConfigurationError)) return false;
  const actual = error.details["code"];
  if (!isRecordedCaptureGuardCode(actual)) return false;
  return code === undefined || actual === code;
}

/**
 * Why a store's strategy-owned storage is not usable on the current
 * connection. Drives the {@link StoreNotInitializedError} message and
 * is surfaced in `details.reason` for programmatic handling.
 *
 * - `missing`: no durable materialization marker exists — the database
 *   was never initialized for this graph's runtime contributions.
 * - `stale`: a marker exists but its recorded signature no longer
 *   matches the resolved contribution DDL (strategy swap or DDL drift).
 *   The hot path refuses rather than silently re-materializing.
 * - `failed`: the most recent boot-time materialization attempt
 *   recorded an error. Boot may retry; the hot path refuses.
 */
export type StoreNotInitializedReason = "missing" | "stale" | "failed";

const STORE_NOT_INITIALIZED_REASON_PHRASE: Readonly<
  Record<StoreNotInitializedReason, string>
> = {
  missing: "is not initialized",
  stale: "is stale (recorded materialization signature no longer matches)",
  failed: "failed its last initialization attempt",
};

/**
 * Details for StoreNotInitializedError. `graphId`/`reason` are always
 * present; callers may merge additional context (e.g. `logicalName`) via
 * `options.details`.
 */
export type StoreNotInitializedErrorDetails = Readonly<{
  graphId: string;
  reason: StoreNotInitializedReason;
}> &
  Readonly<Record<string, unknown>>;

/**
 * Thrown when a fulltext- or vector-dependent operation runs against a
 * connection whose strategy-owned storage has not been durably materialized.
 *
 * `createStore()` is a synchronous, zero-I/O attach: it never creates
 * tables, repairs DDL, or writes materialization markers. The durable
 * marker is written exclusively by the async boot path
 * (`createStoreWithSchema`). When a fulltext or embedding read/write — or
 * an adopted/business transaction — observes no valid marker, it refuses
 * loudly here instead of lazily emitting DDL on the hot path.
 */
export class StoreNotInitializedError extends TypeGraphError {
  declare readonly details: StoreNotInitializedErrorDetails;

  // `graphId`/`reason` are positional and required: both are
  // load-bearing for the message and for programmatic handling via
  // `details.reason`. Caller `details` merge underneath — spread first
  // so `graphId`/`reason` win and can't be clobbered by an
  // accidentally-colliding extra key.
  constructor(
    graphId: string,
    reason: StoreNotInitializedReason,
    options?: {
      cause?: unknown;
      details?: Readonly<Record<string, unknown>> &
        Readonly<{ graphId?: never; reason?: never }>;
    },
  ) {
    super(
      `${storageLabelFromLogicalName(options?.details?.["logicalName"])} for ` +
        `graph "${graphId}" ${STORE_NOT_INITIALIZED_REASON_PHRASE[reason]}. ` +
        storeNotInitializedAction(reason, options?.details?.["logicalName"]),
      "STORE_NOT_INITIALIZED",
      {
        details: { ...options?.details, graphId, reason },
        category: "user",
        suggestion:
          isStaleVectorSlot(reason, options?.details?.["logicalName"]) ?
            "The field's declared shape (e.g. its dimension) changed after " +
            "its storage was provisioned. Run store.reembedVectorField(" +
            "kind, fieldPath) to recreate the storage at the new shape and " +
            "re-embed."
          : "Call createStoreWithSchema(graph, backend) once at application " +
            "startup. createStore() attaches to an already-initialized " +
            "database and does not materialize storage itself.",
        cause: options?.cause,
      },
    );
    this.name = "StoreNotInitializedError";
  }
}

const VECTOR_LOGICAL_NAME_PREFIX = "vector:";

/**
 * A stale VECTOR slot is its own failure mode: the storage exists but was
 * provisioned at a different shape (the declared dimension changed), and
 * the fix is `store.reembedVectorField`, not a re-run of
 * `createStoreWithSchema` (whose boot pass deliberately skips drifted
 * slots). Drives the action sentence and the suggestion.
 */
function isStaleVectorSlot(
  reason: StoreNotInitializedReason,
  logicalName: unknown,
): boolean {
  return (
    reason === "stale" &&
    typeof logicalName === "string" &&
    logicalName.startsWith(VECTOR_LOGICAL_NAME_PREFIX)
  );
}

/** The actionable trailing sentence of the error message, per failure mode. */
function storeNotInitializedAction(
  reason: StoreNotInitializedReason,
  logicalName: unknown,
): string {
  if (isStaleVectorSlot(reason, logicalName)) {
    return (
      `The declared shape changed after provisioning — run ` +
      `store.reembedVectorField(kind, fieldPath) to recreate the storage ` +
      `at the new shape.`
    );
  }
  return (
    `Run createStoreWithSchema(graph, backend) during application boot, ` +
    `outside request handlers and adopted transactions, before using createStore().`
  );
}

/** Details for a runtime contribution whose durable marker outlived storage. */
export type ContributionUnavailableErrorDetails = Readonly<{
  graphId: string;
  logicalName: "fulltext";
  physicalName: string;
  state: "physical-storage-missing";
}>;

/**
 * Thrown when a gated fulltext operation discovers that materialized storage
 * disappeared after its durable marker recorded successful initialization.
 */
export class ContributionUnavailableError extends TypeGraphError {
  declare readonly details: ContributionUnavailableErrorDetails;

  constructor(
    graphId: string,
    physicalName: string,
    options?: Readonly<{ cause?: unknown }>,
  ) {
    const suggestion =
      'Run store.rebuildContribution("fulltext") to recreate the lost ' +
      "storage and repopulate it from the graph's nodes.";
    super(
      `Fulltext storage "${physicalName}" for graph "${graphId}" ` +
        `disappeared after initialization. ${suggestion}`,
      "CONTRIBUTION_UNAVAILABLE",
      {
        details: {
          graphId,
          logicalName: "fulltext",
          physicalName,
          state: "physical-storage-missing",
        },
        category: "user",
        suggestion,
        cause: options?.cause,
      },
    );
    this.name = "ContributionUnavailableError";
  }
}

/**
 * Human label for the un-materialized storage, derived from the
 * contribution `logicalName`: fulltext keeps "fulltext storage"; a vector
 * slot ("vector:&lt;kind&gt;.&lt;field&gt;") reads as `vector storage
 * "&lt;kind&gt;.&lt;field&gt;"` so the message names the exact embedding
 * field. Falls back to a neutral phrase when no logical name is supplied.
 */
function storageLabelFromLogicalName(logicalName: unknown): string {
  if (typeof logicalName !== "string") return "runtime storage";
  if (logicalName.startsWith(VECTOR_LOGICAL_NAME_PREFIX)) {
    return `vector storage "${logicalName.slice(VECTOR_LOGICAL_NAME_PREFIX.length)}"`;
  }
  if (logicalName === "fulltext") return "fulltext storage";
  return `"${logicalName}" storage`;
}

// ============================================================
// Database Errors (category: "system")
// ============================================================

/**
 * Details for DatabaseOperationError.
 */
export type DatabaseOperationErrorDetails = Readonly<{
  operation: string;
  entity: string;
  /**
   * `"duplicate_key"` means the engine refused the write because the entity's
   * identity is already taken — the shape a concurrent create of the same new id
   * produces on an engine that does not serialize the two writers. It is a
   * *classified* driver failure, so callers that own a better error for the
   * condition (the create paths, which report it as "already exists") translate
   * it rather than surfacing it.
   */
  reason?: "no_row_returned" | "duplicate_key";
  /**
   * The entities the failed statement tried to insert, carried structurally so a
   * translating caller never has to parse the driver's message for them. One
   * element for a single insert; for a batch, every row in the failing chunk —
   * the engine reports the collision without saying which row lost.
   */
  attempted?: readonly Readonly<{ kind: string; id: string }>[];
}>;

/**
 * Thrown when a database operation fails unexpectedly.
 *
 * This indicates a system-level failure in the database backend,
 * not a user-recoverable error.
 */
export class DatabaseOperationError extends TypeGraphError {
  declare readonly details: DatabaseOperationErrorDetails;

  constructor(
    message: string,
    details: DatabaseOperationErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, "DATABASE_OPERATION_ERROR", {
      details,
      category: "system",
      suggestion: `This is a system-level database error. Check the database connection and retry the operation. If the problem persists, investigate the underlying cause.`,
      cause: options?.cause,
    });
    this.name = "DatabaseOperationError";
  }
}

/** One declared index named by an {@link IndexRowTooLargeError}. */
export type IndexRowTooLargeIndex = Readonly<{
  /** The index's name in the database. */
  physicalName: string;
  /** The declaration's name. */
  indexName: string;
  entity: KindEntity;
  /** The kind that declares the index. */
  kind: string;
  /** JSON pointers of the indexed properties that can hold long values. */
  fields: readonly string[];
}>;

/**
 * Details for IndexRowTooLargeError.
 */
export type IndexRowTooLargeErrorDetails = Readonly<{
  /** `"build"` when `materializeIndexes()` could not build the index. */
  operation: "write" | "build";
  /**
   * The index PostgreSQL named, or for a build the one being built. Absent
   * when PostgreSQL named none, which it does for values over about 8 kB.
   */
  reportedIndex?: string;
  /**
   * The declared index that refused the value. When `reportedIndex` is absent,
   * every declared index that may have. Empty when `reportedIndex` names an
   * index this graph does not declare.
   */
  indexes: readonly IndexRowTooLargeIndex[];
  /** The kinds being written, where they are known. */
  writtenKinds: readonly string[];
}>;

/**
 * Thrown when PostgreSQL refuses a write, or an index build, because a value
 * is too long for a B-tree index. Node kinds share one table and edge kinds
 * another, so the index can belong to a kind other than the one written.
 * `suggestion` says what to change.
 */
export class IndexRowTooLargeError extends TypeGraphError {
  declare readonly details: IndexRowTooLargeErrorDetails;

  constructor(
    message: string,
    details: IndexRowTooLargeErrorDetails,
    options: Readonly<{ suggestion: string; cause: unknown }>,
  ) {
    super(message, "INDEX_ROW_TOO_LARGE", {
      details,
      category: "user",
      suggestion: options.suggestion,
      cause: options.cause,
    });
    this.name = "IndexRowTooLargeError";
  }
}

// ============================================================
// Vector / Embedding Errors (category: "user")
// ============================================================

/**
 * Details for EmbeddingDimensionChangedError.
 */
export type EmbeddingDimensionChangedErrorDetails = Readonly<{
  kind: string;
  fieldPath: string;
  declaredDimensions?: number;
  storedDimensions?: number;
}>;

/**
 * Thrown when an embedding field's declared dimension no longer matches the
 * dimension of its materialized per-field storage — i.e. a field's
 * `embedding(N)` was changed to `embedding(M)`. The stored vectors are invalid
 * under the new dimension and cannot be converted, only recomputed, so this is
 * a deliberate app-driven migration: call
 * `store.reembedVectorField(kind, fieldPath, ...)` to recreate the storage at
 * the new dimension and re-embed existing rows.
 */
export class EmbeddingDimensionChangedError extends TypeGraphError {
  declare readonly details: EmbeddingDimensionChangedErrorDetails;

  constructor(
    message: string,
    details: EmbeddingDimensionChangedErrorDetails,
    options?: { cause?: unknown },
  ) {
    super(message, "EMBEDDING_DIMENSION_CHANGED", {
      details,
      category: "user",
      suggestion: `Run store.reembedVectorField("${details.kind}", "${details.fieldPath}", { embed }) to recreate the field's storage at the new dimension and re-embed existing rows.`,
      cause: options?.cause,
    });
    this.name = "EmbeddingDimensionChangedError";
  }
}

// ============================================================
// Query Errors (category: "system")
// ============================================================

/**
 * Thrown when a query predicate cannot be compiled for the target database.
 */
export class UnsupportedPredicateError extends TypeGraphError {
  constructor(
    message: string,
    details: Readonly<Record<string, unknown>> = {},
    options?: { cause?: unknown; suggestion?: string },
  ) {
    super(message, "UNSUPPORTED_PREDICATE", {
      details,
      category: "system",
      suggestion:
        options?.suggestion ??
        `This predicate may not be supported by your database backend. Check the documentation for supported predicates.`,
      cause: options?.cause,
    });
    this.name = "UnsupportedPredicateError";
  }
}

// ============================================================
// Compiler Errors (category: "system")
// ============================================================

/**
 * Thrown when a compiler invariant is violated.
 *
 * This indicates a bug in the query compiler — the compiler reached
 * a state that should be unreachable. These errors are not user-recoverable.
 */
export class CompilerInvariantError extends TypeGraphError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    options?: { cause?: unknown },
  ) {
    super(message, "COMPILER_INVARIANT_ERROR", {
      details: details ?? {},
      category: "system",
      suggestion: `This is an internal compiler error. Please report it as a bug with the query that triggered it.`,
      cause: options?.cause,
    });
    this.name = "CompilerInvariantError";
  }
}

// ============================================================
// Lifecycle Errors (category: "system")
// ============================================================

/**
 * Thrown when an operation is attempted on a backend that has been disposed.
 *
 * This typically occurs during runtime teardown — for example, when a
 * Cloudflare Workers test runner resets Durable Object storage while
 * the TypeGraph backend still has queued operations.
 */
export class BackendDisposedError extends TypeGraphError {
  constructor(options?: { cause?: unknown }) {
    super(
      "Backend has been disposed — the underlying database connection is no longer available",
      "BACKEND_DISPOSED",
      {
        category: "system",
        suggestion:
          "Ensure all store operations complete before calling backend.close(). " +
          "In test environments, await store teardown before resetting the database.",
        cause: options?.cause,
      },
    );
    this.name = "BackendDisposedError";
  }
}

/**
 * A fresh call tried to enter a Store callback view after the callback settled,
 * or a statement reached a transaction-scoped backend after its owner closed
 * it. The call or statement is refused before it issues SQL.
 */
export class TransactionClosedError extends TypeGraphError {
  constructor(options?: { cause?: unknown }) {
    super(
      "The transaction-scoped view is sealed because its callback settled " +
        "or its transaction ended. The work was not run.",
      "TRANSACTION_CLOSED",
      {
        category: "user",
        suggestion:
          "Await each operation started inside store.transaction(...) before the " +
          "callback returns. Prefer awaiting a Promise.allSettled(...) over a " +
          "Promise.all(...) whose rejection would orphan its siblings.",
        cause: options?.cause,
      },
    );
    this.name = "TransactionClosedError";
  }
}

/**
 * Why a call on a transaction was refused before it issued any statement.
 *
 * - `"savepoint-open"`: another call on the same native transaction has a
 *   TypeGraph savepoint unit open (a hard-delete batch, an adopted merge
 *   apply), through this Store's binding of it or another Store's. A call
 *   started then would run inside that savepoint, and its writes would be
 *   lost if the unit rolled back.
 * - `"siblings-in-flight"`: the refused call was about to open such a unit
 *   while other calls it did not start, through any binding of the native
 *   transaction, were still running on it. Their statements would land
 *   inside the savepoint.
 * - `"adopted-under-savepoint"`: the refused call adopts the native
 *   transaction (`withTransaction`, `withRecordedTransaction`,
 *   `withEvolvedTransaction`) while another call has a savepoint unit open on
 *   it. The adoption is refused before its callback runs: everything it wrote
 *   would be lost if the unit rolled back, after it had returned its receipt.
 * - `"recorded-capture-active"`: an independent capture already owns this
 *   graph's recorded time on the native transaction. Await its callback
 *   and flush before adopting another capture for the same graph.
 */
export type TransactionCallRefusalReason =
  | "savepoint-open"
  | "siblings-in-flight"
  | "adopted-under-savepoint"
  | "recorded-capture-active";

const TRANSACTION_CALL_REFUSAL_MESSAGES = {
  "savepoint-open":
    "A call was started while another call's savepoint unit is open on the same transaction. The call was refused before it issued any statement.",
  "siblings-in-flight":
    "A savepoint unit was about to open while other calls are still running on the same transaction. The call was refused before its savepoint.",
  "adopted-under-savepoint":
    "A transaction was adopted while another call's savepoint unit is open on it. The adoption was refused before its callback ran; TypeGraph issued no statement for it beyond the adapter's read-only bind probe.",
  "recorded-capture-active":
    "Another capture scope is recording the same graph on this transaction. Wait for that scope to settle before starting a new recording callback.",
} as const satisfies Record<TransactionCallRefusalReason, string>;

/** Details of a {@link TransactionCallRefusedError}. */
export type TransactionCallRefusedErrorDetails = Readonly<{
  reason: TransactionCallRefusalReason;
}>;

/**
 * Thrown when a TypeGraph call inside a transaction is refused because it
 * would interleave its statements with another call's savepoint unit on the
 * same transaction session.
 *
 * The calls of one transaction share one database session. A savepoint unit
 * rolls back everything the session wrote since the unit opened, so a call
 * that overlapped another call's unit could report success for a write the
 * unit's rollback then removed. TypeGraph refuses the overlap instead of
 * queueing it: a queued call deadlocks when the unit's own callback awaits
 * it.
 *
 * ```typescript
 * await store.transaction(async (tx) => {
 *   // The create may start while the hard delete's unit is open, or the
 *   // unit may open while the create is still running: one is refused.
 *   await Promise.all([
 *     tx.nodes.Doc.bulkHardDelete(ids),
 *     tx.nodes.Doc.create(props),
 *   ]);
 * });
 * ```
 *
 * A `"savepoint-open"` refusal is raised before the refused call issues any
 * statement. A `"siblings-in-flight"` refusal of a bulk hard delete or an
 * adopted merge apply is also raised before its first statement, as is an
 * `"adopted-under-savepoint"` refusal of an adoption. Await the calls in
 * sequence inside the transaction, and adopt a transaction only while no
 * TypeGraph call on it is running a savepoint unit.
 */
export class TransactionCallRefusedError extends TypeGraphError {
  declare readonly details: TransactionCallRefusedErrorDetails;

  constructor(
    reason: TransactionCallRefusalReason,
    options?: { cause?: unknown },
  ) {
    super(
      TRANSACTION_CALL_REFUSAL_MESSAGES[reason],
      "TRANSACTION_CALL_REFUSED",
      {
        category: "user",
        details: { reason },
        suggestion:
          "Await each call inside the transaction before starting the next one, do not start a bulk hard delete or an adopted merge apply beside calls that are still running, and do not adopt the transaction while such a call is running.",
        cause: options?.cause,
      },
    );
    this.name = "TransactionCallRefusedError";
  }
}

/**
 * A failure makes a transaction unsafe to commit. A doomed transaction
 * refuses later TypeGraph calls before they issue statements. A transaction
 * TypeGraph owns rolls back. A caller who owns the native transaction must
 * roll it back. The failure that doomed the transaction is its `cause`.
 */
export class TransactionDoomedError extends TypeGraphError {
  constructor(options?: { cause?: unknown }) {
    super(
      "The transaction is doomed after a failure and cannot safely commit. TypeGraph refuses any later call before it issues any statement.",
      "TRANSACTION_DOOMED",
      {
        category: "user",
        suggestion:
          "Inspect the cause for the failure that doomed the transaction. A transaction TypeGraph opened rolls back; if you own the transaction (withTransaction, withRecordedTransaction, withEvolvedTransaction), roll it back yourself, because committing it can keep part of a failed write.",
        cause: options?.cause,
      },
    );
    this.name = "TransactionDoomedError";
  }
}

/**
 * Whether `error` is a refusal of a call by its transaction's state: a
 * {@link TransactionCallRefusedError} (an overlap with another call's
 * savepoint unit) or a {@link TransactionDoomedError} (a transaction no call
 * may run on). The one decision of which errors a call boundary that wraps
 * its failures in an error of its own (an adopted merge apply's `MergeError`)
 * passes through as themselves, so a caller can branch on their type: on a
 * doomed caller-owned transaction, the signal to roll it back.
 *
 * @internal
 */
export function isTransactionStateRefusal(
  error: unknown,
): error is TransactionCallRefusedError | TransactionDoomedError {
  return (
    error instanceof TransactionCallRefusedError ||
    error instanceof TransactionDoomedError
  );
}

// ============================================================
// Utility Functions
// ============================================================

/**
 * Type guard for TypeGraphError.
 *
 * @example
 * ```typescript
 * try {
 *   await store.nodes.Person.create({});
 * } catch (error) {
 *   if (isTypeGraphError(error)) {
 *     console.log(error.code, error.category);
 *   }
 * }
 * ```
 */
export function isTypeGraphError(error: unknown): error is TypeGraphError {
  return error instanceof TypeGraphError;
}

/**
 * Check if error is recoverable by user action (user or constraint error).
 *
 * User-recoverable errors can typically be resolved by:
 * - Fixing invalid input data
 * - Using different IDs or values
 * - Deleting conflicting data first
 *
 * @example
 * ```typescript
 * if (isUserRecoverable(error)) {
 *   showErrorToUser(error.toUserMessage());
 * } else {
 *   logAndAlertOps(error);
 * }
 * ```
 */
export function isUserRecoverable(error: unknown): boolean {
  if (!isTypeGraphError(error)) return false;
  return error.category === "user" || error.category === "constraint";
}

/**
 * Check if error indicates a system/infrastructure issue.
 *
 * System errors typically require:
 * - Retry logic (for transient failures)
 * - Investigation (for persistent failures)
 * - Ops team notification
 */
export function isSystemError(error: unknown): boolean {
  return isTypeGraphError(error) && error.category === "system";
}

/**
 * Check if error is a constraint violation.
 */
export function isConstraintError(error: unknown): boolean {
  return isTypeGraphError(error) && error.category === "constraint";
}

/**
 * Extract suggestion from error if available.
 */
export function getErrorSuggestion(error: unknown): string | undefined {
  return isTypeGraphError(error) ? error.suggestion : undefined;
}

/** The committed schema differs from the version expected by a checked read. */
export type SchemaChangedErrorDetails = Readonly<{
  graphId: string;
  expected: number | undefined;
  actual: number | undefined;
}>;

export class SchemaChangedError extends TypeGraphError {
  declare readonly details: SchemaChangedErrorDetails;

  constructor(details: SchemaChangedErrorDetails) {
    super(
      `Schema changed for graph "${details.graphId}": expected ${String(details.expected)}, observed ${String(details.actual)}`,
      "SCHEMA_CHANGED",
      {
        details,
        category: "system",
        suggestion:
          "Reload the reconciled schema, rebuild the query, and retry the read.",
      },
    );
    this.name = "SchemaChangedError";
  }
}
