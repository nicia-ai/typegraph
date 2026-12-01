/**
 * A control, not a guard of call admission: an adopted merge apply from
 * another copy of TypeGraph (the same release loaded as both an ES module and
 * a CommonJS build) inside a transaction this copy's Store opened.
 *
 * Another copy cannot tell which Store owns the context, so it refuses the
 * apply before any statement (`mergeTransactionStore`), as main already
 * does. The case pins that the module-private child surface this branch's
 * applies run through left that refusal where it was: the apply never
 * reaches the lookup, and nothing it does depends on call admission. The
 * statements the transaction's backend receives from the apply's call to its
 * refusal are observed, not inferred from the rows.
 */
import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "@nicia-ai/typegraph";
import { createLocalSqliteBackend } from "@nicia-ai/typegraph/adapters/drizzle/sqlite/local";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { branch } from "../../src/graph-merge/branch";
import * as hostMerge from "../../src/graph-merge/merge";
import { unwrap } from "../../src/graph-merge/result";
import { asBranchId } from "../../src/graph-merge/types";
import { gatedBackend } from "../backends/integration/transaction-session-hazards";

const Patient = defineNode("Patient", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "adopted_apply_foreign_copy",
  nodes: { Patient: { type: Patient } },
  edges: {},
});

/** A second module tree of the merge module: another copy of TypeGraph's. */
async function foreignMerge(): Promise<typeof hostMerge> {
  vi.resetModules();
  return import("../../src/graph-merge/merge");
}

describe("an adopted merge apply from another library copy (control)", () => {
  it("is refused before any statement, naming the merge transaction's Store, as on main", async () => {
    const { backend } = createLocalSqliteBackend();
    // Every member call a transaction's backend receives is traced.
    const traced = gatedBackend(backend, {});
    const [target] = await createStoreWithSchema(graph, traced.backend, {
      revisionTracking: true,
    });
    const source = unwrap(
      await branch(
        target,
        () => Promise.resolve(createLocalSqliteBackend().backend),
        {
          id: asBranchId("adopted-apply-foreign-copy"),
        },
      ),
    );
    await source.store.nodes.Patient.create({ name: "Ada" }, { id: "p1" });
    const artifact = unwrap(await hostMerge.planMerge(target, [source]));

    const foreign = await foreignMerge();
    expect(foreign.applyMergePlanInTransaction).not.toBe(
      hostMerge.applyMergePlanInTransaction,
    );
    const { refusal, statements, witness } = await target.transaction(
      async (tx) => {
        const mark = traced.trace.length;
        const outcome = await foreign
          .applyMergePlanInTransaction(target, tx, artifact)
          .then(
            () => "applied",
            (error: unknown) =>
              error instanceof Error && "details" in error ?
                error.details
              : String(error),
          );
        const statements = traced.trace.slice(mark).map((call) => call.member);
        // The witness that the trace sees this transaction's statements.
        const witnessMark = traced.trace.length;
        await tx.nodes.Patient.count();
        return {
          refusal: outcome,
          statements,
          witness: traced.trace.slice(witnessMark).map((call) => call.member),
        };
      },
    );

    expect({
      refusal,
      statements,
      witness,
      patients: (await target.nodes.Patient.find()).map((node) => node.id),
    }).toEqual({
      refusal: { capability: "mergeTransactionStore" },
      statements: [],
      witness: ["countNodesByKind"],
      patients: [],
    });
    await backend.close();
  });
});
