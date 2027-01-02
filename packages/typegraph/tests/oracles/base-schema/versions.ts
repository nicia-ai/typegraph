import { CURRENT_BASE_SCHEMA_VERSION } from "../../../src/backend/drizzle/base-schema";
import {
  encodeBaseSchemaVersion,
  parseBaseSchemaVersion,
} from "../../../src/utils/base-schema-version";

const { major, minor } = parseBaseSchemaVersion(CURRENT_BASE_SCHEMA_VERSION);

/** A later version that this release still opens. */
export const NEXT_MINOR_BASE_SCHEMA_VERSION = encodeBaseSchemaVersion({
  major,
  minor: minor + 1,
});

/** The first version that this release refuses as newer. */
export const NEXT_MAJOR_BASE_SCHEMA_VERSION = encodeBaseSchemaVersion({
  major: major + 1,
  minor: 0,
});
