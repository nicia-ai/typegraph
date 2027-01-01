export const I64_MIN = -9_223_372_036_854_775_808n;
export const I64_MAX = 9_223_372_036_854_775_807n;

// Matches canonical ISO-8601 timestamps with up to 6 fractional digits (microsecond precision)
// and either Z or ±HH:MM offset.
const ISO_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Losslessly converts an ISO-8601 UTC/offset timestamp (or `Date`) into signed
 * 64-bit epoch microseconds.
 *
 * Returns `undefined` if the timestamp has sub-microsecond precision (>6 fractional
 * digits), an invalid calendar date, or falls outside the signed 64-bit microsecond
 * range — signaling the caller to fall back cleanly to SQL.
 */
export function parseIsoUtcToMicros(
  value: Date | string | null | undefined,
  nullBound: "start" | "end",
): bigint | undefined {
  if (value === null || value === undefined) {
    return nullBound === "start" ? I64_MIN : I64_MAX;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    if (!Number.isFinite(ms)) return undefined;
    return BigInt(Math.trunc(ms)) * 1000n;
  }
  const match = ISO_UTC_PATTERN.exec(value);
  if (match === null) return undefined;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const zone = match[8] ?? "Z";

  // Refuse >6 fractional digits (nanosecond precision would be lossy in i64 microseconds)
  if (fracRaw.length > 6) return undefined;
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }

  // Verify calendar date round-trips (rejects Feb 30, Apr 31, etc.)
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  if (!Number.isFinite(utcMs)) return undefined;
  const check = new Date(utcMs);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return undefined;
  }

  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const offH = Number(zone.slice(1, 3));
    const offM = Number(zone.slice(4, 6));
    if (offH > 23 || offM > 59) return undefined;
    offsetMinutes = sign * (offH * 60 + offM);
  }

  const paddedMicros = BigInt(fracRaw.padEnd(6, "0"));
  const epochMicros =
    (BigInt(utcMs) - BigInt(offsetMinutes) * 60_000n) * 1000n + paddedMicros;
  if (epochMicros <= I64_MIN || epochMicros >= I64_MAX) {
    return undefined;
  }
  return epochMicros;
}

/** Parses a required `asOf` timestamp into lossless epoch microseconds, or `undefined` if lossy/invalid. */
export function parseRequiredAsOfMicros(asOf: string): bigint | undefined {
  return parseIsoUtcToMicros(asOf, "start");
}

/** Current wall-clock instant in epoch microseconds (matching TypeGraph's application clock). */
export function nowMicros(): bigint {
  return BigInt(Date.now()) * 1000n;
}
