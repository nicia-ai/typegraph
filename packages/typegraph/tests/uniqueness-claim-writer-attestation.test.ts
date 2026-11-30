/**
 * Whether a bound Store's repair of a kind's constraints needs the
 * operator's statement of which declaration wrote their data. Only a kind
 * the persisted schema lists with its field types recorded is established:
 * a kind stored as the unprojectable placeholder is not, and neither is a
 * kind the persisted document does not list at all. No bound Store meets
 * the last while its hash matches the document, so the shared suite cannot
 * reach it; the judgement must still read it as not established.
 *
 * REVERT CHECK: judging from the placeholder kinds alone (a kind is
 * established unless the document stores it as the placeholder) returns
 * `undefined` for the unlisted kind and fails the case below.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import { serializeSchema } from "../src/schema/serializer";
import {
  persistedSchemaDescribedKinds,
  writerAttestationReason,
} from "../src/store/claims/uniqueness-claim-audit";

const Tagged = defineNode("Tagged", {
  schema: z.object({ tag: z.string() }),
});
/** A string field beside a date: the kind persists as the placeholder. */
const Dated = defineNode("Dated", {
  schema: z.object({ tag: z.string(), seen: z.date().optional() }),
});

const persisted = serializeSchema(
  defineGraph({
    id: "uniqueness_claim_writer_attestation",
    nodes: { Tagged: { type: Tagged }, Dated: { type: Dated } },
    edges: {},
  }),
  1,
);

function reasonFor(kind: string) {
  return writerAttestationReason(
    {
      declaration: { status: "active", schemaVersion: 1 },
      writerEvidence: {
        describedKinds: persistedSchemaDescribedKinds(persisted),
        attested: [],
      },
    },
    kind,
  );
}

describe("writerAttestationReason", () => {
  it("establishes only a kind the persisted schema lists with its fields described", () => {
    expect({
      described: reasonFor("Tagged"),
      placeholder: reasonFor("Dated"),
      unlisted: reasonFor("Unlisted"),
    }).toEqual({
      described: undefined,
      placeholder: "persistedSchemaUndescribed",
      unlisted: "persistedSchemaUndescribed",
    });
  });
});
