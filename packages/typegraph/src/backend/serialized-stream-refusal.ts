import { ConfigurationError } from "../errors";
import {
  type SerializedStreamKind,
  type SnapshotExportContention,
} from "./transaction-resource";

/**
 * The single owner of the refusal raised when two long-lived graph operations
 * would run on one serialized database connection — from the import's pre-flight
 * check on the stream's own backend, from its mid-stream claim, and from
 * `exportGraphStream`'s claim alike, so every path states the same detected
 * condition in the same vocabulary.
 *
 * The CODE names the condition — which kind of stream holds the connection —
 * rather than which side was refused. `INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT`
 * is not a second condition: it reports that the object-identity DETECTOR
 * answered (one SQLite backend exporting into itself), which is worth telling
 * apart because the fix differs — pass a second backend, rather than await
 * whatever else is running. `details.heldBy`
 * and `details.requested` then say which pairing was actually refused, so a
 * same-kind refusal (import behind import, export behind export) is never
 * reported as something it is not:
 *
 * | holder          | code                                          |
 * | --------------- | --------------------------------------------- |
 * | export snapshot | `INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT` (or `INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT` when the object-identity detector answered) |
 * | import stream   | `INTERCHANGE_SERIALIZED_IMPORT_IN_PROGRESS`   |
 *
 * Every message describes exactly what is detected. None claims anything about
 * connections we cannot observe (two clients dialed at the same server, two
 * SQLite handles on one file), which are independent and are not refused.
 */
export function serializedStreamRefusal(
  input: Readonly<{
    graphId: string;
    requested: SerializedStreamKind;
    heldBy: SerializedStreamKind;
    /**
     * Which detector found the holding export snapshot, when the import's
     * pre-flight — not the lease — is what answered. Only
     * `"same-sqlite-backend"` changes the code, because only that detector
     * identifies a distinguishable situation for the caller: the source and the
     * target are the same SQLite backend object, which no ordering can fix.
     */
    detector?: SnapshotExportContention;
  }>,
): ConfigurationError {
  const { graphId, requested, heldBy, detector } = input;
  if (
    requested === "materialize-snapshot" ||
    heldBy === "materialize-snapshot"
  ) {
    const names = {
      "export-snapshot": "Snapshot export",
      "import-stream": "Streaming import",
      "materialize-snapshot": "Graph materialization",
    };
    return new ConfigurationError(
      `${names[requested]} cannot open because ${names[heldBy].toLowerCase()} holds the same serialized database connection.`,
      {
        code: "SERIALIZED_GRAPH_MATERIALIZATION_CONFLICT",
        graphId,
        requested,
        heldBy,
      },
      {
        suggestion:
          "Wait for the operation to finish, or use an independent backend.",
      },
    );
  }
  const code =
    heldBy === "import-stream" ? SERIALIZED_IMPORT_IN_PROGRESS_CODE
    : detector === "same-sqlite-backend" ?
      "INTERCHANGE_SAME_SQLITE_BACKEND_SNAPSHOT"
    : "INTERCHANGE_SHARED_SERIALIZED_BACKEND_SNAPSHOT";
  const { message, suggestion } = serializedStreamRefusalText(
    requested,
    heldBy,
  );
  return new ConfigurationError(
    message,
    { code, graphId, requested, heldBy },
    { suggestion },
  );
}

/**
 * The refusal code for "a streaming import holds the connection this stream
 * needs", in either of the two orders it can be discovered.
 */
const SERIALIZED_IMPORT_IN_PROGRESS_CODE =
  "INTERCHANGE_SERIALIZED_IMPORT_IN_PROGRESS";

/**
 * What each of the four pairings actually does to the one connection. Each
 * message names both streams, because "a stream already holds this connection"
 * is not actionable without knowing which one.
 */
function serializedStreamRefusalText(
  requested: SerializedStreamKind,
  heldBy: SerializedStreamKind,
): Readonly<{ message: string; suggestion: string }> {
  if (heldBy === "export-snapshot") {
    return requested === "import-stream" ?
        {
          message:
            "A snapshot export cannot be streamed into a target that writes through the same serialized database connection: the export's read transaction holds that connection open for the whole stream, so this import can never take the writer slot it needs.",
          suggestion:
            "Export to a file first, or import the stream into an independent backend.",
        }
      : {
          message:
            "A snapshot export cannot open on a serialized database connection while another snapshot export is streaming from it: the second export's read transaction would have to nest inside the first one on the single connection they share.",
          suggestion:
            "Await the export already in flight before starting the next one, or export from an independent backend.",
        };
  }
  return requested === "export-snapshot" ?
      {
        message:
          "A snapshot export cannot open on a serialized database connection while a streaming import is writing through it: the export's read transaction would hold the one connection the import's next chunk has to write on.",
        suggestion:
          "Await the import before exporting, or export from an independent backend.",
      }
    : {
        message:
          "A streaming import cannot open on a serialized database connection while another streaming import is writing through it: the two imports commit their chunks on the single connection they share, so the second one's chunk transaction would have to nest inside the first one's.",
        suggestion:
          "Await the import already in flight before starting the next one, or import into an independent backend.",
      };
}
