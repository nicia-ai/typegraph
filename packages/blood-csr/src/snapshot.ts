// Self-contained binary snapshot envelope ("TGCSRE01") wrapping Blood's
// "TGCSR001" binary CSR bytes + node/edge string interning tables so
// Cloudflare Durable Objects and Workers can cold-start hydrate in one BLOB read.

const ENVELOPE_MAGIC = [84, 71, 67, 83, 82, 69, 48, 49] as const; // "TGCSRE01"

export type SnapshotNodeEntry = Readonly<{
  id: string;
  kind: string;
  alive: boolean;
}>;

export type SnapshotEdgeEntry = Readonly<{
  id: string;
  kind: string;
  from: number;
  to: number;
  alive: boolean;
  propsJson: string;
}>;

export type SnapshotMetadata = Readonly<{
  graphId: string;
  revision: string;
  nodeKindNames: readonly string[];
  edgeKindNames: readonly string[];
  nodes: readonly SnapshotNodeEntry[];
  edges: readonly SnapshotEdgeEntry[];
}>;

export type DecodedSnapshotEnvelope = Readonly<{
  metadata: SnapshotMetadata;
  csrBytes: Uint8Array;
}>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeSnapshotEnvelope(
  metadata: SnapshotMetadata,
  csrBytes: Uint8Array,
): Uint8Array {
  const metaBytes = textEncoder.encode(JSON.stringify(metadata));
  const totalBytes = 16 + metaBytes.byteLength + csrBytes.byteLength;
  const output = new Uint8Array(totalBytes);
  for (const [index, element] of ENVELOPE_MAGIC.entries()) {
    output[index] = element;
  }
  const view = new DataView(output.buffer);
  view.setUint32(8, metaBytes.byteLength, true);
  view.setUint32(12, csrBytes.byteLength, true);
  output.set(metaBytes, 16);
  output.set(csrBytes, 16 + metaBytes.byteLength);
  return output;
}

export function decodeSnapshotEnvelope(
  bytes: Uint8Array,
): DecodedSnapshotEnvelope {
  if (bytes.byteLength < 16) {
    throw new Error("Invalid Blood CSR snapshot: truncated header");
  }
  for (const [index, element] of ENVELOPE_MAGIC.entries()) {
    if (bytes[index] !== element) {
      throw new Error("Invalid Blood CSR snapshot: bad magic header");
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const metaLength = view.getUint32(8, true);
  const csrLength = view.getUint32(12, true);
  if (16 + metaLength + csrLength !== bytes.byteLength) {
    throw new Error("Invalid Blood CSR snapshot: length mismatch");
  }
  const metaSlice = bytes.subarray(16, 16 + metaLength);
  const csrBytes = bytes.slice(16 + metaLength, 16 + metaLength + csrLength);
  const metadata = JSON.parse(
    textDecoder.decode(metaSlice),
  ) as SnapshotMetadata;
  return { metadata, csrBytes };
}
