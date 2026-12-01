import { z } from "zod";

import { ValidationError } from "../errors";
import { canonicalEqual } from "../schema/canonical";
import { compareStrings } from "../utils/compare";
import { validityWindowsDiffer } from "../utils/date";
import {
  type GraphData,
  type InterchangeEdge,
  InterchangeEdgeSchema,
  type InterchangeNode,
  InterchangeNodeSchema,
} from "./types";

/** Options for comparing two interchange snapshots. */
export type DiffGraphsOptions = Readonly<{
  /** Whether to ignore entity-level metadata when deciding what changed. Defaults to true. */
  ignoreMeta?: boolean;
}>;

const DiffGraphsOptionsSchema = z.object({
  ignoreMeta: z.boolean().default(true),
});

const EntityChangesSchema = z.object({
  properties: z.boolean(),
  validity: z.boolean(),
  meta: z.boolean(),
});

const EdgeChangesSchema = EntityChangesSchema.extend({
  endpoints: z.boolean(),
});

/** Structural changes between two interchange snapshots. */
export const GraphDiffSchema = z.object({
  nodes: z.object({
    added: z.array(InterchangeNodeSchema),
    removed: z.array(InterchangeNodeSchema),
    modified: z.array(
      z.object({
        before: InterchangeNodeSchema,
        after: InterchangeNodeSchema,
        changes: EntityChangesSchema,
      }),
    ),
  }),
  edges: z.object({
    added: z.array(InterchangeEdgeSchema),
    removed: z.array(InterchangeEdgeSchema),
    modified: z.array(
      z.object({
        before: InterchangeEdgeSchema,
        after: InterchangeEdgeSchema,
        changes: EdgeChangesSchema,
      }),
    ),
  }),
});

/** The node and edge changes returned by {@link diffGraphs}. */
export type GraphDiff = z.infer<typeof GraphDiffSchema>;

type InterchangeEntity = InterchangeNode | InterchangeEdge;
type EntityChanges = z.infer<typeof EntityChangesSchema>;
type EdgeChanges = z.infer<typeof EdgeChangesSchema>;

function entityKey(entity: InterchangeEntity): string {
  return JSON.stringify([entity.kind, entity.id]);
}

function compareEntities(
  left: InterchangeEntity,
  right: InterchangeEntity,
): number {
  return (
    compareStrings(left.kind, right.kind) || compareStrings(left.id, right.id)
  );
}

function indexEntities<Entity extends InterchangeEntity>(
  entities: readonly Entity[],
  snapshot: "base" | "head",
  section: "nodes" | "edges",
): ReadonlyMap<string, Entity> {
  const index = new Map<string, Entity>();

  for (const [position, entity] of entities.entries()) {
    const key = entityKey(entity);
    if (index.has(key)) {
      const message = `Duplicate (kind, id) pair ${key} in ${snapshot}.${section}`;
      throw new ValidationError(message, {
        entityType: section === "nodes" ? "node" : "edge",
        kind: entity.kind,
        id: entity.id,
        issues: [{ path: `${snapshot}.${section}.${position}`, message }],
      });
    }
    index.set(key, entity);
  }

  return index;
}

function compareEntityChanges(
  before: InterchangeEntity,
  after: InterchangeEntity,
  ignoreMeta: boolean,
): EntityChanges {
  return {
    properties: !canonicalEqual(before.properties, after.properties),
    validity: validityWindowsDiffer(before, after),
    meta: !ignoreMeta && !canonicalEqual(before.meta, after.meta),
  };
}

function compareEdgeChanges(
  before: InterchangeEdge,
  after: InterchangeEdge,
  ignoreMeta: boolean,
): EdgeChanges {
  return {
    ...compareEntityChanges(before, after, ignoreMeta),
    endpoints:
      !canonicalEqual(before.from, after.from) ||
      !canonicalEqual(before.to, after.to),
  };
}

function diffEntities<
  Entity extends InterchangeEntity,
  Changes extends EntityChanges,
>(
  base: readonly Entity[],
  head: readonly Entity[],
  section: "nodes" | "edges",
  compareChanges: (before: Entity, after: Entity) => Changes,
) {
  const baseByKey = indexEntities(base, "base", section);
  const headByKey = indexEntities(head, "head", section);
  const added: Entity[] = [];
  const removed: Entity[] = [];
  const modified: { before: Entity; after: Entity; changes: Changes }[] = [];

  for (const [key, after] of headByKey) {
    const before = baseByKey.get(key);
    if (before === undefined) {
      added.push(after);
      continue;
    }

    const changes = compareChanges(before, after);
    if (Object.values(changes).includes(true)) {
      modified.push({ before, after, changes });
    }
  }

  for (const [key, before] of baseByKey) {
    if (!headByKey.has(key)) removed.push(before);
  }

  return {
    added: added.toSorted((left, right) => compareEntities(left, right)),
    removed: removed.toSorted((left, right) => compareEntities(left, right)),
    modified: modified.toSorted((left, right) =>
      compareEntities(left.after, right.after),
    ),
  };
}

/**
 * Compares the nodes and edges of two parsed interchange snapshots by (kind, id).
 * Each result list is ordered by kind, then id, using code-unit order.
 *
 * Property equality uses canonical JSON: object key order is ignored, and array
 * order is significant. Validity bounds and edge endpoints are always compared.
 * The document envelope and identity ledger are outside this entity comparison.
 *
 * Returned records are the supplied records. The function does not mutate its
 * inputs. It throws {@link ValidationError} for duplicate keys in either
 * snapshot's node or edge list because their correspondence is ambiguous.
 */
export function diffGraphs(
  base: GraphData,
  head: GraphData,
  options: DiffGraphsOptions = {},
): GraphDiff {
  const { ignoreMeta } = DiffGraphsOptionsSchema.parse(options);
  return {
    nodes: diffEntities(base.nodes, head.nodes, "nodes", (before, after) =>
      compareEntityChanges(before, after, ignoreMeta),
    ),
    edges: diffEntities(base.edges, head.edges, "edges", (before, after) =>
      compareEdgeChanges(before, after, ignoreMeta),
    ),
  };
}
