/**
 * A retraction transition composes writes through the transaction's own
 * surfaces (the fences, each fact close and reopen, each source flip). Those
 * writes are CHILDREN of the transition's operation: they belong to its root
 * call, so whatever per-root evidence that call keeps covers every leg.
 *
 * `enterOperation` is wrapped with a spy that calls through, as
 * `identity-operation-entry.test.ts` does, so the mints themselves are
 * watched: every operation a leg enters while the transition runs carries a
 * parent.
 *
 * Named mutation, verified to bite: drop the `parent` argument from the
 * `enterOperation(session, parent)` of `deleteNodeWithPolicy` in
 * `src/store/store.ts` (the surface runtime built by `buildSurface`). The
 * close leg then enters a root operation and the parent assertions fail.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { TransactionDoomedError } from "../src/errors";
import { createRetractionCapability } from "../src/provenance";
import type * as OperationScopeModule from "../src/store/operation-scope";
import { enterOperation } from "../src/store/operation-scope";
import { createTestBackend } from "./test-utils";

vi.mock("../src/store/operation-scope", async (importOriginal) => {
  const actual: typeof OperationScopeModule = await importOriginal();
  return { ...actual, enterOperation: vi.fn(actual.enterOperation) };
});

const enterOperationSpy = vi.mocked(enterOperation);

const POISONED_LABEL = "poisoned";

const Source = defineNode("Source", {
  schema: z
    .object({ label: z.string(), retracted: z.boolean().default(false) })
    .refine((props) => !(props.retracted && props.label === POISONED_LABEL), {
      message: "a poisoned source cannot be flipped",
    }),
});
const Fact = defineNode("Fact", { schema: z.object({ label: z.string() }) });
const Justification = defineNode("Justification", {
  schema: z.object({ label: z.string() }),
});
const premiseOf = defineEdge("premiseOf");
const derives = defineEdge("derives");
const graph = defineGraph({
  id: "provenance_composite_children",
  nodes: {
    Source: { type: Source },
    Fact: { type: Fact },
    Justification: { type: Justification },
  },
  edges: {
    premiseOf: { type: premiseOf, from: [Source], to: [Justification] },
    derives: { type: derives, from: [Justification], to: [Fact] },
  },
});
const config = {
  source: { kind: "Source" },
  justification: { kind: "Justification" },
  fact: { kinds: ["Fact"] },
  premiseOf: { kind: "premiseOf" },
  derives: { kind: "derives" },
} as const;

async function seededCapability(label: string) {
  const [store] = await createStoreWithSchema(graph, createTestBackend(), {
    history: true,
  });
  await store.nodes.Source.create({ label, retracted: false }, { id: "s" });
  const fact = await store.nodes.Fact.create({ label: "f" }, { id: "f" });
  await store.nodes.Justification.create({ label: "j" }, { id: "j" });
  await store.edges.premiseOf.create(
    { kind: "Source", id: "s" },
    { kind: "Justification", id: "j" },
    {},
  );
  await store.edges.derives.create(
    { kind: "Justification", id: "j" },
    { kind: "Fact", id: "f" },
    {},
  );
  return {
    store,
    fact,
    provenance: createRetractionCapability(store, config),
  };
}

/** Whether each operation entered since `since` was entered as a child. */
function parentsSince(since: number): readonly boolean[] {
  return enterOperationSpy.mock.calls
    .slice(since)
    .map(([, parent]) => parent !== undefined);
}

afterEach(() => {
  enterOperationSpy.mockClear();
});

describe("provenance transition legs are children of the transition", () => {
  it.each([
    { verb: "retract", expectedLegs: "fences, close, flip" },
    { verb: "unRetract", expectedLegs: "fences, flip, reopen" },
  ] as const)("$verb enters $expectedLegs as children", async ({ verb }) => {
    const { store, provenance } = await seededCapability("ordinary");
    const source = { kind: "Source", id: "s" } as const;
    if (verb === "unRetract") await provenance.retract(source);

    const entered = await store.transaction(async (tx) => {
      const since = enterOperationSpy.mock.calls.length;
      await provenance[verb](source, tx);
      return parentsSince(since);
    });

    expect(entered.length).toBeGreaterThanOrEqual(3);
    expect(entered).not.toContain(false);
  });

  it("dooms the transaction when a later leg fails before its first statement and the caller catches", async () => {
    const { store, fact, provenance } = await seededCapability(POISONED_LABEL);
    const source = { kind: "Source", id: "s" } as const;

    const outcome = await store
      .transaction(async (tx) => {
        const since = enterOperationSpy.mock.calls.length;
        const refused = await provenance.retract(source, tx).then(
          () => "retracted",
          (error: unknown) =>
            error instanceof Error ? error.name : "non-error",
        );
        expect(refused).toBe("ValidationError");
        expect(parentsSince(since)).not.toContain(false);
        await tx.nodes.Fact.create({ label: "after" }, { id: "after" });
        return "committed";
      })
      .then(
        (value) => value,
        (error: unknown) => error,
      );

    expect(outcome).toBeInstanceOf(TransactionDoomedError);
    expect(await store.nodes.Fact.getById(fact.id)).toBeDefined();
  });
});
