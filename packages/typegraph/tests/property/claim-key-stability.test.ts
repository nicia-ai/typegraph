/**
 * `claimKeysAreRepresentationStable` holds to its claim on generated schemas:
 * for every field it calls stable, in a kind object it calls stable, the key
 * a create derives from the parsed input equals the key the same value's
 * stored row derives, whether storage keeps the JSON text as written (SQLite)
 * or reorders every object's keys (PostgreSQL's `jsonb`). The uniqueness
 * claim audit judges only such constraints, so a counterexample here is a
 * valid claim the audit would call stale, or one it would take that no
 * create owed.
 *
 * The same property runs through real storage on every lane in the shared
 * suite (`tests/backends/integration/uniqueness-claim-repair-evidence.ts`).
 *
 * MUTATION CHECK: the predicate this release first shipped (which admitted
 * objects and judged a union by its branches' immediate types) fails this
 * property; its first counterexample is an object default carrying
 * undeclared keys, which `jsonb` reorders.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { uniqueFieldsKey } from "../../src/constraints";
import {
  claimKeysAreRepresentationStable,
  createClaimKeyStabilityJudge,
} from "../../src/constraints/claim-key";
import {
  GENERATED_FIELD_VALUE,
  GENERATED_KIND,
  jsonbOrdered,
} from "../claim-key-schema-arbitrary";
import { propertyRuns } from "./run-budget";

/** The props a store writes for a parse output, read back as JSON. */
function storedForm(props: Record<string, unknown>): Record<string, unknown> {
  // A JSON round trip, not a clone: storage holds a `Date` as its ISO text.
  // eslint-disable-next-line unicorn/prefer-structured-clone -- see above
  return JSON.parse(JSON.stringify(props)) as Record<string, unknown>;
}

describe("claimKeysAreRepresentationStable (property)", () => {
  it("a field it calls stable keys a created value and its stored row alike", () => {
    let judged = 0;
    fc.assert(
      fc.property(
        GENERATED_FIELD_VALUE,
        GENERATED_KIND,
        ({ field, input }, kind) => {
          const schema = kind.enclose(z.object({ f: field.schema }));
          const parsed = schema.safeParse({ f: input });
          if (!parsed.success) return;
          const stable = claimKeysAreRepresentationStable(
            createClaimKeyStabilityJudge(),
            schema,
            ["f"],
          );
          if (!stable) return;
          judged += 1;
          const created = parsed.data as Record<string, unknown>;
          const sqliteRow = storedForm(created);
          const jsonbRow = jsonbOrdered(sqliteRow) as Record<string, unknown>;
          for (const collation of ["binary", "caseInsensitive"] as const) {
            const key = uniqueFieldsKey(schema, created, ["f"], collation);
            expect({
              schema: `${kind.label}{f:${field.label}}`,
              sqlite: uniqueFieldsKey(schema, sqliteRow, ["f"], collation),
              jsonb: uniqueFieldsKey(schema, jsonbRow, ["f"], collation),
            }).toEqual({
              schema: `${kind.label}{f:${field.label}}`,
              sqlite: key,
              jsonb: key,
            });
          }
        },
      ),
      { numRuns: propertyRuns({ ci: 2000, local: 1000 }) },
    );
    // The grammar reaches stable fields often enough to mean something.
    expect(judged).toBeGreaterThan(100);
  });
});
