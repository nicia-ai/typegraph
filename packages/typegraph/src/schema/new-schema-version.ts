/** Shared semantic preparation for managed and adopted schema-version writes. */
import type { GraphDef } from "../core/define-graph";
import { buildKindRegistry } from "../registry";
import { assertGraphUniquenessScopesCompatible } from "../store/claims/uniqueness-scope-conflict";
import {
  computeSchemaHash,
  serializeSchema,
  serializeSchemaPreservingUnknownFields,
} from "./serializer";
import type { SchemaHash, SerializedSchema } from "./types";

export type PreparedSchemaVersion = Readonly<{
  version: number;
  schemaDocument: SerializedSchema;
  schemaHash: SchemaHash;
}>;

export async function prepareNewSchemaVersion<G extends GraphDef>(
  graph: G,
  currentVersion: number,
  previous: SerializedSchema | undefined,
): Promise<PreparedSchemaVersion> {
  // Reject invalid graph relations, and same-named unique constraints whose
  // scopes would make their enforcement depend on insertion order, before a
  // schema row can be written.
  assertGraphUniquenessScopesCompatible(graph, buildKindRegistry(graph));
  const version = currentVersion + 1;
  const schemaDocument =
    previous === undefined ?
      serializeSchema(graph, version)
    : serializeSchemaPreservingUnknownFields(graph, version, previous);
  const schemaHash = await computeSchemaHash(schemaDocument);
  return { version, schemaDocument, schemaHash };
}
