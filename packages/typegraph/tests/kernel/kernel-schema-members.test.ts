/** KT-5(t): schema-write dispatch keys follow backend object presence. */
import { describe, expect, it } from "vitest";

import { createKernel, kernelRefusalOf } from "../../src/backend/kernel";
import type { Kernel, KernelOperation } from "../../src/backend/kernel/api";
import type { SchemaWriteTransactionBackend } from "../../src/backend/types";
import type { VectorSlot } from "../../src/query/dialect/vector-strategy";
import { createFakeBackend } from "./fake-backend";

const CHARGE = { effect: () => 0 };
const DDL = "CREATE TABLE kt_t (id integer)";
const SLOT: VectorSlot = {
  graphId: "g",
  nodeKind: "Person",
  fieldPath: "embedding",
  dimensions: 3,
  metric: "cosine",
  indexType: "none",
};
const KEYS = [
  "tableExists",
  "executeSchemaDdl",
  "deleteSchemaVectorSlotContribution",
] as const;

function setup(schemaWrite: boolean) {
  const fake = createFakeBackend({ schemaWrite });
  const kernel = createKernel({});
  const session = kernel.openGeneration(
    fake.backend,
    "transaction",
    "typegraph",
    "begin",
    fake.statements,
  );
  const operation = kernel.startCall(session, CHARGE, "write");
  return { fake, kernel, session, operation };
}

async function absentDispatches(
  kernel: Kernel,
  operation: KernelOperation,
): Promise<readonly string[]> {
  const codes: string[] = [];
  for (const key of KEYS) {
    let error: unknown;
    try {
      switch (key) {
        case "tableExists": {
          await kernel.dispatch(operation, key, "typegraph_nodes");
          break;
        }
        case "executeSchemaDdl": {
          await kernel.dispatch(operation, key, DDL);
          break;
        }
        case "deleteSchemaVectorSlotContribution": {
          await kernel.dispatch(operation, key, SLOT);
          break;
        }
      }
    } catch (error_) {
      error = error_;
    }
    codes.push(kernelRefusalOf(error)?.code ?? "not-refused");
  }
  return codes;
}

describe("KT-5(t) schema-write members", () => {
  // Mutant: missing optional keys invoke undefined or decoy bag members.
  it("(t1) refuses absent keys before wire or decoys, without dooming", async () => {
    const run = setup(false);
    for (const key of KEYS)
      expect(run.kernel.hasStatement(run.operation, key)).toBe(false);
    expect(await absentDispatches(run.kernel, run.operation)).toEqual([
      "MEMBER_ABSENT",
      "MEMBER_ABSENT",
      "MEMBER_ABSENT",
    ]);
    expect(run.fake.wire).toEqual([]);
    expect(run.fake.decoys).toEqual({
      catalogTableExists: 0,
      executeDdl: 0,
      optionalGetter: 0,
    });
    run.kernel.endCall(run.operation, "failure", "no");
    expect(run.kernel.view(run.session).doomed).toBe(false);
    const next = run.kernel.startCall(run.session, CHARGE, "read");
    await run.kernel.dispatch(next, "getNode", "g", "Person", "p");
    run.kernel.endCall(next, "ok", "no");
    await run.kernel.settle(run.session, "returned");
    await run.kernel.commit(run.session);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual(["getNode", "COMMIT"]);
  });

  // Mutant: schema keys are omitted from StatementMembers or routed to decoys.
  it("(t2) dispatches present keys to the own members in wire order", async () => {
    const run = setup(true);
    for (const key of KEYS)
      expect(run.kernel.hasStatement(run.operation, key)).toBe(true);
    await expect(
      run.kernel.dispatch(run.operation, "tableExists", "typegraph_nodes"),
    ).resolves.toBe(true);
    await expect(
      run.kernel.dispatch(run.operation, "executeSchemaDdl", DDL),
    ).resolves.toBeUndefined();
    const child = await run.kernel.openUnit(run.operation);
    await run.kernel.dispatch(
      child,
      "deleteSchemaVectorSlotContribution",
      SLOT,
    );
    await run.kernel.releaseUnit(child);
    run.kernel.endCall(run.operation, "ok", "no");
    await run.kernel.settle(run.session, "returned");
    await run.kernel.commit(run.session);
    expect(
      run.fake.wire
        .filter((entry) => entry.phase === "start")
        .map((entry) => entry.key),
    ).toEqual([
      "tableExists",
      "executeSchemaDdl",
      "SAVEPOINT",
      "deleteSchemaVectorSlotContribution",
      "RELEASE",
      "COMMIT",
    ]);
    expect(run.fake.committed).toEqual([
      { key: "executeSchemaDdl", args: [DDL] },
      { key: "deleteSchemaVectorSlotContribution", args: [SLOT] },
    ]);
    expect(run.fake.decoys).toEqual({
      catalogTableExists: 0,
      executeDdl: 0,
      optionalGetter: 0,
    });
  });

  // Mutant: override registration itself creates key presence.
  it("(t3) overrides cannot create an absent member", async () => {
    const absent = setup(false);
    let absentHits = 0;
    const absentOverlaid = absent.kernel.withOverrides(
      absent.operation,
      {
        executeSchemaDdl: async (next, ddl) => {
          absentHits += 1;
          return next(ddl);
        },
      },
      "restate",
    );
    expect(absent.kernel.hasStatement(absentOverlaid, "executeSchemaDdl")).toBe(
      false,
    );
    expect(await absentDispatches(absent.kernel, absentOverlaid)).toEqual([
      "MEMBER_ABSENT",
      "MEMBER_ABSENT",
      "MEMBER_ABSENT",
    ]);
    expect(absentHits).toBe(0);

    const present = setup(true);
    let presentHits = 0;
    const presentOverlaid = present.kernel.withOverrides(
      present.operation,
      {
        executeSchemaDdl: async (next, ddl) => {
          presentHits += 1;
          return next(ddl);
        },
      },
      "restate",
    );
    await present.kernel.dispatch(presentOverlaid, "executeSchemaDdl", DDL);
    expect(presentHits).toBe(1);
    expect(
      present.fake.wire.filter(
        (entry) => entry.key === "executeSchemaDdl" && entry.phase === "start",
      ),
    ).toHaveLength(1);
  });

  // Mutant: sessionSurface enumerates only GraphBackend's static keys.
  it("(t4) surfaces present keys and omits absent keys", async () => {
    const absent = setup(false);
    const absentSurface = absent.kernel.sessionSurface(absent.session);
    for (const key of KEYS)
      expect(typeof Reflect.get(absentSurface, key)).toBe("undefined");
    const present = setup(true);
    const surface = present.kernel.sessionSurface(present.session);
    for (const key of KEYS)
      expect(typeof Reflect.get(surface, key)).toBe("function");
    const before = present.fake.wire.length;
    await (surface as SchemaWriteTransactionBackend).executeSchemaDdl(DDL);
    expect(present.fake.wire.slice(before).map((entry) => entry.key)).toEqual([
      "executeSchemaDdl",
      "executeSchemaDdl",
    ]);
  });
});
