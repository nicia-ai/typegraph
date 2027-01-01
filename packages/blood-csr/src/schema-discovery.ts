// Schema auto-discovery for columnar numeric edge weights and SQ8 vector columns,
// plus streaming SQ8 quantization and edge-weight classification helpers.

import type { GraphDef } from "@nicia-ai/typegraph";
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
}>;

export function compareCodePoints(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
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
 * Returns `undefined` for non-vector graphs (zero SQL / memory overhead).
 */
export function discoverVectorColumn(
  graph: GraphDef,
  vectorField?: string,
): DiscoveredVectorColumn | undefined {
  const slots = resolveAcceleratorVectorSlots(graph);
  if (slots.length === 0) return undefined;

  const chosenField = vectorField ?? slots[0]?.fieldPath;
  if (chosenField === undefined) return undefined;

  const matching = slots.filter((slot) => slot.fieldPath === chosenField);
  if (matching.length === 0) return undefined;

  const first = matching[0];
  if (first === undefined) return undefined;

  return {
    field: first.fieldPath,
    dims: first.dimensions,
    stride: vectorStrideFor(first.dimensions),
    defaultMetric: metricNameToCode(first.metric),
    defaultMetricName: first.metric,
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

export type QuantizedSq8Result = Readonly<{
  present: boolean;
  scale: number;
  normSq: number;
  codes: Int8Array;
}>;

/**
 * Parses a raw embedding column value (SQLite JSON string or PostgreSQL number[])
 * and quantizes it into 16-byte-aligned SQ8 `Int8Array` codes in `[-127, 127]`.
 */
export function parseAndQuantizeEmbeddingSq8(
  raw: unknown,
  dims: number,
  stride: number,
): QuantizedSq8Result {
  if (raw === undefined || raw === null) {
    return { present: false, scale: 0, normSq: 0, codes: new Int8Array(0) };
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
      return { present: false, scale: 0, normSq: 0, codes: new Int8Array(0) };
    }
  }
  if (values?.length !== dims) {
    return { present: false, scale: 0, normSq: 0, codes: new Int8Array(0) };
  }

  let maxAbs = 0;
  let normSq = 0;
  for (let index = 0; index < dims; index++) {
    const value = values[index];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return { present: false, scale: 0, normSq: 0, codes: new Int8Array(0) };
    }
    const absValue = Math.abs(value);
    if (absValue > maxAbs) maxAbs = absValue;
    normSq += value * value;
  }

  const codes = new Int8Array(stride);
  if (maxAbs <= 0) {
    return { present: true, scale: 0, normSq: 0, codes };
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
  };
}
