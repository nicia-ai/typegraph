/**
 * Date encoding utilities for consistent storage.
 *
 * Contract: All dates are stored as ISO 8601 strings in UTC.
 * - Always includes milliseconds
 * - Always UTC (Z suffix)
 * - Sorts correctly as strings
 */

import {
  IMMUTABLE_VALIDITY_LOWER_BOUND_CODE,
  INVERTED_VALIDITY_WINDOW_CODE,
  ValidationError,
} from "../errors";

/**
 * The time value a `Date` holds, read from the object itself rather than
 * through any `getTime` it carries. A caller's `Date` can carry its own
 * `getTime`, `toISOString` or `toJSON` (an own property, a subclass, a
 * polyfill), so calling those on the value lets it state an instant other
 * than the one it holds; `Date.prototype`'s own method reads the time value: `NaN` for an invalid `Date` and for an
 * object that inherits from `Date.prototype` without holding a time value.
 */
export function dateTimeValue(date: Date): number {
  try {
    return Date.prototype.getTime.call(date);
  } catch {
    return Number.NaN;
  }
}

/**
 * The UTC ISO text of the instant a valid `Date` holds — the one encoder of a
 * `Date` to text for every write, predicate and binding. Never the value's own
 * `toJSON` or `toISOString`, which a caller's object can override to name a
 * different instant: a `compareAndSet` expectation then matched a row holding
 * the instant it named, and a create stored it. The caller has refused an
 * invalid `Date` first (`dateTimeValue` is `NaN`); this throws `RangeError`
 * for one, as `toISOString` does.
 */
export function dateInstantText(date: Date): string {
  return timeValueText(dateTimeValue(date));
}

/**
 * The UTC ISO text of a time value already read from a `Date`
 * ({@link dateTimeValue}): the text {@link dateInstantText} gives, for a caller
 * that must read the instant once and decide on it more than once. Throws
 * `RangeError` for `NaN`.
 */
export function timeValueText(time: number): string {
  return Date.prototype.toISOString.call(new Date(time));
}

/**
 * ISO 8601 datetime pattern.
 * Matches formats like:
 * - 2024-01-15T10:30:00.000Z
 * - 2024-01-15T10:30:00Z
 * - 2024-01-15T10:30:00.123Z
 */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * Checks if a string is a valid ISO 8601 datetime.
 *
 * @param value - String to validate
 * @returns True if valid ISO 8601 datetime
 */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  // Also check that Date parsing produces a valid date
  const date = new Date(value);
  return !Number.isNaN(date.getTime());
}

/**
 * Validates that a string is a valid ISO 8601 datetime.
 * Throws ValidationError if invalid.
 *
 * @param value - String to validate
 * @param fieldName - Name of field for error message
 * @returns The validated string
 * @throws ValidationError if not a valid ISO datetime
 */
export function validateIsoDate(value: string, fieldName: string): string {
  if (!isValidIsoDate(value)) {
    throw new ValidationError(
      `Invalid ISO 8601 datetime for "${fieldName}": "${value}". ` +
        `Expected format: YYYY-MM-DDTHH:mm:ss.sssZ`,
      {
        issues: [
          {
            path: fieldName,
            message: `Invalid ISO 8601 datetime format. Expected: YYYY-MM-DDTHH:mm:ss.sssZ, got: "${value}"`,
          },
        ],
      },
      {
        suggestion: `Use a valid ISO 8601 UTC datetime like "2024-01-15T10:30:00.000Z"`,
      },
    );
  }
  return value;
}

const ZONELESS_DATETIME_PATTERN =
  /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
const OFFSET_DATETIME_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}(?::?\d{2})?|[+-]\d{2}:\d{2}:\d{2})$/i;
/**
 * An offset with seconds, which PostgreSQL renders for a zone's local mean
 * time (Europe/Paris before 1911 is `+00:09:21`) and `Date.parse` does not
 * read: its hours and minutes, and its seconds.
 */
const OFFSET_WITH_SECONDS_PATTERN = /^([+-]\d{2}:\d{2}):([0-5]\d)$/;
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function normalizedOffset(offset: string): string {
  if (offset.toUpperCase() === "Z") return "Z";
  if (/^[+-]\d{2}$/.test(offset)) return `${offset}:00`;
  if (/^[+-]\d{4}$/.test(offset)) {
    return `${offset.slice(0, 3)}:${offset.slice(3)}`;
  }
  return offset;
}

function databaseTimestampMilliseconds(value: string): number {
  if (ZONELESS_DATETIME_PATTERN.test(value)) {
    return Date.parse(`${value.replace(" ", "T")}Z`);
  }
  const offsetMatch = OFFSET_DATETIME_PATTERN.exec(value);
  if (offsetMatch !== null) {
    const date = offsetMatch[1];
    const time = offsetMatch[2];
    const offset = offsetMatch[3];
    if (date === undefined || time === undefined || offset === undefined) {
      return Number.NaN;
    }
    const withSeconds = OFFSET_WITH_SECONDS_PATTERN.exec(offset);
    if (withSeconds !== null) {
      const [, hoursAndMinutes = "", seconds = ""] = withSeconds;
      const sign = offset.startsWith("-") ? -1 : 1;
      return (
        Date.parse(`${date}T${time}${hoursAndMinutes}`) -
        sign * Number(seconds) * 1000
      );
    }
    return Date.parse(`${date}T${time}${normalizedOffset(offset)}`);
  }
  if (DATE_ONLY_PATTERN.test(value)) {
    return Date.parse(`${value}T00:00:00.000Z`);
  }
  return Number.NaN;
}

/**
 * Canonicalizes a database-driver timestamp without interpreting a zoneless
 * string in the host timezone. PostgreSQL drivers can return values such as
 * `2026-06-25 12:00:00`; TypeGraph treats that shape as UTC so the same stored
 * clock value cannot move across hosts or daylight-saving boundaries.
 *
 * Returns `undefined` for an unsupported or unrepresentable value so callers
 * can raise an error specific to their storage boundary.
 */
export function canonicalizeDatabaseTimestamp(
  value: unknown,
): string | undefined {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return undefined;
    return value.toISOString();
  }
  if (typeof value !== "string") return undefined;
  // Both SQLite storage and our own write outcomes usually already carry
  // canonical UTC text. Keep the full parser for driver-specific formats
  // and dates that the engine normalizes into a different instant.
  if (isCanonicalIsoDate(value)) return value;
  const utcText = utcDatabaseTimestampText(value);
  if (utcText !== undefined) return utcText;
  const milliseconds = databaseTimestampMilliseconds(value);
  if (Number.isNaN(milliseconds)) return undefined;
  return new Date(milliseconds).toISOString();
}

/** Length of `YYYY-MM-DD HH:mm:ss`. */
const SECONDS_LENGTH = 19;
const UTC_OFFSET_SUFFIX = "+00";

/**
 * The canonical text of an instant as PostgreSQL writes it in a UTC session,
 * `YYYY-MM-DD HH:mm:ss[.f]+00` with at most three fraction digits, or
 * `undefined` for any other text. It only moves characters, so it is exact
 * and costs a fraction of building a `Date`; the full parser stays the oracle
 * it is proven equal to (`tests/property/canonical-iso-date.test.ts`).
 */
export function utcDatabaseTimestampText(text: string): string | undefined {
  if (text[10] !== " " || !text.endsWith(UTC_OFFSET_SUFFIX)) return undefined;
  const end = text.length - UTC_OFFSET_SUFFIX.length;
  const fractionLength = end - SECONDS_LENGTH - 1;
  if (end !== SECONDS_LENGTH) {
    if (text[SECONDS_LENGTH] !== ".") return undefined;
    if (fractionLength < 1 || fractionLength > 3) return undefined;
  }
  const fraction = text.slice(SECONDS_LENGTH + 1, end).padEnd(3, "0");
  const canonical = `${text.slice(0, 10)}T${text.slice(11, SECONDS_LENGTH)}.${fraction}Z`;
  return isCanonicalIsoDate(canonical) ? canonical : undefined;
}

/** Length of `YYYY-MM-DDTHH:mm:ss.sssZ`. */
const CANONICAL_ISO_DATE_LENGTH = 24;
const DIGIT_ZERO = 0x30;

/** The value of the ASCII digit at `index`, or `NaN` for anything else. */
function digitAt(value: string, index: number): number {
  // eslint-disable-next-line unicorn/prefer-code-point -- a digit is one code unit, and this runs per stored timestamp
  const digit = value.charCodeAt(index) - DIGIT_ZERO;
  return digit >= 0 && digit <= 9 ? digit : Number.NaN;
}

/** The value of the two ASCII digits at `index`, or `NaN`, which fails every range. */
function twoDigitsAt(value: string, index: number): number {
  return digitAt(value, index) * 10 + digitAt(value, index + 1);
}

/**
 * Whether the separators of `value` sit where canonical text has them. The
 * fixed width is the only shape whose lexicographic order matches
 * chronological order: `"...:00.1Z"` (= `.100`) sorts after `"...:00.101Z"`.
 */
function hasCanonicalSeparators(value: string): boolean {
  return (
    value.length === CANONICAL_ISO_DATE_LENGTH &&
    value[4] === "-" &&
    value[7] === "-" &&
    value[10] === "T" &&
    value[13] === ":" &&
    value[16] === ":" &&
    value[19] === "." &&
    value[23] === "Z"
  );
}

/** Proleptic Gregorian leap year, the calendar `Date` uses for every year. */
function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return DAYS_IN_MONTH[month - 1] ?? 0;
}

/**
 * Checks if a string is a canonical UTC ISO 8601 datetime with fixed
 * millisecond width (`YYYY-MM-DDTHH:mm:ss.sssZ`).
 *
 * Exactly the strings for which `new Date(value).toISOString() === value`
 * holds, decided without building a `Date`: the shape fixes every digit's
 * position (so the year is 0000–9999, inside `Date`'s range, and
 * `toISOString()` renders it back in four digits), and the fields must then
 * name a real instant — month 1–12, a day that month has in that year, hour
 * 0–23, minute and second 0–59. Any other field value is one `Date` either
 * refuses or rolls over into a different string. Every read decides this three
 * or more times per row, so it reads the characters in place rather than
 * running a pattern first and the digits again after it;
 * `tests/property/canonical-iso-date.test.ts` keeps it as the oracle this is
 * proven equal to.
 */
export function isCanonicalIsoDate(value: string): boolean {
  // The round trip refused every input but a primitive string: its closing
  // `===` compared the rendered text with the input itself, so a boxed
  // `String`, or an object whose `toString()` is canonical text, failed it.
  // Keep that boundary.
  if (typeof value !== "string") return false;
  if (!hasCanonicalSeparators(value)) return false;
  const year = twoDigitsAt(value, 0) * 100 + twoDigitsAt(value, 2);
  const month = twoDigitsAt(value, 5);
  const day = twoDigitsAt(value, 8);
  const millisecond = twoDigitsAt(value, 20) * 10 + digitAt(value, 22);
  return (
    year >= 0 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(year, month) &&
    twoDigitsAt(value, 11) <= 23 &&
    twoDigitsAt(value, 14) <= 59 &&
    twoDigitsAt(value, 17) <= 59 &&
    millisecond >= 0
  );
}

/** The prefix of the canonical text PostgreSQL's `timestamptz` cast refuses. */
const YEAR_ZERO_PREFIX = "0000-";

/**
 * The canonical UTC text a predicate operand compared against a stored
 * timestamp compares as, when every backend compares it the same way, or
 * `undefined` when one would not: the `toISOString()` of a valid `Date`, or a
 * string that already is canonical ({@link isCanonicalIsoDate}) — in either
 * case outside year 0000.
 *
 * SQLite compares the stored text and PostgreSQL the parsed `timestamptz`
 * instant. The two agree only when the operand is the same fixed-width UTC
 * text the store writes, so a short form of a stored instant
 * (`"2024-01-01T00:00:00Z"`), a date-only or zoneless string, an offset, or a
 * `Date` whose ISO form uses the six-digit extended year (`+010000-…`, which
 * sorts before every four-digit year as text) each matched different rows on
 * the two engines. Year 0000 is canonical text, inside the JavaScript `Date`
 * contract `isCanonicalIsoDate` keeps, but PostgreSQL's `timestamptz` cast
 * refuses it (`date/time field value out of range`; ISO year 0 is its
 * `0001 BC`) while SQLite compares it as text. Every other canonical string,
 * through `9999-12-31T23:59:59.999Z`, casts. The one decision every timestamp
 * operand check makes — `$meta` timestamps and date-typed properties alike —
 * so the surfaces cannot disagree about which operands are comparable.
 */
export function canonicalDateOperandText(operand: unknown): string | undefined {
  const text =
    operand instanceof Date ?
      Number.isNaN(dateTimeValue(operand)) ?
        undefined
      : dateInstantText(operand)
    : operand;
  if (typeof text !== "string" || !isCanonicalIsoDate(text)) return undefined;
  return text.startsWith(YEAR_ZERO_PREFIX) ? undefined : text;
}

/**
 * A database driver's timestamp text, split where its year can be read: the
 * year (four digits or more), the rest of the date and the time to the
 * second (`T` or a space between them), an optional fraction, the offset
 * text and an optional era. PostgreSQL renders a year before 1 as its
 * positive `BC` year (`0001-12-31 21:00:00-08 BC` is year 0) and a local
 * year past 9999 in five digits (`10000-01-01 10:00:00+14`), whatever
 * instant in UTC either is.
 */
const DATABASE_TIMESTAMP_PATTERN =
  /^(\d{4,})(-\d{2}-\d{2})([ T]\d{2}:\d{2}:\d{2})(?:\.(\d+))?([^ ]*)( BC)?$/;

/**
 * A year in the 400-year Gregorian cycle, which repeats every date and leap
 * day, and is exactly {@link GREGORIAN_CYCLE_MILLISECONDS} long.
 */
const GREGORIAN_CYCLE_YEARS = 400;
const GREGORIAN_CYCLE_MILLISECONDS = 146_097 * 24 * 60 * 60 * 1000;
/** The four-digit years a driver's text is read in before it is shifted back. */
const CYCLE_PROXY_BASE_YEAR = 2000;

/**
 * The canonical UTC text ({@link canonicalDateOperandText}) of the instant a
 * database driver's timestamp text denotes, read as
 * {@link canonicalizeDatabaseTimestamp} reads it (an offset such as
 * PostgreSQL's `-08:00` or `+00`, `Z`, or none for UTC), or `undefined`
 * when the text is not a full date and time with valid fields, is past
 * millisecond precision (which canonical text cannot carry exactly), or
 * names an instant outside the years 0001 to 9999 in UTC. A value the store
 * wrote has millisecond precision, so every driver's rendering of it
 * converts exactly.
 *
 * The year is decided on the UTC instant, not on the text: a session zone
 * east of UTC renders the last hours of 9999 in year 10000, and one west of
 * it renders the first hours of year 1 as `0001 BC`. The local text is read
 * in a four-digit year at the same place in the Gregorian cycle, so its
 * calendar (and its validity) is the same, and the instant is shifted back by
 * whole cycles.
 */
export function canonicalDatabaseTimestampText(
  text: string,
): string | undefined {
  const match = DATABASE_TIMESTAMP_PATTERN.exec(text);
  if (match === null) return undefined;
  const [, yearText = "", monthDay, time, fraction = "", offset, era] = match;
  if (fraction.length > 3) return undefined;
  // Astronomical numbering: 1 BC is year 0, 2 BC year -1.
  const year = era === undefined ? Number(yearText) : 1 - Number(yearText);
  const cycleYear =
    ((year % GREGORIAN_CYCLE_YEARS) + GREGORIAN_CYCLE_YEARS) %
    GREGORIAN_CYCLE_YEARS;
  const proxyYear = String(CYCLE_PROXY_BASE_YEAR + cycleYear);
  const proxyDate = `${proxyYear}${monthDay}`;
  if (!isCanonicalIsoDate(`${proxyDate}T${time?.slice(1)}.000Z`))
    return undefined;
  const proxy = canonicalizeDatabaseTimestamp(
    `${proxyDate}${time}${fraction === "" ? "" : `.${fraction}`}${offset}`,
  );
  if (proxy === undefined) return undefined;
  const cycles =
    (year - CYCLE_PROXY_BASE_YEAR - cycleYear) / GREGORIAN_CYCLE_YEARS;
  return canonicalDateOperandText(
    new Date(Date.parse(proxy) + cycles * GREGORIAN_CYCLE_MILLISECONDS),
  );
}

/**
 * Whether {@link canonicalDateOperandText} accepts an operand: whether it
 * compares with a stored timestamp the same way on every backend.
 */
export function isCanonicalDateOperand(
  operand: unknown,
): operand is Date | string {
  return canonicalDateOperandText(operand) !== undefined;
}

/**
 * Whether a timestamp string is one every backend stores and compares the
 * same way: canonical text ({@link isCanonicalIsoDate}) in the years 0001 to
 * 9999 — {@link canonicalDateOperandText}'s decision, applied to a stated
 * timestamp. Validity bounds, `asOf` and recorded-time coordinates, and the
 * timestamps of interchange and merge documents are all stored in or compared
 * with a `timestamptz` column on PostgreSQL, whose cast refuses year 0000,
 * while SQLite stores and compares the text.
 */
export function isPortableTimestamp(value: string): boolean {
  return (
    typeof value === "string" && canonicalDateOperandText(value) !== undefined
  );
}

/** What {@link isCanonicalDateOperand} accepts, as a refusal names it. */
export const CANONICAL_DATE_OPERAND_EXPECTATION =
  "a Date or a canonical UTC ISO-8601 string (YYYY-MM-DDTHH:mm:ss.sssZ) in the years 0001 to 9999";

/**
 * An operand {@link isCanonicalDateOperand} refused, as an error message
 * should name it: an invalid `Date`, a `Date` by its ISO form, or any other
 * value by its type and text. Total: it runs while a refusal is being built,
 * so a value whose own conversion throws — a parsed JSON object such as
 * `{"toString": 4, "valueOf": 5}`, which `String()` cannot convert — is named
 * by its type rather than turning the refusal into a raw `TypeError`.
 */
export function describeDateOperand(operand: unknown): string {
  if (operand instanceof Date) {
    return Number.isNaN(dateTimeValue(operand)) ? "an invalid Date" : (
        `the Date ${dateInstantText(operand)}`
      );
  }
  return `${typeof operand} ${operandText(operand)}`;
}

/** `String(operand)`, or the object tag when the value refuses conversion. */
function operandText(operand: unknown): string {
  try {
    return String(operand);
  } catch {
    return Object.prototype.toString.call(operand);
  }
}

/**
 * Validates that a string is a canonical UTC ISO 8601 datetime with fixed
 * millisecond width. Stricter than {@link validateIsoDate} (which also
 * accepts missing or 1–2 digit milliseconds): required wherever the value
 * is compared **as text** against stored timestamps and must sort
 * chronologically — e.g. a temporal `asOf` coordinate, where a
 * variable-width value would mis-order and silently include or exclude the
 * wrong rows. Produce one with `new Date(value).toISOString()`. The value must
 * also fall in the years 0001 to 9999 ({@link isPortableTimestamp}): these
 * timestamps are stored in, or compared with, PostgreSQL `timestamptz`
 * columns, whose cast refuses year 0000 while SQLite stores the text.
 *
 * @param value - String to validate
 * @param fieldName - Name of field for error message
 * @returns The validated string
 * @throws ValidationError if not a canonical UTC ISO datetime
 */
export function validateCanonicalIsoDate(
  value: string,
  fieldName: string,
): string {
  if (!isPortableTimestamp(value)) {
    throw new ValidationError(
      `Invalid canonical ISO 8601 datetime for "${fieldName}": "${value}". ` +
        `Expected fixed-width UTC: YYYY-MM-DDTHH:mm:ss.sssZ, in the years 0001 to 9999`,
      {
        issues: [
          {
            path: fieldName,
            message: `Expected canonical UTC ISO 8601 (YYYY-MM-DDTHH:mm:ss.sssZ) in the years 0001 to 9999, got: "${value}"`,
          },
        ],
      },
      {
        suggestion: `Use a fixed-width UTC datetime like "2024-01-15T10:30:00.000Z" (e.g. new Date(value).toISOString()).`,
      },
    );
  }
  return value;
}

/**
 * Validates an optional canonical ISO date string. Returns `undefined` for an
 * absent value; otherwise enforces canonical fixed-width UTC ISO 8601 via
 * {@link validateCanonicalIsoDate}. Used for stored validity-window inputs
 * (`validFrom` / `validTo`) so every timestamp the temporal filters compare as
 * text is canonical and sorts chronologically — the same contract the `asOf`
 * read coordinate already enforces.
 */
export function validateOptionalCanonicalIsoDate(
  value: string | undefined,
  fieldName: string,
): string | undefined {
  if (value === undefined) return undefined;
  return validateCanonicalIsoDate(value, fieldName);
}

/** Validates the write protocol: omission uses the default; null states no lower bound. */
export function validateStatedValidityLowerBound(
  value: string | null | undefined,
  fieldName: string,
): string | null | undefined {
  if (value === null) return value;
  return validateOptionalCanonicalIsoDate(value, fieldName);
}

/**
 * Whether a CANONICAL stated bound names the same instant a row already stores.
 *
 * The one comparison of a caller's bound against a stored one, so the coalesce
 * dirty check ("would this write move the window?") and the write guard ("can
 * this stated bound be applied?") can never disagree about what "the same bound"
 * means. Two copies of it did disagree — one comparing driver text, one
 * comparing instants — which is how a re-stated window wrote on one backend and
 * coalesced on the other.
 *
 * Only the STORED side is canonicalized. It arrives as the driver rendered it,
 * and the dialects do not render a timestamp the same way (SQLite returns the
 * written text; a Postgres driver may hand back a zoned string equivalent to the
 * canonical form without being identical to it). The stated side needs no
 * canonicalization because every write path validates it as canonical first —
 * which is a PRECONDITION here, not an assumption: a non-canonical stated bound
 * would compare unequal to an equivalent stored instant and must be rejected by
 * {@link validateCanonicalIsoDate} rather than silently treated as a mismatch.
 */
export function statedBoundMatchesStored(
  stated: string | null,
  stored: string | undefined,
): boolean {
  return (stated ?? undefined) === canonicalizeDatabaseTimestamp(stored);
}

/**
 * Whether a stated validity window has NEGATIVE width — a row that stopped
 * being true before it started. The one comparison every window refusal is
 * built on, so paths that must report the fault through their own error type
 * (trusted import) decide it identically to the ones that throw a
 * `ValidationError`.
 *
 * PRECONDITION: both endpoints are canonical fixed-width UTC ISO 8601, which is
 * what makes a lexicographic compare a chronological one. Every caller
 * establishes that before comparing, with no exception: the paths that throw a
 * `ValidationError` reach this through {@link validateOptionalCanonicalIsoDate},
 * and trusted import — which skips schema validation for throughput —
 * format-checks the stated window fields of every streamed row against
 * {@link isCanonicalIsoDate} before reaching here. A bound read back from a row
 * needs no check of its own: it is canonical because the write that stored it
 * was held to this same contract — SQLite hands that text back verbatim, and the
 * PostgreSQL row mapper normalizes the driver's shape back to it. So no caller
 * can compare a value that would mis-sort, here or later against an `asOf`
 * coordinate.
 *
 * ZERO width (`validFrom === validTo`) is not inverted: it is what a
 * same-instant retraction produces at millisecond precision, and the store's own
 * output must round-trip.
 */
export function isInvertedValidityWindow(
  validFrom: string | null | undefined,
  validTo: string | undefined,
): boolean {
  if (validFrom === undefined || validFrom === null || validTo === undefined)
    return false;
  return validFrom > validTo;
}

/**
 * Whether a validity window is readable at NO instant — inverted OR zero width.
 * The CHOICE predicate, sibling to {@link isInvertedValidityWindow}'s REFUSAL
 * predicate, and the two answer different questions on purpose:
 *
 *  - a window a caller STATED in full is refused only when it is inverted, because
 *    zero width is what a same-instant retraction produces and the store's own
 *    output must round-trip;
 *  - a bound a write CHOOSES for a caller who stated none must never satisfy this
 *    one, because a row nobody can read at any coordinate is not a window the
 *    caller asked for.
 *
 * `inverted ⇒ empty`, and `empty ∧ ¬inverted ⟺ zero width`. That law is a
 * property in `tests/property/temporal-window.test.ts`, so the pair cannot drift
 * into disagreeing about anything but the boundary they deliberately differ on.
 *
 * PRECONDITION: as {@link isInvertedValidityWindow} — both endpoints canonical
 * fixed-width UTC ISO 8601, so the lexicographic compare is a chronological one.
 */
export function isEmptyValidityWindow(
  validFrom: string | undefined,
  validTo: string | undefined,
): boolean {
  if (validFrom === undefined || validTo === undefined) return false;
  return validFrom >= validTo;
}

/**
 * Whether a canonical instant belongs to the half-open validity interval
 * `[validFrom, validTo)`. An omitted bound is unbounded on that side.
 *
 * This is the single JavaScript owner of validity-window membership. SQL read
 * paths express the same decision through the shared temporal compiler.
 */
export function validityWindowContainsInstant(
  validFrom: string | undefined,
  validTo: string | undefined,
  instant: string,
): boolean {
  return (
    (validFrom === undefined || validFrom <= instant) &&
    (validTo === undefined || instant < validTo)
  );
}

/** A half-open validity interval `[validFrom, validTo)`; an omitted bound is unbounded. */
export type ValidityWindow = Readonly<{
  validFrom?: string | undefined;
  validTo?: string | undefined;
}>;

type ComparableValidityWindow = Readonly<{
  validFrom?: string | null | undefined;
  validTo?: string | undefined;
}>;

/**
 * Whether either bound differs between two canonical windows. For interchange,
 * a confirmed open lower bound (`null`) differs from an omitted bound.
 */
export function validityWindowsDiffer(
  left: ComparableValidityWindow,
  right: ComparableValidityWindow,
): boolean {
  return left.validFrom !== right.validFrom || left.validTo !== right.validTo;
}

/**
 * Whether some canonical instant belongs to both half-open windows — the
 * interval reading of {@link validityWindowContainsInstant}. Windows that only
 * touch (`left.validTo === right.validFrom`) share no instant, and an empty
 * window ({@link isEmptyValidityWindow}: zero width or inverted) shares none
 * with anything.
 *
 * PRECONDITION: as {@link isInvertedValidityWindow} — every bound canonical
 * fixed-width UTC ISO 8601.
 */
export function validityWindowsOverlap(
  left: ValidityWindow,
  right: ValidityWindow,
): boolean {
  if (
    isEmptyValidityWindow(left.validFrom, left.validTo) ||
    isEmptyValidityWindow(right.validFrom, right.validTo)
  ) {
    return false;
  }
  return (
    (left.validFrom === undefined ||
      right.validTo === undefined ||
      left.validFrom < right.validTo) &&
    (right.validFrom === undefined ||
      left.validTo === undefined ||
      right.validFrom < left.validTo)
  );
}

/**
 * The instants after `earlier` ends and before `later` starts — the
 * half-open window `[earlier.validTo, later.validFrom)` — or `undefined` when
 * there are none: `earlier` has no end, `later` has no start, or `later`
 * starts at or before the instant `earlier` ends. So two windows that touch
 * (`earlier.validTo === later.validFrom`) leave no gap, exactly as they share
 * no instant ({@link validityWindowsOverlap}); windows that overlap leave
 * none either.
 *
 * PRECONDITION: as {@link validityWindowsOverlap}.
 */
export function validityWindowGap(
  earlier: ValidityWindow,
  later: ValidityWindow,
): Readonly<{ validFrom: string; validTo: string }> | undefined {
  if (earlier.validTo === undefined || later.validFrom === undefined) {
    return undefined;
  }
  return earlier.validTo < later.validFrom ?
      { validFrom: earlier.validTo, validTo: later.validFrom }
    : undefined;
}

/**
 * Whether every instant of `inner` belongs to `outer`. An empty `inner`
 * belongs to every window.
 *
 * PRECONDITION: as {@link validityWindowsOverlap}.
 */
export function validityWindowCovers(
  outer: ValidityWindow,
  inner: ValidityWindow,
): boolean {
  if (isEmptyValidityWindow(inner.validFrom, inner.validTo)) return true;
  const startsInside =
    outer.validFrom === undefined ||
    (inner.validFrom !== undefined && outer.validFrom <= inner.validFrom);
  const endsInside =
    outer.validTo === undefined ||
    (inner.validTo !== undefined && inner.validTo <= outer.validTo);
  return startsInside && endsInside;
}

/**
 * THE lower bound a write that STAMPS its own start stores, decided against the
 * instant it is about to stamp. One owner for every such write, so no two of them
 * can spell the decision differently. Three inputs, three outcomes:
 *
 *  - a stated `null`   → no lower bound (a CONFIRMED open-left window, which is
 *                        how interchange round-trips a row that has none);
 *  - a stated string   → that bound, the caller's own assertion, verbatim;
 *  - nothing stated    → the write instant, UNLESS stamping it would leave the
 *                        window readable at no instant. A row carrying only a
 *                        `validTo` at or before the write instant is "born already
 *                        ended": its start is UNKNOWN, not at-or-after its end, so
 *                        it stores no lower bound and reads back at every `asOf`
 *                        before that end (issue #407).
 *
 * The comparison against `validTo` is NON-STRICT: `validTo === writeInstant`
 * stores no bound too. A stamped `[T, T)` is a successful write no coordinate can
 * observe, and the millisecond of skew between a caller's own `Date.now()` and the
 * backend's sample is enough to land there — so the rule is total, and there is no
 * input for which a stamped bound yields an empty window.
 *
 * The write instant is a PARAMETER, not a clock read: the caller passes the very
 * value it binds into `created_at`/`updated_at` (or, for a resurrection, the
 * instant its guard judged), so the decision and the stamp cannot come from two
 * different samples (issue #413's failure mode). This function has no way to
 * sample a clock, which is what makes that structural rather than tested.
 *
 * PRECONDITION: as {@link isEmptyValidityWindow}. This is called BELOW the
 * validation boundary, on a public `GraphBackend` surface, so canonicality is
 * established by whoever reached the backend: store paths through
 * {@link validateStatedValidityLowerBound}, interchange import through its own
 * window validator, trusted import through its per-chunk format check. A direct
 * `GraphBackend` caller establishes it itself — a pre-existing property of that
 * surface, written down here rather than left implicit.
 */
export function resolveStampedValidityLowerBound(
  statedValidFrom: string | null | undefined,
  validTo: string | undefined,
  writeInstant: string,
): string | undefined {
  if (statedValidFrom === null) return undefined;
  if (statedValidFrom !== undefined) return statedValidFrom;
  return isEmptyValidityWindow(writeInstant, validTo) ? undefined : (
      writeInstant
    );
}

/**
 * The lower bound a write that PASSES THROUGH a stated one stores: `null` — the
 * write-protocol spelling of a confirmed open-left window — becomes "no bound", and
 * a string is stored verbatim.
 *
 * Separate from {@link resolveStampedValidityLowerBound} because it answers a
 * different question. Its one caller (`buildUpdateEdge`'s resurrection leg) writes
 * the window only when the caller NAMED a lower bound; an edge resurrection that
 * names none RETAINS the stored window rather than choosing a new one, so there is
 * no instant to judge and none is offered.
 */
export function resolveStatedValidityLowerBound(
  validFrom: string | null,
): string | undefined {
  return validFrom ?? undefined;
}

/**
 * Refuses a `validTo` whose EFFECTIVE lower bound would invert the window. On an
 * in-place update the row's stored lower bound is the effective one and must stay
 * <= the new `validTo`; on a resurrection that RESETS `valid_from` it is the
 * write instant, so a lone past `validTo` would be born inverted.
 *
 * A ZERO-width window (`validTo === effectiveValidFrom`) is legal and stays
 * legal: it is what a same-instant retraction produces at millisecond
 * precision, and the identity-import window check sanctions it for the same
 * reason. Only NEGATIVE width refuses.
 *
 * Reached through {@link assertWritableValidityWindow} rather than called
 * directly, so no writer can check the effective bound without also checking a
 * stated pair.
 */
function assertEffectiveValidityLowerBound(
  subject: string,
  effectiveValidFrom: string | undefined,
  validTo: string | undefined,
): void {
  if (!isInvertedValidityWindow(effectiveValidFrom, validTo)) return;
  throw new ValidationError(
    `Inverted validity window for ${subject}: the effective validFrom "${effectiveValidFrom}" is after validTo "${validTo}".`,
    {
      issues: [
        {
          path: "validTo",
          code: INVERTED_VALIDITY_WINDOW_CODE,
          message: `Expected the effective validFrom <= validTo, got "${effectiveValidFrom}" > "${validTo}". The effective validFrom is the row's stored lower bound, or the write instant where the write stamps one.`,
        },
      ],
    },
    {
      suggestion:
        "Provide both validFrom and validTo for a historical window, or drop validTo to keep the row current.",
    },
  );
}

/**
 * Rejects an inverted validity window. `validFrom > validTo` describes a row
 * that stopped being true before it started, so no current-mode or `asOf` read
 * can ever observe it — the write succeeds and the row is then reachable only
 * through `includeEnded`, which reads as data loss rather than as the error it
 * is. Call this wherever both endpoints are supplied together; both are
 * canonical ISO 8601 by then, so a lexicographic compare is a chronological
 * compare.
 *
 * @param subject - Human-readable identification of the row, for the message
 *   (e.g. `Person "01H..."`).
 * @throws ValidationError if both endpoints are present and out of order
 */
export function assertOrderedValidityWindow(
  subject: string,
  validFrom: string | null | undefined,
  validTo: string | undefined,
): void {
  if (!isInvertedValidityWindow(validFrom, validTo)) return;
  throw new ValidationError(
    `Inverted validity window for ${subject}: validFrom "${validFrom}" is after validTo "${validTo}".`,
    {
      issues: [
        {
          path: "validFrom",
          code: INVERTED_VALIDITY_WINDOW_CODE,
          message: `Expected validFrom <= validTo, got "${validFrom}" > "${validTo}"`,
        },
      ],
    },
    {
      suggestion:
        "Pass a validFrom at or before validTo, or omit validTo to leave the window open.",
    },
  );
}

/**
 * What an UPDATE will do with the row's validity lower bound — the two facts the
 * write guard needs, stated by the writer that knows them.
 *
 * Every update path must decide `appliesStatedValidFrom` explicitly, because the
 * answer is not a property of the guard's other arguments: the same
 * `(validFrom, storedBound, validTo)` triple is a legal window restatement on a
 * resurrection and an unappliable bound on an in-place update.
 */
export type UpdateValidityLowerBound = Readonly<{
  /**
   * The bound the row will hold when the caller states no `validFrom`: the
   * stored `valid_from` for an in-place update, the write instant for a
   * resurrection that stamps a new one, `undefined` where there is no bound to
   * invert against.
   */
  effectiveValidFrom: string | undefined;
  /**
   * Whether the write STORES a stated `validFrom`. False for an in-place update
   * of a live row — `buildUpdateNode` / `buildUpdateEdge` rewrite `valid_from`
   * only on a resurrection — which is what makes a differing stated bound a
   * refusal rather than a silent drop.
   */
  appliesStatedValidFrom: boolean;
  /**
   * Whether `effectiveValidFrom` IS the row's stored `valid_from` — the value an
   * `expectedValidFrom` predicate would name — rather than a bound this write is
   * about to stamp itself.
   *
   * A node resurrection resets `valid_from` to the write instant and passes THAT
   * as the effective bound, so its verdict never looked at what the row holds and
   * a fence on the stored value would predicate the write on something nothing
   * read. An edge retains its bound through a resurrection, so its effective
   * bound is the stored one on both legs.
   */
  effectiveBoundIsStored: boolean;
}>;

/**
 * The `expectedValidFrom` predicate a write owes its verdict, shaped for
 * spreading straight into the backend's update params.
 *
 * `{}` means "assert nothing"; `{ expectedValidFrom: null }` means "assert the
 * row still has NO lower bound". The two are different claims and the object
 * form keeps them distinguishable at every call site — see
 * `UpdateNodeParams.expectedValidFrom`.
 */
export type ValidityLowerBoundFence = Readonly<{
  expectedValidFrom?: string | null;
}>;

/**
 * Whether a {@link ValidityLowerBoundFence} STATES anything. Returns a
 * boolean, despite the `asserts` in its name reading like a TypeScript
 * assertion function: it answers "does this fence assert the row's stored
 * lower bound?".
 *
 * THE SINGLE OWNER of that question, placed beside the type it decides about.
 * Two spellings of it existed — `args.expectedValidFrom !== undefined` at the
 * write step that carries the fence into the UPDATE, and a key-membership test
 * wherever a fence had to be recognised as empty. They agree today under
 * `exactOptionalPropertyTypes`, which is exactly the state in which a second
 * implementation of an existing decision is still a defect: the copies WILL
 * drift, and this one decides whether a write is fenced at all.
 *
 * `{ expectedValidFrom: null }` is a STATED fence — "assert the row still has
 * NO lower bound" — not an empty one, which is why the test is against
 * `undefined` and not against nullishness.
 */
export function assertsStoredLowerBound<T extends ValidityLowerBoundFence>(
  fence: T,
): fence is T & StatedValidityLowerBoundFence {
  return fence.expectedValidFrom !== undefined;
}

/**
 * A {@link ValidityLowerBoundFence} that states a bound — what
 * {@link assertsStoredLowerBound} narrows to, so a caller that has asked the
 * question does not have to re-ask it to satisfy `exactOptionalPropertyTypes`.
 * Re-asking is how the second spelling gets reintroduced.
 */
export type StatedValidityLowerBoundFence = Readonly<{
  expectedValidFrom: string | null;
}>;

/**
 * The `expectedValidTo` predicate a write owes a verdict that read the row's
 * stored window END, shaped for spreading straight into the update params.
 *
 * The counterpart of {@link ValidityLowerBoundFence}, and stated separately for
 * the same reason: `{}` means "assert nothing" and `{ expectedValidTo: null }`
 * means "assert the row is still open-ended". A reopen of an `oneActive` edge
 * judged the end the row carried, so its UPDATE asserts it.
 */
export type ValidityUpperBoundFence = Readonly<{
  expectedValidTo?: string | null;
}>;

/**
 * Whether a {@link ValidityUpperBoundFence} STATES anything — the single owner
 * of that question, for the same reason {@link assertsStoredLowerBound} is the
 * single owner of its own.
 */
export function assertsStoredUpperBound<T extends ValidityUpperBoundFence>(
  fence: T,
): fence is T & Readonly<{ expectedValidTo: string | null }> {
  return fence.expectedValidTo !== undefined;
}

/**
 * What {@link assertWritableValidityWindow} reports back about the verdict it
 * just reached — not about the window, but about what the verdict DEPENDED ON.
 *
 * THE SINGLE OWNER of the question "must this write assert the row's stored
 * lower bound?", and it answers by handing over the predicate ITSELF rather than
 * a flag a caller then turns into one. A write asserts every component its
 * verdict read (see `UpdateNodeParams.expectedValidFrom`), and which components
 * those are is decided by which branches the guard actually took — so a caller
 * that could still spell the fence on its own would eventually spell a different
 * one. Interchange import did exactly that: it asserted the probed
 * `valid_from` unconditionally, over-fencing props-only updates the store paths
 * (correctly) left unfenced. There is now nothing to re-derive.
 *
 * Too FEW assertions is a silent race; too many is a refusal of writes that are
 * legitimate. Both failures come from a second spelling.
 */
export type ValidityWindowVerdict = Readonly<{
  /**
   * The fence this verdict obliges the write to carry. Non-empty when the
   * verdict consulted the row's STORED `valid_from` — either by comparing a
   * stated bound against it, or by inverting a lone `validTo` against it — and
   * empty when the caller named no window at all, when the write applies the
   * bound it stated, or when the effective bound was one this write will stamp
   * rather than one the row holds. In those cases the verdict is independent of
   * what the row carries, and predicating the write on it would refuse a
   * concurrent recreate that changed nothing this decision looked at.
   */
  storedLowerBoundFence: ValidityLowerBoundFence;
}>;

/**
 * Whether an upsert explicitly treats its stated lower bound as
 * create/resurrection-only input.
 *
 * This predicate owns the policy decision for both write execution and
 * unchanged-upsert coalescing, so those paths cannot drift on whether a live
 * row's stored lower bound is preserved.
 */
export function preservesImmutableLowerBound(
  policy: "preserve" | "refuse" | undefined,
): policy is "preserve" {
  return policy === "preserve";
}

/**
 * Refuses a stated `validFrom` the write would not apply.
 *
 * A live row's lower bound is HISTORY: it records when the row started being
 * true, and an in-place update never moves it. Accepting a bound that names a
 * different instant and then dropping it is the API lying — the caller's stated
 * window silently is not the stored one, while the write still spends a version
 * bump and a history row moving nothing. Restating the bound the row already
 * holds stays legal, so a caller that echoes a row's own window back (a merge
 * commit, a re-delivered upsert) is unaffected.
 *
 * Reached through {@link assertWritableValidityWindow} rather than called
 * directly, so no writer can accept a lower bound without declaring whether it
 * applies one.
 */
function assertStatedLowerBoundIsApplicable(
  subject: string,
  statedValidFrom: string | null,
  storedValidFrom: string | undefined,
): void {
  if (statedBoundMatchesStored(statedValidFrom, storedValidFrom)) return;
  const storedDescription =
    storedValidFrom === undefined ?
      "the row has no lower bound"
    : `the row's stored lower bound is "${storedValidFrom}"`;
  throw new ValidationError(
    `Unappliable validFrom for ${subject}: stated "${statedValidFrom}", but ${storedDescription} and the row is live.`,
    {
      issues: [
        {
          path: "validFrom",
          code: IMMUTABLE_VALIDITY_LOWER_BOUND_CODE,
          message: `A live row's lower bound is history and an in-place update never rewrites it, so "${statedValidFrom}" could not be applied.`,
        },
      ],
    },
    {
      suggestion:
        storedValidFrom === undefined ?
          "Restate validFrom: null or omit validFrom; only a resurrection can give this row a lower bound."
        : `Restate the stored bound ("${storedValidFrom}") or omit validFrom.`,
    },
  );
}

/**
 * THE window-ordering guard a valid-time UPDATE goes through, identically for
 * nodes and edges. Refuses a window of negative width — a row that stopped
 * being true before it started — whether the caller states both endpoints or
 * only the new end. Also refuses a stated lower bound the write cannot apply,
 * so no update accepts a `validFrom` it will ignore.
 *
 * Three checks, because the failures deserve different messages: the caller who
 * supplied both endpoints out of order gets told about the pair, the caller who
 * stated a lower bound this write cannot store gets told which bound the row
 * holds, and the caller whose lone `validTo` inverts against the bound the row
 * will actually carry gets told which bound that is.
 *
 * The stated pair is judged FIRST — an inverted pair is wrong whatever the row
 * holds — and the applicability of the lower bound before the effective-bound
 * check, so a caller is told their bound will not be stored rather than being
 * told about a bound they did not name.
 *
 * INSERTS use {@link assertOrderedValidityWindow} alone, and that is now the
 * COMPLETE stated-pair rule rather than a partial one. An insert carrying a lone
 * historical `validTo` means "born already ended", and there is no bound to hold
 * the caller to because the write stamps none:
 * {@link resolveStampedValidityLowerBound} stores no lower bound whenever the
 * instant it would stamp cannot precede the stated end (I1b). So no insert path
 * can store a window readable at no coordinate, on any `GraphBackend` caller —
 * the decision lives in the SQL builders, below the store, below interchange and
 * below trusted import (I5). Only an UPDATE has a lower bound the caller can be
 * held to.
 *
 * @param subject - Human-readable identification of the row, for the message
 *   (e.g. `Person "01H..."`).
 * @param validFrom - The caller's explicit lower bound, if any.
 * @param lowerBound - What the write will do with the row's lower bound; see
 *   {@link UpdateValidityLowerBound}.
 * @returns {@link ValidityWindowVerdict} — the `expectedValidFrom` fence this
 *   verdict obliges the write to carry, empty when it read no stored bound.
 * @throws ValidationError with issue code {@link INVERTED_VALIDITY_WINDOW_CODE}
 *   or {@link IMMUTABLE_VALIDITY_LOWER_BOUND_CODE}
 */
export function assertWritableValidityWindow(
  subject: string,
  validFrom: string | null | undefined,
  lowerBound: UpdateValidityLowerBound,
  validTo: string | undefined,
): ValidityWindowVerdict {
  assertOrderedValidityWindow(subject, validFrom, validTo);

  // The stated bound is COMPARED against the stored one only here — a write
  // that applies what the caller stated has nothing to compare it to.
  const comparedStatedBound =
    validFrom !== undefined && !lowerBound.appliesStatedValidFrom;
  if (comparedStatedBound) {
    assertStatedLowerBoundIsApplicable(
      subject,
      validFrom,
      lowerBound.effectiveValidFrom,
    );
  }

  assertEffectiveValidityLowerBound(
    subject,
    validFrom === undefined ?
      lowerBound.effectiveValidFrom
    : (validFrom ?? undefined),
    validTo,
  );
  // ...and the inversion check falls back to the row's bound only when the
  // caller named an end without a start. Note this is true whether or not the
  // row HAS a bound: "no lower bound to invert against" is itself a reading of
  // the row, and a recreate that gives the row one changes the answer.
  const comparedStoredBoundAgainstEnd =
    validFrom === undefined && validTo !== undefined;

  const readEffectiveLowerBound =
    comparedStatedBound || comparedStoredBoundAgainstEnd;
  return {
    storedLowerBoundFence:
      readEffectiveLowerBound && lowerBound.effectiveBoundIsStored ?
        // eslint-disable-next-line unicorn/no-null -- `expectedValidFrom` distinguishes "assert IS NULL" (null) from "assert nothing" (an absent key); see UpdateNodeParams.
        { expectedValidFrom: lowerBound.effectiveValidFrom ?? null }
      : {},
  };
}

/**
 * Encodes a Date to an ISO 8601 string for storage.
 */
export function encodeDate(date: Date): string {
  return date.toISOString();
}

/**
 * Decodes an ISO 8601 string to a Date.
 * Validates the string format first.
 *
 * @throws ValidationError if not a valid ISO datetime
 */
export function decodeDate(isoString: string): Date {
  validateIsoDate(isoString, "date");
  return new Date(isoString);
}

/**
 * Returns the current timestamp as an ISO string.
 */
export function nowIso(): string {
  return new Date().toISOString();
}
