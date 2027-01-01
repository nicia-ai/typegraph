/**
 * Date-typed index declarations on the paths that do not go through a store
 * (#927): the DDL generators, the bundled PostgreSQL Drizzle schema factory,
 * whose index extras drizzle-kit turns into DDL, and a custom backend's
 * capability declaration. The store path (`materializeIndexes()`) is covered on every
 * backend by `tests/backends/integration/date-index-expressions.ts`.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineEdge, defineGraph, defineNode } from "../src";
import { assertDateIndexExpressionsSupported } from "../src/backend/capabilities/date-index-expressions";
import { generatePostgresDDL } from "../src/backend/drizzle/ddl";
import { createPostgresTables } from "../src/backend/drizzle/schema/postgres";
import {
  POSTGRES_CAPABILITIES,
  SQLITE_CAPABILITIES,
} from "../src/backend/types";
import {
  ConfigurationError,
  UnsupportedBackendCapabilityError,
} from "../src/errors";
import {
  defineEdgeIndex,
  defineNodeIndex,
  generateIndexDDL,
} from "../src/indexes";
import { parseSerializedSchema, serializeSchema } from "../src/schema";

const Event = defineNode("Event", {
  schema: z.object({ at: z.date(), label: z.string() }),
});

const scheduled = defineEdge("scheduled", {
  schema: z.object({ at: z.date() }),
});

const atIndex = defineNodeIndex(Event, { name: "event_at", fields: ["at"] });
const scheduledAtIndex = defineEdgeIndex(scheduled, {
  name: "scheduled_at",
  fields: ["at"],
});

describe("dateIndexExpressions outside the store", () => {
  it("the bundled backends build, an undeclared capability builds, `false` refuses", () => {
    expect(POSTGRES_CAPABILITIES.dateIndexExpressions).toBe(true);
    expect(SQLITE_CAPABILITIES.dateIndexExpressions).toBe(true);
    const { dateIndexExpressions: _omitted, ...undeclared } =
      POSTGRES_CAPABILITIES;
    expect(() => {
      assertDateIndexExpressionsSupported(undeclared, [atIndex], "custom()");
    }).not.toThrow();
    expect(() => {
      assertDateIndexExpressionsSupported(
        { ...undeclared, dateIndexExpressions: false },
        [atIndex],
        "custom()",
      );
    }).toThrow(UnsupportedBackendCapabilityError);
  });

  it("every PostgreSQL DDL path limits a date index to its own kind, and only a date index", () => {
    const labelIndex = defineNodeIndex(Event, {
      name: "event_label",
      fields: ["label"],
    });
    const recent = defineNodeIndex(Event, {
      name: "event_recent",
      fields: ["label"],
      where: (where) => where.at.gt(new Date("2024-01-01T00:00:00.000Z")),
    });
    const schemaDdl = generatePostgresDDL(
      createPostgresTables(
        {},
        { indexes: [atIndex, scheduledAtIndex, labelIndex] },
      ),
    );

    expect(generateIndexDDL(atIndex, "postgres")).toMatch(
      / WHERE "kind" = 'Event';$/,
    );
    expect(generateIndexDDL(scheduledAtIndex, "postgres")).toMatch(
      / WHERE "kind" = 'scheduled';$/,
    );
    expect(generateIndexDDL(recent, "postgres")).toMatch(
      / WHERE "kind" = 'Event' AND .* > '2024-01-01T00:00:00\.000Z';$/,
    );
    expect(generateIndexDDL(labelIndex, "postgres")).not.toContain("WHERE");
    expect(generateIndexDDL(atIndex, "sqlite")).not.toContain("WHERE");
    expect(schemaDdl.find((text) => text.includes(`"event_at"`))).toMatch(
      /"kind" = 'Event'/,
    );
    expect(schemaDdl.find((text) => text.includes(`"scheduled_at"`))).toMatch(
      /"kind" = 'scheduled'/,
    );
    expect(
      schemaDdl.find((text) => text.includes(`"event_label"`)),
    ).not.toContain("WHERE");
  });
});

describe("number and boolean index expressions", () => {
  const Meter = defineNode("Meter", {
    schema: z.object({ x: z.number(), on: z.boolean(), label: z.string() }),
  });
  const index = defineNodeIndex(Meter, {
    name: "meter_x",
    fields: ["label"],
    coveringFields: ["x"],
    where: (where) => where.on.eq(true),
  });

  it("every PostgreSQL DDL path guards the cast and keeps the index over every kind", () => {
    const guardedNumber = `CASE WHEN jsonb_typeof("props" #> ARRAY['x']) = 'number' THEN ("props" #>> ARRAY['x'])::numeric END`;
    const guardedBoolean = `CASE WHEN jsonb_typeof("props" #> ARRAY['on']) = 'boolean' THEN ("props" #>> ARRAY['on'])::boolean END`;
    const schemaDdl = generatePostgresDDL(
      createPostgresTables({}, { indexes: [index] }),
    ).find((text) => text.includes(`"meter_x"`));

    for (const ddl of [generateIndexDDL(index, "postgres"), schemaDdl]) {
      expect(ddl).toContain(`(${guardedNumber})`);
      expect(ddl).toMatch(/ WHERE CASE /);
      expect(ddl).toContain(`WHERE ${guardedBoolean} = TRUE`);
    }
    expect(generateIndexDDL(index, "sqlite")).not.toContain("CASE");
  });
});

// Shifts a covering field into the lookup fields while leaving each value
// type in its own array: `fields` then has two pointers and one type,
// `coveringFields` none and one type.
function shiftedDeclaration() {
  const declared = defineNodeIndex(Event, {
    name: "event_label_at",
    fields: ["label"],
    coveringFields: ["at"],
  });
  return {
    ...declared,
    fields: [...declared.fields, ...declared.coveringFields],
    coveringFields: [],
  };
}

describe("pairing index fields with their value types", () => {
  it("refuses a declaration whose field and value-type arrays differ in length", () => {
    for (const dialect of ["postgres", "sqlite"] as const) {
      expect(() => generateIndexDDL(shiftedDeclaration(), dialect)).toThrow(
        'Index "event_label_at" has 2 fields but 1 field value types, and 0 covering fields but 1 covering field value types; each field needs exactly one value type.',
      );
    }
    expect(() => {
      assertDateIndexExpressionsSupported(
        { ...POSTGRES_CAPABILITIES, dateIndexExpressions: false },
        [shiftedDeclaration()],
        "custom()",
      );
    }).toThrow(ConfigurationError);
  });

  it("refuses such a declaration in a stored schema document", () => {
    const graph = defineGraph({
      id: "paired_value_types",
      nodes: { Event: { type: Event } },
      edges: {},
      indexes: [
        defineNodeIndex(Event, {
          name: "event_label_at",
          fields: ["label"],
          coveringFields: ["at"],
        }),
      ],
    });
    const stored = serializeSchema(graph, 1);
    const tampered = {
      ...stored,
      indexes: (stored.indexes ?? []).map((index) =>
        index.entity === "vector" ?
          index
        : {
            ...index,
            fields: [...index.fields, ...index.coveringFields],
            coveringFields: [],
          },
      ),
    };
    expect(() => parseSerializedSchema(JSON.stringify(stored))).not.toThrow();
    expect(() => parseSerializedSchema(JSON.stringify(tampered))).toThrow(
      /each field needs exactly one value type/,
    );
  });
});
