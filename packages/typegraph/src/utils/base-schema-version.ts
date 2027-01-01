/**
 * The base-schema version is `major.minor`, stored as one integer.
 *
 * A minor version only adds to the one before it: a table, an index, or a
 * column that is nullable or has a default, which a release that does not know
 * about it can ignore and still read and write correctly. Anything else is a
 * new major version. A release therefore opens a database of its own major
 * version whose minor version is its own or later.
 *
 * Versions 1 to 10 predate this and are major versions: 10 is 10.0. Every later
 * one is `major * 1000 + minor`, so stored versions only ever grow, and a
 * release that compares them as plain integers refuses them as newer.
 */
const MINOR_RANGE = 1000;
const LAST_PLAIN_VERSION = 10;

export type BaseSchemaVersionParts = Readonly<{ major: number; minor: number }>;

/** The stored integer of base-schema version `major.minor`. */
export function encodeBaseSchemaVersion({
  major,
  minor,
}: BaseSchemaVersionParts): number {
  return minor === 0 && major <= LAST_PLAIN_VERSION ?
      major
    : major * MINOR_RANGE + minor;
}

/** The `major.minor` a stored version denotes. */
export function parseBaseSchemaVersion(
  version: number,
): BaseSchemaVersionParts {
  return version < MINOR_RANGE ?
      { major: version, minor: 0 }
    : {
        major: Math.floor(version / MINOR_RANGE),
        minor: version % MINOR_RANGE,
      };
}

/** How a stored version is written for a reader: `"10.1"`. */
export function formatBaseSchemaVersion(version: number): string {
  const { major, minor } = parseBaseSchemaVersion(version);
  return `${String(major)}.${String(minor)}`;
}

/** Whether `next` is the minor or the major version right after `version`. */
export function isNextBaseSchemaVersion(
  version: number,
  next: number,
): boolean {
  const { major, minor } = parseBaseSchemaVersion(version);
  return (
    (minor + 1 < MINOR_RANGE &&
      next === encodeBaseSchemaVersion({ major, minor: minor + 1 })) ||
    next === encodeBaseSchemaVersion({ major: major + 1, minor: 0 })
  );
}
