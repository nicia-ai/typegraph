// Schema auto-discovery for columnar numeric edge weights and SQ8 vector columns,
// plus streaming SQ8 quantization and edge-weight classification helpers.

import { ConfigurationError, type GraphDef } from "@nicia-ai/typegraph";
import { resolveAcceleratorVectorSlots } from "@nicia-ai/typegraph/store";

import {
  METRIC_COSINE,
  METRIC_INNER_PRODUCT,
  METRIC_L2,
  WEIGHT_MISSING,
  WEIGHT_NEGATIVE,
  WEIGHT_NON_NUMERIC,
  WEIGHT_OK,
  WEIGHT_OUT_OF_RANGE,
} from "./wasm-bridge";

export const MAX_EDGE_WEIGHT = Number.MAX_VALUE / 2 ** 64;

export type VectorMetricName = "cosine" | "l2" | "inner_product";

export type DiscoveredVectorColumn = Readonly<{
  field: string;
  dims: number;
  stride: number;
  defaultMetric: number;
  defaultMetricName: VectorMetricName;
  /**
   * Present when multiple node kinds declare the same embedding field with
   * different metrics; callers must pass an explicit per-query `metric`.
   */
  conflictingMetrics?: readonly Readonly<{
    nodeKind: string;
    metric: VectorMetricName;
  }>[];
}>;

/**
 * Deterministic Unicode code-point string comparison matching SQLite `BINARY`,
 * PostgreSQL `C`, TypeGraph's `compareCodePoints`, and Blood's UTF-8
 * `arena_cmp_ranges` (even for astral plane characters like `"\u{10000}"` vs
 * `"\uFF00"`).
 */
export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftPoint = left.codePointAt(leftIndex);
    const rightPoint = right.codePointAt(rightIndex);
    if (leftPoint === undefined || rightPoint === undefined) break;
    if (leftPoint !== rightPoint) return leftPoint < rightPoint ? -1 : 1;
    leftIndex += leftPoint > 0xff_ff ? 2 : 1;
    rightIndex += rightPoint > 0xff_ff ? 2 : 1;
  }
  const leftExhausted = leftIndex >= left.length;
  const rightExhausted = rightIndex >= right.length;
  if (leftExhausted && rightExhausted) return 0;
  return leftExhausted ? -1 : 1;
}

function vectorStrideFor(dims: number): number {
  if (dims <= 0) return 0;
  return Math.ceil(dims / 16) * 16;
}

export function metricNameToCode(metric: VectorMetricName): number {
  switch (metric) {
    case "cosine": {
      return METRIC_COSINE;
    }
    case "l2": {
      return METRIC_L2;
    }
    case "inner_product": {
      return METRIC_INNER_PRODUCT;
    }
  }
}

export function metricCodeToName(code: number): VectorMetricName {
  switch (code) {
    case METRIC_L2: {
      return "l2";
    }
    case METRIC_INNER_PRODUCT: {
      return "inner_product";
    }
    default: {
      return "cosine";
    }
  }
}

type UnknownZodLike = Readonly<{
  def?: Readonly<{
    type?: string;
    shape?: Record<string, UnknownZodLike>;
    innerType?: UnknownZodLike;
    in?: UnknownZodLike;
    out?: UnknownZodLike;
  }>;
  _zod?: Readonly<{
    def?: Readonly<{
      type?: string;
      shape?: Record<string, UnknownZodLike>;
      innerType?: UnknownZodLike;
      in?: UnknownZodLike;
      out?: UnknownZodLike;
    }>;
  }>;
  shape?: Record<string, UnknownZodLike>;
}>;

function unwrapZodType(schema: unknown): UnknownZodLike | undefined {
  let current = schema as UnknownZodLike | undefined;
  let guard = 0;
  while (current !== undefined && guard < 16) {
    guard += 1;
    const def = current._zod?.def ?? current.def;
    if (def === undefined) return current;
    if (
      def.type === "optional" ||
      def.type === "nullable" ||
      def.type === "default" ||
      def.type === "prefault" ||
      def.type === "catch" ||
      def.type === "readonly"
    ) {
      current = def.innerType;
      continue;
    }
    if (def.type === "pipe") {
      current = def.out ?? def.in;
      continue;
    }
    return current;
  }
  return current;
}

function isNumericZodField(schema: unknown): boolean {
  const inner = unwrapZodType(schema);
  if (inner === undefined) return false;
  const def = inner._zod?.def ?? inner.def;
  return def?.type === "number";
}

function extractObjectShape(
  schema: unknown,
): Record<string, UnknownZodLike> | undefined {
  const inner = unwrapZodType(schema);
  if (inner === undefined) return undefined;
  const def = inner._zod?.def ?? inner.def;
  if (def?.type === "object" && def.shape !== undefined) {
    return def.shape;
  }
  return inner.shape;
}

/**
 * Discovers all top-level numeric edge properties across `graph.edges` plus
 * any explicit `extraProperties` configured by the caller, sorted in
 * deterministic code-point order.
 */
export function discoverEdgeWeightProperties(
  graph: GraphDef,
  extraProperties?: readonly string[],
): readonly string[] {
  const names = new Set<string>();
  for (const registration of Object.values(graph.edges)) {
    const shape = extractObjectShape(registration.type.schema);
    if (shape === undefined) continue;
    for (const [key, fieldSchema] of Object.entries(shape)) {
      if (isNumericZodField(fieldSchema)) {
        names.add(key);
      }
    }
  }
  if (extraProperties !== undefined) {
    for (const name of extraProperties) {
      if (name.length > 0) names.add(name);
    }
  }
  return [...names].toSorted((left, right) => compareCodePoints(left, right));
}

/**
 * Discovers the primary SQ8 vector column from TypeGraph's canonical
 * `resolveAcceleratorVectorSlots(graph)` (with optional `vectorField` override).
 * Returns `undefined` for non-vector graphs when `vectorField` is omitted
 * (zero SQL / memory overhead). Refuses with `ConfigurationError` on unknown
 * `vectorField`, multiple ambiguous embedding fields without `vectorField`, or
 * conflicting dimensions across node kinds for the chosen field.
 */
export function discoverVectorColumn(
  graph: GraphDef,
  vectorField?: string,
): DiscoveredVectorColumn | undefined {
  const slots = resolveAcceleratorVectorSlots(graph);
  const distinctFields = [
    ...new Set(slots.map((slot) => slot.fieldPath)),
  ].toSorted((left, right) => compareCodePoints(left, right));

  if (vectorField !== undefined) {
    const matching = slots.filter((slot) => slot.fieldPath === vectorField);
    if (matching.length === 0) {
      throw new ConfigurationError(
        `Blood CSR vectorField "${vectorField}" does not match any declared embedding() field on graph "${graph.id}".`,
        {
          graphId: graph.id,
          vectorField,
          availableFields: distinctFields,
        },
      );
    }
    return buildValidatedVectorColumn(graph.id, vectorField, matching);
  }

  if (slots.length === 0) return undefined;

  if (distinctFields.length > 1) {
    throw new ConfigurationError(
      `Graph "${graph.id}" declares multiple distinct embedding() fields (${distinctFields.join(", ")}). Specify 'vectorField' on createBloodCsrAccelerator() to choose which embedding column to index.`,
      {
        graphId: graph.id,
        availableFields: distinctFields,
      },
    );
  }

  const chosenField = distinctFields[0];
  if (chosenField === undefined) return undefined;
  const matching = slots.filter((slot) => slot.fieldPath === chosenField);
  return buildValidatedVectorColumn(graph.id, chosenField, matching);
}

function buildValidatedVectorColumn(
  graphId: string,
  field: string,
  matching: readonly Readonly<{
    nodeKind: string;
    fieldPath: string;
    dimensions: number;
    metric: VectorMetricName;
  }>[],
): DiscoveredVectorColumn {
  const first = matching[0];
  if (first === undefined) {
    throw new ConfigurationError(
      `Blood CSR vectorField "${field}" has no matching slots on graph "${graphId}".`,
      { graphId, field },
    );
  }

  const distinctDims = new Set(matching.map((slot) => slot.dimensions));
  if (distinctDims.size > 1) {
    const conflicts = matching.map(
      (slot) => `${slot.nodeKind}(${slot.dimensions})`,
    );
    throw new ConfigurationError(
      `Embedding field "${field}" on graph "${graphId}" has conflicting dimensions across node kinds: ${conflicts.join(", ")}.`,
      {
        graphId,
        field,
        slots: matching.map((slot) => ({
          nodeKind: slot.nodeKind,
          dimensions: slot.dimensions,
        })),
      },
    );
  }

  const distinctMetrics = new Set(matching.map((slot) => slot.metric));
  const conflictingMetrics =
    distinctMetrics.size > 1 ?
      matching.map((slot) => ({
        nodeKind: slot.nodeKind,
        metric: slot.metric,
      }))
    : undefined;

  return {
    field: first.fieldPath,
    dims: first.dimensions,
    stride: vectorStrideFor(first.dimensions),
    defaultMetric: metricNameToCode(first.metric),
    defaultMetricName: first.metric,
    ...(conflictingMetrics === undefined ? {} : { conflictingMetrics }),
  };
}

export type ClassifiedWeight = Readonly<{
  status: number;
  value: number;
}>;

/**
 * Classifies a raw edge property value into Blood's 1-byte weight validity tag
 * matching TypeGraph's exact `InvalidEdgeWeightError` contract.
 */
export function classifyWeightValue(raw: unknown): ClassifiedWeight {
  if (raw === undefined || raw === null) {
    return { status: WEIGHT_MISSING, value: 0 };
  }
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return { status: WEIGHT_NON_NUMERIC, value: 0 };
  }
  if (raw < 0) {
    return { status: WEIGHT_NEGATIVE, value: raw };
  }
  if (Math.abs(raw) > MAX_EDGE_WEIGHT) {
    return { status: WEIGHT_OUT_OF_RANGE, value: raw };
  }
  return { status: WEIGHT_OK, value: raw };
}

export function bq1WordCountFor(dims: number): number {
  if (dims <= 0) return 0;
  return Math.ceil(dims / 128) * 2;
}

export type QuantizedSq8Result = Readonly<{
  present: boolean;
  scale: number;
  normSq: number;
  codes: Int8Array;
  bq1Words: BigUint64Array;
}>;

const EMPTY_BQ1 = new BigUint64Array(0);

/**
 * Parses a raw embedding column value (SQLite JSON string or PostgreSQL number[])
 * and quantizes it into 16-byte-aligned SQ8 `Int8Array` codes in `[-127, 127]`
 * plus 16-byte-aligned BQ1 sign-bit `BigUint64Array` words (`v >= 0` -> bit 1).
 */
export function parseAndQuantizeEmbeddingSq8(
  raw: unknown,
  dims: number,
  stride: number,
): QuantizedSq8Result {
  if (raw === undefined || raw === null) {
    return {
      present: false,
      scale: 0,
      normSq: 0,
      codes: new Int8Array(0),
      bq1Words: EMPTY_BQ1,
    };
  }
  let values: readonly number[] | Float32Array | undefined;
  if (Array.isArray(raw)) {
    values = raw as readonly number[];
  } else if (raw instanceof Float32Array) {
    values = raw;
  } else if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        values = parsed as readonly number[];
      }
    } catch {
      return {
        present: false,
        scale: 0,
        normSq: 0,
        codes: new Int8Array(0),
        bq1Words: EMPTY_BQ1,
      };
    }
  }
  if (values?.length !== dims) {
    return {
      present: false,
      scale: 0,
      normSq: 0,
      codes: new Int8Array(0),
      bq1Words: EMPTY_BQ1,
    };
  }

  const bq1Words = new BigUint64Array(bq1WordCountFor(dims));
  let maxAbs = 0;
  let normSq = 0;
  for (let index = 0; index < dims; index++) {
    const value = values[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return {
        present: false,
        scale: 0,
        normSq: 0,
        codes: new Int8Array(0),
        bq1Words: EMPTY_BQ1,
      };
    }
    if (value >= 0) {
      const wordIndex = index >>> 6;
      const bit = 1n << BigInt(index & 63);
      bq1Words[wordIndex] = (bq1Words[wordIndex] ?? 0n) | bit;
    }
    const absValue = Math.abs(value);
    if (absValue > maxAbs) maxAbs = absValue;
    normSq += value * value;
  }

  const codes = new Int8Array(stride);
  if (maxAbs <= 0) {
    return { present: true, scale: 0, normSq: 0, codes, bq1Words };
  }

  const scale = Math.fround(maxAbs / 127);
  const invScale = 127 / maxAbs;
  for (let index = 0; index < dims; index++) {
    const value = values[index] ?? 0;
    const rounded = Math.round(value * invScale);
    codes[index] = Math.max(-127, Math.min(127, rounded));
  }
  return {
    present: true,
    scale,
    normSq: Math.fround(normSq),
    codes,
    bq1Words,
  };
}
