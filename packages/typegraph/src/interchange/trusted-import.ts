import { assertEdgeMatchIdentityBackendSupport } from "../backend/edge-match-identity";
import { serializedStreamRefusal } from "../backend/serialized-stream-refusal";
import {
  dispatch,
  hasStatement,
  type Operation,
  operationFacts,
} from "../backend/statements";
import { snapshotExportContention } from "../backend/transaction-resource";
import type {
  InsertEdgeParams,
  InsertNodeParams,
  TrustedImportOptions,
  TrustedImportSession,
} from "../backend/types";
import type { GraphDef } from "../core/define-graph";
import { resolveGraphVectorSlots } from "../core/embedding";
import { objectSchemaShape } from "../core/kind-schema";
import { getSearchableFields } from "../core/searchable";
import type { EdgeRegistration } from "../core/types";
import { TrustedImportError } from "../errors";
import {
  fieldTypeHoldsDate,
  findUnstorableDateValue,
} from "../query/field-type-info";
import {
  type FieldTypeInfo,
  schemaIntrospectorFor,
} from "../query/schema-introspector";
import { acyclicEdgeKinds } from "../store/acyclicity";
import { edgeCardinalityAxisReferences } from "../store/claims/edge-claims";
import { resolveEdgeMatchIdentityStorage } from "../store/edge-match-key";
import {
  anotherCopyInterchange,
  storeBackend,
  storeCaptureEnabled,
} from "../store/runtime-port";
import { withRootWrite } from "../store/statements";
import type { Store } from "../store/store-types";
import {
  CANONICAL_DATE_OPERAND_EXPECTATION,
  describeDateOperand,
  isInvertedValidityWindow,
  isPortableTimestamp,
} from "../utils/date";
import { readOwnProperty } from "../utils/object";
import {
  type PropsDateValue,
  renderStoredValue,
  type StoredRendering,
} from "../utils/stored-rendering";
import { withImportStreamLease } from "./import";
import { exportStreamBackend } from "./stream-source";
import type {
  GraphData,
  GraphInterchangeChunk,
  InterchangeEdge,
  InterchangeNode,
} from "./types";

/** Counts committed by a trusted initial import. */
export type TrustedImportResult = Readonly<{
  nodes: number;
  edges: number;
}>;

function rejectUnsupportedStoreFeatures<G extends GraphDef>(
  store: Store<G>,
): void {
  const backend = storeBackend(store);
  for (const [kind, registration] of Object.entries(store.graph.edges)) {
    assertEdgeMatchIdentityBackendSupport(
      registration.matchIdentity,
      backend.capabilities,
      kind,
    );
  }
  // Composition first, ahead of the cardinality refusal below. Every
  // composition edge kind must declare a part-side cardinality, so the
  // cardinality check would otherwise always answer for it — with a reason a
  // caller cannot branch on as composition, and advice (declare the kind
  // unconstrained) the ontology refuses.
  const compositionKinds = store.registry.compositionEdgeKinds();
  if (compositionKinds.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not enforce composition (`partOf`/`hasPart`): it writes no composition claim row and does not check the acyclicity relation, so a graph loaded this way can carry a part with two live wholes, or a part/whole cycle. store.verifyConstraintFences() reports either afterward.",
      "composition_unsupported",
      { graphId: store.graphId, edgeKinds: [...compositionKinds] },
      {
        suggestion:
          'Use importGraphStream(), or importGraph() when a pair declares `existence: "required"`; both maintain the composition claim and its acyclicity check.',
      },
    );
  }
  // Trusted import maintains no edge claim: `trustedImportGraphStream` writes
  // through `session.insertEdges` beneath the claim path entirely, so a
  // declared axis — source OR target — would be accepted here and written
  // unfenced. One reason for both directions: the restriction is "this path
  // maintains no claims", which is direction-blind.
  const constrainedEdgeKinds = Object.entries(store.graph.edges)
    .filter(
      ([, registration]) =>
        edgeCardinalityAxisReferences(registration).length > 0,
    )
    .map(([kind]) => kind);
  if (constrainedEdgeKinds.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not maintain edge cardinality claims.",
      "cardinality_unsupported",
      { graphId: store.graphId, edgeKinds: constrainedEdgeKinds },
      {
        suggestion:
          'Use importGraph(), or declare the edge kind(s) unconstrained ("many" on both axes) and enforce the limit in application code.',
      },
    );
  }
  if (storeCaptureEnabled(store)) {
    // Trusted import writes rows directly, bypassing the node/edge-
    // operations layer that TypeGraph's own capture uses to populate the
    // recorded relations — a check against `storeCaptureEnabled`, not the
    // public `historyEnabled` getter, so an engine-native `history: true`
    // store (whose engine versions every write to the live table itself,
    // regardless of which code path produced it) is unaffected.
    throw new TrustedImportError(
      "Trusted import does not support recorded-time history capture.",
      "history_unsupported",
      { graphId: store.graphId },
    );
  }
  if (store.revisionTrackingEnabled) {
    throw new TrustedImportError(
      "Trusted import does not support revision tracking.",
      "revision_tracking_unsupported",
      { graphId: store.graphId },
    );
  }
  if (store.graph.identity !== undefined) {
    throw new TrustedImportError(
      "Trusted import does not maintain Operational Identity assertions or closure.",
      "identity_unsupported",
      { graphId: store.graphId },
    );
  }

  const uniqueKinds = Object.values(store.graph.nodes)
    .filter((registration) => (registration.unique?.length ?? 0) > 0)
    .map((registration) => registration.type.kind);
  if (uniqueKinds.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not maintain node uniqueness sidecars.",
      "uniqueness_unsupported",
      { graphId: store.graphId, nodeKinds: uniqueKinds },
    );
  }

  // No composition kind reaches here (refused above), so every acyclic edge
  // kind left is one declared `acyclic: true`.
  const acyclicKinds = acyclicEdgeKinds(store.graph, store.registry);
  if (acyclicKinds.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not enforce edge acyclicity: it holds one transaction for the whole stream, validates nothing by contract, and has no per-row point to probe the relation at.",
      "acyclicity_unsupported",
      { graphId: store.graphId, edgeKinds: acyclicKinds },
    );
  }

  const searchableKinds = Object.values(store.graph.nodes)
    .filter(
      (registration) =>
        getSearchableFields(registration.type.schema).length > 0,
    )
    .map((registration) => registration.type.kind);
  if (searchableKinds.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not maintain fulltext sidecars.",
      "fulltext_unsupported",
      { graphId: store.graphId, nodeKinds: searchableKinds },
    );
  }

  const vectorSlots = resolveGraphVectorSlots(store.graph);
  if (vectorSlots.length > 0) {
    throw new TrustedImportError(
      "Trusted import does not maintain vector sidecars.",
      "vector_unsupported",
      {
        graphId: store.graphId,
        fields: vectorSlots.map((slot) => `${slot.nodeKind}.${slot.fieldPath}`),
      },
    );
  }
}

function invalidStream(message: string): TrustedImportError {
  return new TrustedImportError(message, "invalid_stream");
}

/** The stated validity window of a streamed node or edge. */
type StatedValidityWindow = Readonly<{
  validFrom?: string | null | undefined;
  validTo?: string | undefined;
}>;

type ValidityWindowField = "validFrom" | "validTo";

/** A stated window field that is not canonical, with the offending value. */
type NonCanonicalWindow = Readonly<{
  field: ValidityWindowField;
  value: string;
}>;

/**
 * The first window field of `entity` stating a timestamp that is not canonical
 * fixed-width UTC ISO 8601 — with the offending value — or `undefined` when
 * every stated one is canonical.
 *
 * A trusted stream is never re-parsed, so this is the only place its timestamps
 * are held to the format the rest of the system assumes. It is deliberately
 * format-ONLY — the same {@link isPortableTimestamp} decision the untrusted
 * path's schema and the store's own write validation make, and nothing more —
 * because a non-canonical instant is not merely ugly: every temporal filter
 * compares these values AS TEXT against an `asOf` coordinate, so a variable-width
 * one (`...:00.1Z`, an offset, date-only) mis-sorts and silently includes or
 * excludes the wrong rows once stored, and it would mis-decide the negative-width
 * check below on the way in. Two field tests per row costs about a microsecond
 * against the ~4µs an in-memory SQLite row already costs — the price of the
 * stream's ordering claims meaning anything.
 *
 * An absent field states nothing, and a `null` validFrom is a confirmed
 * open-left window (see {@link nodeParams}) — neither is a timestamp to check.
 */
function nonCanonicalWindowOf(
  entity: StatedValidityWindow,
): NonCanonicalWindow | undefined {
  const { validFrom, validTo } = entity;
  if (typeof validFrom === "string" && !isPortableTimestamp(validFrom)) {
    return { field: "validFrom", value: validFrom };
  }
  if (typeof validTo === "string" && !isPortableTimestamp(validTo)) {
    return { field: "validTo", value: validTo };
  }
  return undefined;
}

/**
 * The first entity in `entities` stating a non-canonical window timestamp, with
 * the offending field and value. Allocates only on the failing path, so a clean
 * chunk pays one predicate per stated timestamp and nothing else.
 */
function findNonCanonicalWindow<Entity extends StatedValidityWindow>(
  entities: readonly Entity[],
): (NonCanonicalWindow & Readonly<{ entity: Entity }>) | undefined {
  for (const entity of entities) {
    const nonCanonical = nonCanonicalWindowOf(entity);
    if (nonCanonical !== undefined) return { entity, ...nonCanonical };
  }
  return undefined;
}

/** The refusal message for a non-canonical window timestamp on `subject`. */
function nonCanonicalWindowMessage(
  subject: string,
  field: ValidityWindowField,
  value: string,
): string {
  return (
    `Non-canonical ${field} in trusted import: ${subject} states "${value}". ` +
    `Expected canonical fixed-width UTC ISO 8601 (YYYY-MM-DDTHH:mm:ss.sssZ) in the years 0001 to 9999, ` +
    `which is what makes a stored timestamp sort chronologically against an asOf ` +
    `coordinate. Convert with new Date(value).toISOString().`
  );
}

/**
 * An entity whose stated window has negative width. Trusted import writes
 * straight to SQL and skips schema validation for throughput, but a row that
 * stopped being true before it started is a stream SHAPE fault rather than a
 * policy check: it is unobservable at every `asOf` coordinate, and no later
 * write repairs it. `null` validFrom is a confirmed open-left window, so there
 * is no lower bound to invert against; zero width is legal (see
 * {@link isInvertedValidityWindow}).
 *
 * Only ever reached for a chunk whose timestamps {@link findNonCanonicalWindow}
 * has already accepted, which is what makes the lexicographic compare inside a
 * chronological one.
 */
function hasInvertedWindow(entity: StatedValidityWindow): boolean {
  return isInvertedValidityWindow(
    entity.validFrom ?? undefined,
    entity.validTo,
  );
}

/** The date-bearing properties of one kind, with the schema type of each. */
type DatedFields = readonly (readonly [string, FieldTypeInfo])[];

/** A streamed node or edge, as its date properties are checked. */
type StreamedEntity = Readonly<{
  kind: string;
  id: string;
  properties: Readonly<Record<string, unknown>>;
}>;

/**
 * The date-bearing properties of each streamed kind, resolved once per kind
 * from its schema through the query compiler's own field typing — the typing
 * that decides where PostgreSQL casts a stored value to `timestamptz`. A kind
 * with none costs one map read per row.
 */
function datedFieldResolver<G extends GraphDef>(
  store: Store<G>,
  entity: "node" | "edge",
): (kind: string) => DatedFields {
  const introspector = schemaIntrospectorFor(store.registry);
  const cache = new Map<string, DatedFields>();
  return (kind) => {
    const cached = cache.get(kind);
    if (cached !== undefined) return cached;
    const registration =
      entity === "node" ? store.graph.nodes[kind] : store.graph.edges[kind];
    const shape =
      registration === undefined ? undefined : (
        objectSchemaShape(registration.type.schema)
      );
    const fieldNames = shape === undefined ? [] : Object.keys(shape);
    const dated = fieldNames.flatMap((fieldName) => {
      const info =
        entity === "node" ?
          introspector.getFieldTypeInfo(kind, fieldName)
        : introspector.getEdgeFieldTypeInfo(kind, fieldName);
      return info !== undefined && fieldTypeHoldsDate(info) ?
          [[fieldName, info] as const]
        : [];
    });
    cache.set(kind, dated);
    return dated;
  };
}

/**
 * The first streamed entity holding a value at a date-typed property that no
 * backend stores as a date — anything but a canonical UTC instant in the years
 * 0001 to 9999 (`findUnstorableDateValue`, the decision every store write makes
 * on a `Date`). Trusted import writes props verbatim and skips schema
 * validation, so this is the only place its date properties are checked: a
 * year-0000 instant made every later date predicate, ordering or typed read of
 * the property fail on PostgreSQL, and a short or zoned form compared with a
 * cutoff differently on SQLite (as text) and PostgreSQL (as an instant). A
 * `Date` at any other position is refused when no backend can store it, by
 * the decision of the stored rendering the import writes (`rendering`), as
 * every store write refuses it.
 */
function findUnstorableDateProperty<Entity extends StreamedEntity>(
  entities: readonly RenderedEntity<Entity>[],
  datedFields: (kind: string) => DatedFields,
): (PropsDateValue & Readonly<{ entity: Entity }>) | undefined {
  for (const { entity, rendering } of entities) {
    // Both checks read the rendering the import writes, never the entity's
    // properties again: a getter is the caller's code and could answer the
    // check a value other than the one written. A `Date` no backend can store
    // is the rendering's own decision, as every store write refuses it (an
    // invalid one would otherwise be stored as `null`).
    const unstorable = rendering.unstorableDate;
    if (unstorable !== undefined) return { entity, ...unstorable };
    const props = renderedProps({ entity, rendering });
    for (const [fieldName, info] of datedFields(entity.kind)) {
      const found = findUnstorableDateValue(
        readOwnProperty(props, fieldName),
        info,
        fieldName,
      );
      if (found !== undefined) return { entity, ...found };
    }
  }
  return undefined;
}

/** The refusal message for an unstorable date property on `subject`. */
function unstorableDatePropertyMessage(
  subject: string,
  found: PropsDateValue,
): string {
  return (
    `Invalid date property in trusted import: ${subject} states ${describeDateOperand(found.value)} at "${found.path}". ` +
    `Expected ${CANONICAL_DATE_OPERAND_EXPECTATION}, the only form every backend stores and compares as a date. ` +
    `Convert with new Date(value).toISOString().`
  );
}

/**
 * A streamed entity with its props' stored rendering (`renderStoredValue`):
 * trusted import skips the store's validation, which renders every other
 * write's props, so it renders each entity's props itself, once, and both
 * refuses an unstorable `Date` and writes from that one rendering. The
 * backend serialises the rendering as given, so no `Date` in a document is
 * serialised through a method of its own.
 */
type RenderedEntity<Entity extends StreamedEntity> = Readonly<{
  entity: Entity;
  rendering: StoredRendering;
}>;

function renderEntities<Entity extends StreamedEntity>(
  entities: readonly Entity[],
): readonly RenderedEntity<Entity>[] {
  return entities.map((entity) => ({
    entity,
    rendering: renderStoredValue(entity.properties),
  }));
}

/** The stored rendering of an entity's props, as {@link renderEntities} took it. */
function renderedProps(
  rendered: RenderedEntity<StreamedEntity>,
): Record<string, unknown> {
  return rendered.rendering.value as Record<string, unknown>;
}

function nodeParams(
  graphId: string,
  rendered: RenderedEntity<InterchangeNode>,
): InsertNodeParams {
  const node = rendered.entity;
  return {
    graphId,
    kind: node.kind,
    id: node.id,
    props: renderedProps(rendered),
    ...(node.validFrom === undefined ? {} : { validFrom: node.validFrom }),
    ...(node.validTo === undefined ? {} : { validTo: node.validTo }),
  };
}

function edgeParams(
  graphId: string,
  rendered: RenderedEntity<InterchangeEdge>,
  registration: EdgeRegistration,
): InsertEdgeParams {
  const edge = rendered.entity;
  const props = renderedProps(rendered);
  const matchIdentity = resolveEdgeMatchIdentityStorage(
    registration.matchIdentity,
    {
      fromKind: edge.from.kind,
      fromId: edge.from.id,
      toKind: edge.to.kind,
      toId: edge.to.id,
      props,
    },
    { graphId, edgeKind: edge.kind },
  );
  return {
    graphId,
    id: edge.id,
    kind: edge.kind,
    fromKind: edge.from.kind,
    fromId: edge.from.id,
    toKind: edge.to.kind,
    toId: edge.to.id,
    props,
    ...(matchIdentity === undefined ? {} : { matchIdentity }),
    ...(edge.validFrom === undefined ? {} : { validFrom: edge.validFrom }),
    ...(edge.validTo === undefined ? {} : { validTo: edge.validTo }),
  };
}

async function consumeTrustedChunks<G extends GraphDef>(
  store: Store<G>,
  session: TrustedImportSession,
  chunks:
    AsyncIterable<GraphInterchangeChunk> | Iterable<GraphInterchangeChunk>,
): Promise<TrustedImportResult> {
  const nodeKinds = new Set(
    Object.values(store.graph.nodes).map(
      (registration) => registration.type.kind,
    ),
  );
  const edgeKinds = new Set(
    Object.values(store.graph.edges).map(
      (registration) => registration.type.kind,
    ),
  );
  const nodeDatedFields = datedFieldResolver(store, "node");
  const edgeDatedFields = datedFieldResolver(store, "edge");
  let receivedHeader = false;
  let receivedEdges = false;
  let nodeCount = 0;
  let edgeCount = 0;

  for await (const chunk of chunks) {
    switch (chunk.type) {
      case "header": {
        if (receivedHeader) {
          throw invalidStream(
            "Trusted graph interchange stream emitted more than one header.",
          );
        }
        if (chunk.header.identity !== undefined) {
          throw invalidStream(
            "Trusted graph interchange import does not support identity data. " +
              "Use importGraphStream() for an identity export.",
          );
        }
        receivedHeader = true;
        break;
      }
      case "nodes": {
        if (!receivedHeader) {
          throw invalidStream(
            "Trusted graph interchange stream must start with a header.",
          );
        }
        if (receivedEdges) {
          throw invalidStream(
            "Trusted graph interchange stream cannot emit nodes after edges.",
          );
        }
        const unknownKind = chunk.nodes.find(
          (node) => !nodeKinds.has(node.kind),
        )?.kind;
        if (unknownKind !== undefined) {
          throw invalidStream(
            `Unknown node kind in trusted import: ${unknownKind}`,
          );
        }
        const nonCanonicalNode = findNonCanonicalWindow(chunk.nodes);
        if (nonCanonicalNode !== undefined) {
          const { entity, field, value } = nonCanonicalNode;
          throw invalidStream(
            nonCanonicalWindowMessage(
              `${entity.kind} "${entity.id}"`,
              field,
              value,
            ),
          );
        }
        const renderedNodes = renderEntities(chunk.nodes);
        const unstorableNode = findUnstorableDateProperty(
          renderedNodes,
          nodeDatedFields,
        );
        if (unstorableNode !== undefined) {
          throw invalidStream(
            unstorableDatePropertyMessage(
              `${unstorableNode.entity.kind} "${unstorableNode.entity.id}"`,
              unstorableNode,
            ),
          );
        }
        const invertedNode = chunk.nodes.find((node) =>
          hasInvertedWindow(node),
        );
        if (invertedNode !== undefined) {
          throw invalidStream(
            `Inverted validity window in trusted import: ${invertedNode.kind} "${invertedNode.id}" ends at ` +
              `"${String(invertedNode.validTo)}", before its validFrom "${String(invertedNode.validFrom)}".`,
          );
        }
        await session.insertNodes(
          renderedNodes.map((node) => nodeParams(store.graphId, node)),
        );
        nodeCount += chunk.nodes.length;
        break;
      }
      case "edges": {
        if (!receivedHeader) {
          throw invalidStream(
            "Trusted graph interchange stream must start with a header.",
          );
        }
        receivedEdges = true;
        const invalidEdge = chunk.edges.find(
          (edge) =>
            !edgeKinds.has(edge.kind) ||
            !nodeKinds.has(edge.from.kind) ||
            !nodeKinds.has(edge.to.kind),
        );
        if (invalidEdge !== undefined) {
          throw invalidStream(
            `Unknown edge or endpoint kind in trusted import: ${invalidEdge.kind}`,
          );
        }
        const nonCanonicalEdge = findNonCanonicalWindow(chunk.edges);
        if (nonCanonicalEdge !== undefined) {
          const { entity, field, value } = nonCanonicalEdge;
          throw invalidStream(
            nonCanonicalWindowMessage(
              `${entity.kind} edge "${entity.id}"`,
              field,
              value,
            ),
          );
        }
        const renderedEdges = renderEntities(chunk.edges);
        const unstorableEdge = findUnstorableDateProperty(
          renderedEdges,
          edgeDatedFields,
        );
        if (unstorableEdge !== undefined) {
          throw invalidStream(
            unstorableDatePropertyMessage(
              `${unstorableEdge.entity.kind} edge "${unstorableEdge.entity.id}"`,
              unstorableEdge,
            ),
          );
        }
        const invertedEdge = chunk.edges.find((edge) =>
          hasInvertedWindow(edge),
        );
        if (invertedEdge !== undefined) {
          throw invalidStream(
            `Inverted validity window in trusted import: ${invertedEdge.kind} edge "${invertedEdge.id}" ends at ` +
              `"${String(invertedEdge.validTo)}", before its validFrom "${String(invertedEdge.validFrom)}".`,
          );
        }
        await session.insertEdges(
          renderedEdges.map((edge) =>
            edgeParams(
              store.graphId,
              edge,
              store.graph.edges[edge.entity.kind] as EdgeRegistration,
            ),
          ),
        );
        edgeCount += chunk.edges.length;
        break;
      }
      case "identity": {
        // The trusted session writes only the node and edge relations, so it
        // has no way to persist assertions or materialize the derived closure.
        // Refuse rather than drop identity truth from an identity-enabled
        // export: `importGraph` / `importGraphStream` carry it correctly.
        throw invalidStream(
          "Trusted graph interchange import does not support identity assertions. " +
            "Use importGraphStream() for an export that carries identity truth.",
        );
      }
      case "identity-transitions": {
        // Same refusal as "identity" above, and unreachable in practice: the
        // header check earlier in this loop already refuses a stream whose
        // header declares `identity` at all, and archival export never emits
        // this chunk type without one.
        throw invalidStream(
          "Trusted graph interchange import does not support identity transitions. " +
            "Use importGraphStream() for an archival export that carries identity history.",
        );
      }
    }
  }

  if (!receivedHeader) {
    throw invalidStream(
      "Trusted graph interchange stream ended before emitting a header.",
    );
  }
  return { nodes: nodeCount, edges: edgeCount };
}

/**
 * Atomically imports a header-first stream into a fresh, dedicated database.
 *
 * This is an intentionally trusted path. It checks stream ordering and kind
 * names, but it does not validate properties, references, cardinality,
 * composition, or conflicts. The caller must guarantee those invariants. Use
 * {@link importGraphStream} for untrusted data.
 *
 * Trusted of the DATA, not of the connection: this holds ONE write transaction
 * open for the entire stream, which makes it a long-lived import holder exactly
 * like {@link importGraphStream}, and it is guarded the same way — the source
 * stream's own backend is checked against the target before the first chunk, and
 * the target connection's exclusive stream lease is held for the whole import.
 * `trustedImportGraphStream(target, exportGraphStream(source))` over one
 * serialized connection is therefore refused with the shared typed
 * {@link ConfigurationError} (codes and `details.heldBy` / `details.requested`
 * as documented on `importGraphStream`) rather than reaching the driver as a
 * nested BEGIN.
 */
export async function trustedImportGraphStream<G extends GraphDef>(
  store: Store<G>,
  chunks:
    AsyncIterable<GraphInterchangeChunk> | Iterable<GraphInterchangeChunk>,
): Promise<TrustedImportResult> {
  // A Store another copy of TypeGraph built is imported into by that copy:
  // the write session and the connection lease are its own.
  const owningCopy = anotherCopyInterchange(store);
  if (owningCopy !== undefined) {
    return owningCopy.trustedImportGraphStream(chunks);
  }
  rejectUnsupportedStoreFeatures(store);
  return withRootWrite(store, (operation) =>
    trustedImportOn(store, operation, chunks),
  );
}

async function trustedImportOn<G extends GraphDef>(
  store: Store<G>,
  operation: Operation,
  chunks:
    AsyncIterable<GraphInterchangeChunk> | Iterable<GraphInterchangeChunk>,
): Promise<TrustedImportResult> {
  if (!hasStatement(operation, "trustedImport")) {
    throw new TrustedImportError(
      `The ${operationFacts(operation).dialect} backend does not support trusted import.`,
      "backend_unsupported",
      { dialect: operationFacts(operation).dialect },
    );
  }
  // The same pre-flight `importGraphStream` runs, through the same owner of
  // "would this export hold the connection that write needs": a synchronous
  // iterable was materialized by its producer and holds nothing, so only an
  // async stream can name a source backend.
  const sourceBackend =
    Symbol.asyncIterator in chunks ? exportStreamBackend(chunks) : undefined;
  const contention =
    sourceBackend === undefined ? undefined : (
      snapshotExportContention(sourceBackend, storeBackend(store))
    );
  if (contention !== undefined) {
    throw serializedStreamRefusal({
      graphId: store.graphId,
      requested: "import-stream",
      heldBy: "export-snapshot",
      detector: contention,
    });
  }
  const schemaVersion = store.introspect().schemaVersion;
  const options: TrustedImportOptions | undefined =
    schemaVersion === undefined ? undefined : (
      {
        schemaWrite: {
          graphId: store.graphId,
          expectedVersion: schemaVersion,
        },
      }
    );
  return withImportStreamLease(store, () =>
    dispatch(
      operation,
      "trustedImport",
      (session) => consumeTrustedChunks(store, session, chunks),
      options,
    ),
  );
}

function* graphDataChunks(data: GraphData): Iterable<GraphInterchangeChunk> {
  const { nodes, edges, identity, ...header } = data;
  yield {
    type: "header",
    header:
      identity === undefined ? header : (
        {
          ...header,
          identity: { profile: identity.profile, mode: identity.mode },
        }
      ),
  };
  yield { type: "nodes", nodes };
  yield { type: "edges", edges };
  if (identity !== undefined) {
    yield { type: "identity", assertions: identity.assertions };
  }
}

/** In-memory convenience wrapper around {@link trustedImportGraphStream}. */
export async function trustedImportGraph<G extends GraphDef>(
  store: Store<G>,
  data: GraphData,
): Promise<TrustedImportResult> {
  return trustedImportGraphStream(store, graphDataChunks(data));
}
