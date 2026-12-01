import { type GraphBackend } from "../backend/types";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import { type GraphInterchangeChunk } from "./types";

type ExportStreamBackends = WeakMap<
  AsyncIterable<GraphInterchangeChunk>,
  GraphBackend
>;

// Both module formats must identify a direct export before its first next()
// opens the source transaction. Wrapping an iterable deliberately loses its mark.
const EXPORT_STREAM_SOURCE: unique symbol = typeGraphGlobalSymbol(
  "export-stream-source-v1",
);
const processRegistries = globalThis as typeof globalThis &
  Readonly<{ [EXPORT_STREAM_SOURCE]?: ExportStreamBackends }>;
const EXPORT_STREAM_BACKENDS =
  processRegistries[EXPORT_STREAM_SOURCE] ?? installStreamSources();

function installStreamSources(): ExportStreamBackends {
  const sources: ExportStreamBackends = new WeakMap();
  Object.defineProperty(processRegistries, EXPORT_STREAM_SOURCE, {
    value: sources,
  });
  return sources;
}

export function markExportStreamBackend(
  stream: AsyncIterable<GraphInterchangeChunk>,
  backend: GraphBackend,
): AsyncIterable<GraphInterchangeChunk> {
  EXPORT_STREAM_BACKENDS.set(stream, backend);
  return stream;
}

export function exportStreamBackend(
  stream: AsyncIterable<GraphInterchangeChunk>,
): GraphBackend | undefined {
  return EXPORT_STREAM_BACKENDS.get(stream);
}
