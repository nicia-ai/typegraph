/**
 * `nodePreimageComparisons` is the one owner of the preimage comparison every
 * node row write carries (the single-row UPDATE and both resolved batches, on
 * their target rows and in their count gates). The statements themselves are
 * pinned byte for byte by the write-shape goldens; this pins the builder's own
 * contract: version before props, `left` on the left of each `=`, and nothing
 * compared for a column either side leaves unstated.
 */
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";

import {
  nodePreimageComparisons,
  type NodePreimageOperands,
} from "../src/backend/drizzle/operations/nodes";

const dialect = new PgDialect();

function rendered(left: NodePreimageOperands, right: NodePreimageOperands) {
  return nodePreimageComparisons(left, right).map((comparison) => {
    const query = dialect.sqlToQuery(comparison);
    return { sql: query.sql, params: query.params };
  });
}

const ROW: NodePreimageOperands = {
  version: sql.raw(`"row"."version"`),
  props: sql.raw(`"row"."props"`),
};
const EXPECTED: NodePreimageOperands = {
  version: sql.raw(`"expected"."expected_version"`),
  props: sql.raw(`"expected"."expected_props"`),
};

describe("nodePreimageComparisons", () => {
  it("compares the version, then the props, with the left operand source on the left", () => {
    expect(rendered(ROW, EXPECTED)).toEqual([
      { sql: `"row"."version" = "expected"."expected_version"`, params: [] },
      { sql: `"row"."props" = "expected"."expected_props"`, params: [] },
    ]);
    expect(rendered(EXPECTED, ROW)).toEqual([
      { sql: `"expected"."expected_version" = "row"."version"`, params: [] },
      { sql: `"expected"."expected_props" = "row"."props"`, params: [] },
    ]);
  });

  it("compares only what both sides state", () => {
    expect(rendered(ROW, { version: sql`${3}`, props: undefined })).toEqual([
      { sql: `"row"."version" = $1`, params: [3] },
    ]);
    expect(rendered(ROW, { version: undefined, props: sql`${"{}"}` })).toEqual([
      { sql: `"row"."props" = $1`, params: ["{}"] },
    ]);
    expect(rendered(ROW, { version: undefined, props: undefined })).toEqual([]);
  });
});
