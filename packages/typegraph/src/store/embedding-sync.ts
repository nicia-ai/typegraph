/**
 * Embedding Sync Utilities
 *
 * Handles automatic synchronization of embedding fields with the embeddings table.
 * When nodes with embedding properties are created, updated, or deleted,
 * these utilities ensure the embeddings table stays in sync.
 */
import { type z } from "zod";

import type { AtomicNodeProjection } from "../backend/capabilities/atomic-mutation-program";
import {
  dispatch,
  hasStatement,
  type KeyedSource,
} from "../backend/statements";
import { type NodeInsertProjection } from "../backend/types";
import {
  type ResolvedEmbeddingField,
  resolveEmbeddingFields,
} from "../core/embedding";
import { readOwnProperty } from "../utils/object";

// ============================================================
// Types
// ============================================================

/**
 * Information about an embedding field in a node schema.
 *
 * Re-exports the canonical {@link ResolvedEmbeddingField} so the backend
 * gets `dimensions` plus the resolved index `(metric, indexType)` — all
 * three needed to address the field's typed per-`(kind, field)` storage
 * slot when upserting.
 */
type EmbeddingFieldInfo = ResolvedEmbeddingField;

/**
 * Context for embedding sync operations.
 */
/** What an embedding sync writes through: the embedding members alone. */
type EmbeddingSyncSource = KeyedSource<
  | "upsertEmbedding"
  | "deleteEmbedding"
  | "upsertEmbeddingBatch"
  | "deleteEmbeddingBatch"
>;

export type EmbeddingSyncContext = Readonly<{
  graphId: string;
  nodeKind: string;
  nodeId: string;
  backend: EmbeddingSyncSource;
}>;

type EmbeddingProjectionDecision =
  | Readonly<{ kind: "upsert"; embedding: readonly number[] }>
  | Readonly<{ kind: "delete" }>
  | Readonly<{ kind: "ignore" }>;

/** The single owner for how stored embedding values affect projection state. */
function resolveEmbeddingProjectionDecision(
  value: unknown,
): EmbeddingProjectionDecision {
  if (isValidEmbeddingValue(value)) {
    return { kind: "upsert", embedding: value };
  }
  return value === undefined ? { kind: "delete" } : { kind: "ignore" };
}

// ============================================================
// Schema Introspection
// ============================================================

/**
 * Cache keyed by the Zod schema instance. Schemas are immutable at
 * runtime; the same reference recurs across every CRUD call.
 */
const embeddingFieldsCache = new WeakMap<
  z.ZodType,
  readonly EmbeddingFieldInfo[]
>();

/**
 * Extracts embedding field information from a Zod schema.
 * Returns all embedding fields found at the top level of an object schema.
 *
 * Thin per-schema-instance memoization over the canonical
 * {@link resolveEmbeddingFields}; the same schema reference recurs across
 * every CRUD call, so caching avoids re-walking the shape each time.
 */
export function getEmbeddingFields(
  schema: z.ZodType,
): readonly EmbeddingFieldInfo[] {
  const cached = embeddingFieldsCache.get(schema);
  if (cached) return cached;
  const fields = resolveEmbeddingFields(schema);
  embeddingFieldsCache.set(schema, fields);
  return fields;
}

/**
 * Whether a schema declares any embedding field. Callers decide this before
 * probing a backend's embedding members: on a lazily built transaction
 * backend the probe itself builds those members.
 */
export function schemaHasEmbeddingFields(schema: z.ZodType): boolean {
  return getEmbeddingFields(schema).length > 0;
}

// ============================================================
// Embedding Sync Operations
// ============================================================

/**
 * Resolves the present embedding sidecar for a fresh generated-id node.
 * Missing optional values are intentionally omitted because no row can exist
 * for a generated id before this insert. Caller-supplied ids use the regular
 * sync path, which retains its delete semantics for missing values.
 */
export function resolveNodeEmbeddingProjections(
  schema: z.ZodType,
  props: Record<string, unknown>,
): readonly NodeInsertProjection[] {
  return getEmbeddingFields(schema).flatMap(
    (field): readonly NodeInsertProjection[] => {
      const value = readOwnProperty(props, field.fieldPath);
      const decision = resolveEmbeddingProjectionDecision(value);
      return decision.kind === "upsert" ?
          [
            {
              kind: "embedding",
              fieldPath: field.fieldPath,
              embedding: decision.embedding,
              dimensions: field.dimensions,
              metric: field.metric,
              indexType: field.indexType,
            },
          ]
        : [];
    },
  );
}

/**
 * Resolves every embedding transition owed by a replacement postimage.
 * Unlike fresh generated-id insertion, an absent value is an explicit delete:
 * caller-id resurrection and updates may be replacing an older projection.
 */
export function resolveNodeEmbeddingProjectionTransitions(
  schema: z.ZodType,
  props: Record<string, unknown>,
  options?: Readonly<{ omitDeletes?: boolean }>,
): readonly AtomicNodeProjection[] {
  return getEmbeddingFields(schema).flatMap(
    (field): readonly AtomicNodeProjection[] => {
      const value = readOwnProperty(props, field.fieldPath);
      const common = {
        kind: "embedding" as const,
        fieldPath: field.fieldPath,
        dimensions: field.dimensions,
        metric: field.metric,
        indexType: field.indexType,
      };
      const decision = resolveEmbeddingProjectionDecision(value);
      if (decision.kind === "upsert") {
        return [
          {
            ...common,
            action: "upsert" as const,
            embedding: decision.embedding,
          },
        ];
      }
      return decision.kind === "delete" && options?.omitDeletes !== true ?
          [{ ...common, action: "delete" as const }]
        : [];
    },
  );
}

/**
 * Syncs embeddings after a node create or update operation.
 *
 * For each embedding field in the schema:
 * - If the props contain an embedding value, upsert it to the embeddings table
 * - If the props don't contain an embedding value (undefined), delete any existing embedding
 */
export async function syncEmbeddings(
  ctx: EmbeddingSyncContext,
  schema: z.ZodType,
  props: Record<string, unknown>,
): Promise<void> {
  const source = ctx.backend;

  if (!schemaHasEmbeddingFields(schema)) {
    return;
  }

  // Check if backend supports embedding operations
  if (
    !hasStatement(source, "upsertEmbedding") ||
    !hasStatement(source, "deleteEmbedding")
  ) {
    return;
  }

  for (const field of getEmbeddingFields(schema)) {
    const value = readOwnProperty(props, field.fieldPath);

    const decision = resolveEmbeddingProjectionDecision(value);
    if (decision.kind === "upsert") {
      // Upsert the embedding
      await dispatch(source, "upsertEmbedding", {
        graphId: ctx.graphId,
        nodeKind: ctx.nodeKind,
        nodeId: ctx.nodeId,
        fieldPath: field.fieldPath,
        embedding: decision.embedding,
        dimensions: field.dimensions,
        metric: field.metric,
        indexType: field.indexType,
      });
    } else if (decision.kind === "delete") {
      // Delete any existing embedding for this field
      await dispatch(source, "deleteEmbedding", {
        graphId: ctx.graphId,
        nodeKind: ctx.nodeKind,
        nodeId: ctx.nodeId,
        fieldPath: field.fieldPath,
        dimensions: field.dimensions,
        metric: field.metric,
        indexType: field.indexType,
      });
    }
    // If value is null or invalid, skip (validation should have caught this)
  }
}

/**
 * Syncs embeddings for a batch of same-kind node creates through one
 * `upsertEmbeddingBatch` per field (falling back to per-row
 * `upsertEmbedding` when the backend lacks the batch primitive). Mirrors
 * `syncEmbeddings` per row: present values upsert, `undefined` values
 * delete any existing embedding for the field.
 */
export async function syncEmbeddingsBatchForKind(
  args: Readonly<{
    graphId: string;
    nodeKind: string;
    backend: EmbeddingSyncSource;
  }>,
  schema: z.ZodType,
  items: readonly Readonly<{
    nodeId: string;
    props: Record<string, unknown>;
  }>[],
): Promise<void> {
  const { graphId, nodeKind, backend } = args;
  if (!schemaHasEmbeddingFields(schema)) {
    return;
  }

  if (
    !hasStatement(backend, "upsertEmbedding") ||
    !hasStatement(backend, "deleteEmbedding")
  ) {
    return;
  }

  for (const field of getEmbeddingFields(schema)) {
    const rows: { nodeId: string; embedding: readonly number[] }[] = [];
    const deletionIds: string[] = [];
    for (const item of items) {
      const value = readOwnProperty(item.props, field.fieldPath);
      const decision = resolveEmbeddingProjectionDecision(value);
      if (decision.kind === "upsert") {
        rows.push({ nodeId: item.nodeId, embedding: decision.embedding });
      } else if (decision.kind === "delete") {
        deletionIds.push(item.nodeId);
      }
    }

    if (rows.length > 0) {
      if (hasStatement(backend, "upsertEmbeddingBatch")) {
        await dispatch(backend, "upsertEmbeddingBatch", {
          graphId,
          nodeKind,
          fieldPath: field.fieldPath,
          dimensions: field.dimensions,
          metric: field.metric,
          indexType: field.indexType,
          rows,
        });
      } else {
        for (const row of rows) {
          await dispatch(backend, "upsertEmbedding", {
            graphId,
            nodeKind,
            nodeId: row.nodeId,
            fieldPath: field.fieldPath,
            embedding: row.embedding,
            dimensions: field.dimensions,
            metric: field.metric,
            indexType: field.indexType,
          });
        }
      }
    }

    await deleteFieldEmbeddings(backend, graphId, nodeKind, field, deletionIds);
  }
}

/**
 * Deletes one embedding field's rows for a set of one kind's nodes: one
 * `deleteEmbeddingBatch` (which chunks on the bind budget) when the backend
 * has it, else one `deleteEmbedding` per node. The one owner of that choice
 * for the batch sync above and the batch hard delete below.
 */
async function deleteFieldEmbeddings(
  backend: EmbeddingSyncSource,
  graphId: string,
  nodeKind: string,
  field: ReturnType<typeof getEmbeddingFields>[number],
  nodeIds: readonly string[],
): Promise<void> {
  const slot = {
    graphId,
    nodeKind,
    fieldPath: field.fieldPath,
    dimensions: field.dimensions,
    metric: field.metric,
    indexType: field.indexType,
  };
  // The same gate `deleteNodeEmbeddings` applies: no embedding support, no
  // embedding rows to delete.
  if (!hasStatement(backend, "deleteEmbedding") || nodeIds.length === 0) return;
  if (hasStatement(backend, "deleteEmbeddingBatch")) {
    await dispatch(backend, "deleteEmbeddingBatch", { ...slot, nodeIds });
    return;
  }
  for (const nodeId of nodeIds) {
    await dispatch(backend, "deleteEmbedding", { ...slot, nodeId });
  }
}

/**
 * Deletes a node's embeddings for the embedding fields its kind CURRENTLY
 * declares. A field dropped from the schema after the node was written is
 * intentionally NOT swept here — its entire per-field table is reclaimed
 * wholesale by `store.materializeRemovals()` (the deferred-cleanup verb), which
 * also covers live (never-deleted) nodes' rows. So a hard/soft delete can leave
 * a transient orphan row in a removed field's table until the next reclaim pass;
 * that is the deferred-cleanup design, not a leak.
 */
export async function deleteNodeEmbeddings(
  ctx: EmbeddingSyncContext,
  schema: z.ZodType,
): Promise<void> {
  const source = ctx.backend;

  if (!schemaHasEmbeddingFields(schema)) {
    return;
  }

  // Check if backend supports embedding operations
  if (!hasStatement(source, "deleteEmbedding")) {
    return;
  }

  for (const field of getEmbeddingFields(schema)) {
    await dispatch(source, "deleteEmbedding", {
      graphId: ctx.graphId,
      nodeKind: ctx.nodeKind,
      nodeId: ctx.nodeId,
      fieldPath: field.fieldPath,
      dimensions: field.dimensions,
      metric: field.metric,
      indexType: field.indexType,
    });
  }
}

/**
 * {@link deleteNodeEmbeddings} for many nodes of one kind: one
 * `deleteEmbeddingBatch` per embedding field (which chunks on the bind budget)
 * instead of one `deleteEmbedding` per node and field, falling back to the
 * per-node member when the backend has no batch member. Same gate and same
 * field set as the single form.
 */
export async function deleteNodeEmbeddingsBatch(
  ctx: Readonly<{
    graphId: string;
    nodeKind: string;
    backend: EmbeddingSyncSource;
  }>,
  schema: z.ZodType,
  nodeIds: readonly string[],
): Promise<void> {
  for (const field of getEmbeddingFields(schema)) {
    await deleteFieldEmbeddings(
      ctx.backend,
      ctx.graphId,
      ctx.nodeKind,
      field,
      nodeIds,
    );
  }
}

// ============================================================
// Validation Helpers
// ============================================================

/**
 * Checks if a value is a valid embedding (array of numbers).
 */
function isValidEmbeddingValue(value: unknown): value is readonly number[] {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((n) => typeof n === "number" && Number.isFinite(n));
}
