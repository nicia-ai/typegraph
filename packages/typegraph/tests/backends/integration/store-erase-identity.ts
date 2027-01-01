/**
 * Cross-backend contract of `store.erase()` on a graph with Operational
 * Identity: which identity rows go, which class the nodes that stay are in, and
 * how replay and the other readers of the transition log report what is missing.
 *
 * The subject's id is long and distinctive, so a scan of every row of the graph
 * for it finds the subject and nothing else.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStore,
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type GraphBackend,
  type Store,
} from "../../../src";
import {
  asRecordedInstant,
  createRecordedInstant,
  recordedInstantOwner,
  recordedInstantRevision,
  recordedInstantWallTime,
} from "../../../src/core/temporal";
import { asBranchId, branch, merge, unwrap } from "../../../src/graph-merge";
import { pruneIdentityTransitions } from "../../../src/identity-entry";
import { ReadSetUnverifiableError } from "../../../src/index";
import { exportGraph, importGraph } from "../../../src/interchange";
import { getActiveSchema, migrateSchema } from "../../../src/schema";
import { requireDefined } from "../../../src/utils/presence";
import { completenessReason } from "../../identity-history-completeness";
import { dumpGraph, intercepting } from "./store-erase";
import { type IntegrationTestContext } from "./test-context";

const Person = defineNode("SeiPerson", {
  schema: z.object({ name: z.string() }),
});
const Alias = defineNode("SeiAlias", {
  schema: z.object({ name: z.string() }),
});

function buildGraph(id: string, sameIdAcrossKinds: "fold" | "ignore") {
  return defineGraph({
    id,
    nodes: { SeiPerson: { type: Person }, SeiAlias: { type: Alias } },
    edges: {},
    identity: { sameIdAcrossKinds },
  });
}
/** The same graph with its identity disabled. */
function withoutIdentity(id: string) {
  return defineGraph({
    id,
    nodes: { SeiPerson: { type: Person }, SeiAlias: { type: Alias } },
    edges: {},
  });
}

type IdentityGraph = ReturnType<typeof buildGraph>;
type IdentityStore = Store<IdentityGraph> & Readonly<{ backend: GraphBackend }>;

let graphCounter = 0;
function nextGraphId(): string {
  graphCounter += 1;
  return `store_erase_identity_${graphCounter}`;
}

const person = (id: string) => ({ kind: "SeiPerson", id }) as never;
/** Sorts before every other person, so it is the canonical member of its class. */
const SUBJECT_ID = "a-maximiliana-featherstonehaugh";
const SUBJECT = person(SUBJECT_ID);
const LEFT = person("left");
const RIGHT = person("right");
const RIVAL = person("rival");
const PEOPLE = [SUBJECT_ID, "left", "right", "rival", "near", "far"] as const;

async function membersOf(
  store: Pick<IdentityStore, "identity">,
  ref: never,
): Promise<readonly string[]> {
  const members = await store.identity.membersOf(ref);
  return members.map((member) => String(member.id)).toSorted();
}

/** Left and right are one person only through the subject, and the rival is another. */
async function seedClasses(store: IdentityStore): Promise<void> {
  for (const id of PEOPLE)
    await store.nodes.SeiPerson.create({ name: id }, { id: id });
  await store.identity.assertSame(LEFT, SUBJECT);
  await store.identity.assertSame(SUBJECT, RIGHT);
  await store.identity.assertDifferent(SUBJECT, RIVAL);
  await store.identity.assertSame(person("near"), person("far"));
}

/** The relations with a row that names `text`. */
async function naming(
  store: IdentityStore,
  text: string,
): Promise<readonly string[]> {
  return Object.entries(await dumpGraph(store))
    .filter(([, rows]) => rows.some((row) => row.includes(text)))
    .map(([relation]) => relation)
    .toSorted();
}

/** The live closure and separation, which hold no generated ids or times. */
async function derivedRows(store: IdentityStore): Promise<readonly string[]> {
  const dump = await dumpGraph(store);
  return [
    ...(dump["identityClosure"] ?? []),
    ...(dump["identitySeparation"] ?? []),
  ].map((row) => row.replaceAll(store.graphId, "graph"));
}

export function registerStoreEraseIdentityIntegrationTests(
  context: IntegrationTestContext,
): void {
  const openStore = async (
    sameIdAcrossKinds: "fold" | "ignore" = "ignore",
  ): Promise<IdentityStore> =>
    (await context.createHistoryStore(
      buildGraph(nextGraphId(), sameIdAcrossKinds),
    )) as unknown as IdentityStore;

  describe("store.erase() on a graph with identity", () => {
    it.each(["live", "hardDelete", "delete"] as const)(
      "erases a %s subject and leaves the others as hardDelete() does",
      async (earlier) => {
        const store = await openStore();
        await seedClasses(store);
        const linked = requireDefined(await store.recordedNow());
        expect(await membersOf(store, LEFT)).toEqual([
          SUBJECT_ID,
          "left",
          "right",
        ]);
        expect(await store.identity.areDifferent(LEFT, RIVAL)).toBe(true);
        expect(await naming(store, SUBJECT_ID)).toEqual(
          expect.arrayContaining([
            "identityAssertions",
            "identityClosure",
            "identitySeparation",
            "identityTransitions",
            "recordedIdentityAssertions",
          ]),
        );
        if (earlier !== "live")
          await store.nodes.SeiPerson[earlier](SUBJECT_ID as never);

        const { removed, remaining } = await store.erase([SUBJECT]);

        expect(remaining).toBe(0);
        expect(removed).toMatchObject({
          identityAssertions: earlier === "hardDelete" ? 0 : 3,
          // The subject labels its class of three, and its own separation.
          identityClosure: earlier === "live" ? 3 : 0,
          identitySeparation: earlier === "live" ? 1 : 0,
          recordedIdentityAssertions: earlier === "delete" ? 6 : 3,
        });
        expect(removed.identityTransitions).toBeGreaterThanOrEqual(3);
        expect(await naming(store, SUBJECT_ID)).toEqual([]);

        const deleted = await openStore();
        await seedClasses(deleted);
        await deleted.nodes.SeiPerson.hardDelete(SUBJECT_ID as never);
        expect(await derivedRows(store)).toEqual(await derivedRows(deleted));
        for (const ref of [LEFT, RIGHT, RIVAL])
          expect(await membersOf(store, ref)).toEqual(
            await membersOf(deleted, ref),
          );
        expect(await store.identity.areDifferent(LEFT, RIVAL)).toBe(false);

        // The link is gone from the past too, and only the subject's links are.
        const past = store.asOfRecorded(linked);
        expect(await membersOf(past as never, LEFT)).toEqual(["left"]);
        expect(await membersOf(past as never, person("near"))).toEqual([
          "far",
          "near",
        ]);
      },
    );

    it("keeps a class that holds without the subject, and erases linked nodes together", async () => {
      const store = await openStore();
      await seedClasses(store);
      await store.identity.assertSame(LEFT, RIGHT);

      await store.erase([SUBJECT]);

      expect(await membersOf(store, LEFT)).toEqual(["left", "right"]);
      expect(await naming(store, SUBJECT_ID)).toEqual([]);

      const { removed } = await store.erase([person("near"), person("far")]);
      // One assertion between the two, in one version and its closing one.
      expect(removed.identityAssertions).toBe(1);
      expect(removed.identityClosure).toBe(2);
      for (const id of ["near", "far"])
        expect(
          Object.values(await dumpGraph(store))
            .flat()
            .filter((row) => row.includes(`"${id}"`)),
        ).toEqual([]);
    });

    it.each(["live", "hardDelete"] as const)(
      "removes an entry that names a %s subject only through an assertion",
      async (earlier) => {
        const store = await openStore();
        const last = "z-maximiliana-featherstonehaugh";
        for (const id of ["one", "two", last])
          await store.nodes.SeiPerson.create({ name: id }, { id: id });
        await store.identity.assertSame(person("one"), person("two"));
        const { assertion } = await store.identity.assertSame(
          person("two"),
          person(last),
        );
        expect(await naming(store, assertion.id)).toContain(
          "identityTransitions",
        );

        if (earlier === "hardDelete")
          await store.nodes.SeiPerson.hardDelete(last as never);

        const { removed } = await store.erase([person(last)]);

        // The entry of the assertion and the one of its detach.
        expect(removed.identityTransitions).toBe(2);
        for (const text of [last, assertion.id])
          expect(await naming(store, text)).toEqual([]);
        // What only the others did is still explained.
        const { transitions } = await store.identity.transitionsOf(
          person("one"),
        );
        expect(transitions.map(({ cause }) => cause)).toEqual(["assert"]);
        expect(await membersOf(store, person("one"))).toEqual(["one", "two"]);
      },
    );

    it("finds a node that only a restored entry names", async () => {
      const source = await openStore();
      await seedClasses(source);
      await source.nodes.SeiPerson.hardDelete(SUBJECT_ID as never);
      const archive = await exportGraph(source, { identityMode: "archival" });
      const target = await openStore();
      await importGraph(target, archive, { onConflict: "skip" });
      expect(await naming(target, SUBJECT_ID)).toEqual(["identityTransitions"]);

      const { subjects } = await target.erase([SUBJECT, person("nobody")]);

      expect(subjects.found).toBe(1);
      expect(await naming(target, SUBJECT_ID)).toEqual([]);
    });

    it("separates a kind folded by id only", async () => {
      const store = await openStore("fold");
      await store.nodes.SeiPerson.create({ name: "one" }, { id: "shared" });
      await store.nodes.SeiAlias.create({ name: "two" }, { id: "shared" });
      const alias = { kind: "SeiAlias", id: "shared" } as never;
      expect(await store.identity.membersOf(alias)).toHaveLength(2);

      const { removed } = await store.erase([person("shared")]);

      expect(removed.nodes).toBe(1);
      expect(await store.identity.membersOf(alias)).toEqual([
        { kind: "SeiAlias", id: "shared" },
      ]);
      expect(
        Object.values(await dumpGraph(store))
          .flat()
          .filter((row) => row.includes("SeiPerson")),
      ).toHaveLength(1);
      const { completeness } = await store.identity.transitionsOf(alias);
      expect(completeness).toMatchObject({
        status: "partial",
        reasons: [{ reason: "erased" }],
      });
    });

    it("removes an entry whose decision names the subject", async () => {
      const store = await openStore();
      await store.nodes.SeiPerson.create(
        { name: "subject" },
        { id: SUBJECT_ID },
      );
      const source = unwrap(
        await branch(store, () => context.createIsolatedBackend(), {
          id: asBranchId(SUBJECT_ID),
        }),
      );
      for (const id of ["one", "two"])
        await source.store.nodes.SeiPerson.create({ name: id }, { id: id });
      await source.store.identity.assertSame(person("one"), person("two"));
      unwrap(await merge(store, [source]));
      await source.close();
      expect(await naming(store, SUBJECT_ID)).toContain("identityTransitions");

      const { removed } = await store.erase([SUBJECT]);

      expect(removed.identityTransitions).toBe(1);
      expect(removed.recordedIdentityAssertions).toBe(0);
      expect(await naming(store, SUBJECT_ID)).toEqual([]);
      // The assertion is between others, so it stays.
      expect(await membersOf(store, person("one"))).toEqual(["one", "two"]);
    });

    it("reports a range below the erasure as incomplete, and one after it as whole", async () => {
      const store = await openStore();
      await seedClasses(store);
      const before = requireDefined(await store.recordedNow());
      const whole = await store.identity.replay(LEFT);
      expect(whole.completeness).toEqual({ status: "complete" });

      const { floor } = await store.erase([SUBJECT]);
      const erased = { reason: "erased", floor };
      await store.identity.assertSame(LEFT, RIGHT);
      const after = requireDefined(await store.recordedNow());

      for (const fromRecorded of [undefined, before, floor]) {
        for (const page of [
          await store.identity.replay(LEFT, { fromRecorded }),
          await store.identity.transitionsOf(LEFT, { fromRecorded }),
        ]) {
          expect(page.completeness).toEqual({
            status: "partial",
            reasons: [erased],
          });
        }
      }
      // A range that ends below the floor is reported, not refused.
      const ended = await store.identity.replay(LEFT, { toRecorded: before });
      expect(ended.steps).toEqual([]);
      expect(completenessReason(ended, "erased")).toEqual(erased);
      const { steps, completeness } = await store.identity.replay(LEFT, {
        fromRecorded: after,
      });
      expect(completeness).toEqual({ status: "complete" });
      expect(
        steps.map((step) => [step.before.length, step.after.length]),
      ).toEqual([[1, 2]]);

      // A prune keeps its own account of what it removed.
      await pruneIdentityTransitions(store, { beforeRecorded: after });
      const pruned = await store.identity.transitionsOf(LEFT);
      expect(completenessReason(pruned, "erased")).toEqual(erased);
      expect(completenessReason(pruned, "retention-truncated")).toBeDefined();
    });

    it("is unbounded to a lineage reader and a read-set fence below the floor", async () => {
      const store = await openStore();
      await seedClasses(store);
      const before = requireDefined(await store.lineageRevisionNow());
      await store.erase([SUBJECT]);
      const at = requireDefined(await store.lineageRevisionNow());
      const readSet = (anchor: typeof at) =>
        store.transaction((tx) =>
          tx.assertUnchangedSince(anchor, [{ node: LEFT }]),
        );

      expect(await store.changesSince(before)).toEqual({ kind: "unbounded" });
      expect(await store.changesSince(at)).toMatchObject({ kind: "keys" });
      await expect(readSet(before)).rejects.toThrow(ReadSetUnverifiableError);
      await expect(readSet(at)).resolves.toBeUndefined();
    });

    it("carries the erasure into an archive, and removes entries an archive brought", async () => {
      const source = await openStore();
      await seedClasses(source);
      const archive = await exportGraph(source, { identityMode: "archival" });
      const target = await openStore();
      const imported = await importGraph(target, archive, {
        onConflict: "skip",
      });
      expect(imported.errors).toEqual([]);
      const restored = await target.identity.transitionsOf(RIVAL);
      expect(restored.completeness.status).toBe("partial");
      const sourceRevision = recordedInstantRevision(
        requireDefined(await source.recordedNow()),
      );
      const revision = recordedInstantRevision(
        requireDefined(await target.recordedNow()),
      );
      expect(sourceRevision).toBeGreaterThan(revision + 1);

      const { floor, removed } = await target.erase([SUBJECT]);

      expect(removed.identityTransitions).toBeGreaterThanOrEqual(3);
      expect(await naming(target, SUBJECT_ID)).toEqual([]);
      // The removed entries keep the source's revisions, above the floor here.
      const afterFloor = createRecordedInstant(
        recordedInstantRevision(requireDefined(floor)) + 1,
        recordedInstantWallTime(requireDefined(floor)),
        recordedInstantOwner(requireDefined(floor)),
      );
      const page = await target.identity.transitionsOf(LEFT, {
        fromRecorded: afterFloor,
      });
      expect(completenessReason(page, "erased")).toBeUndefined();
      const cut = completenessReason(page, "restored-retention-truncated");
      expect(
        recordedInstantRevision(asRecordedInstant(requireDefined(cut).before)),
      ).toBeGreaterThan(recordedInstantRevision(requireDefined(floor)) + 1);

      await source.erase([SUBJECT]);
      const erasedArchive = await exportGraph(source, {
        identityMode: "archival",
      });
      const sourceFloor = requireDefined(await source.recordedErasureFloor());
      expect(erasedArchive.identity).toMatchObject({
        retention: {
          prunedBeforeRevision: recordedInstantRevision(sourceFloor) + 1,
          prunedBeforeRecordedAt: recordedInstantWallTime(sourceFloor),
        },
      });
    });

    it("erases dormant assertions of a graph whose identity was disabled", async () => {
      const store = await openStore();
      await seedClasses(store);
      const [ended] = await store.identity.assertionsOf(person("near"));
      await store.identity.retractAssertion(requireDefined(ended).id);
      const disabledGraph = withoutIdentity(store.graphId);
      const version = async () =>
        requireDefined(await getActiveSchema(store.backend, store.graphId))
          .version;
      await migrateSchema(context.getBackend(), disabledGraph, await version());
      const [disabled] = await createStoreWithSchema(
        disabledGraph,
        context.getBackend(),
        { history: true },
      );
      // Nothing detaches a node while identity is off. A current assertion of a
      // missing node keeps identity from being enabled again.
      for (const id of [SUBJECT_ID, "near"])
        await disabled.nodes.SeiPerson.hardDelete(id as never);
      expect(await naming(store, "near")).toContain("identityAssertions");

      const { removed } = await disabled.erase([SUBJECT]);

      expect(removed).toMatchObject({
        identityAssertions: 3,
        identityClosure: 3,
        identitySeparation: 1,
        recordedIdentityAssertions: 3,
        nodes: 0,
      });
      expect(await naming(store, SUBJECT_ID)).toEqual([]);

      await migrateSchema(
        context.getBackend(),
        buildGraph(store.graphId, "ignore"),
        await version(),
      );
      const [enabled] = await createStoreWithSchema(
        buildGraph(store.graphId, "ignore"),
        context.getBackend(),
        { history: true },
      );
      expect(await membersOf(enabled, LEFT)).toEqual(["left"]);
      // The ended assertion of a node that was deleted while identity was off.
      const late = await enabled.erase([person("near")]);
      expect(late.removed.identityAssertions).toBe(1);
      expect(
        Object.values(await dumpGraph(store))
          .flat()
          .filter((row) => row.includes('"near"')),
      ).toEqual([]);
      expect(await membersOf(enabled, person("far"))).toEqual(["far"]);
    });

    it.each([
      "typegraph_recorded_identity_assertions",
      "typegraph_identity_transitions",
      "typegraph_identity_assertions",
    ])("rolls back when it leaves rows in %s", async (table) => {
      const store = await openStore();
      await seedClasses(store);
      if (table === "typegraph_identity_assertions") {
        await migrateSchema(
          context.getBackend(),
          withoutIdentity(store.graphId),
          requireDefined(await getActiveSchema(store.backend, store.graphId))
            .version,
        );
      }
      const before = await dumpGraph(store);
      const skipping = createStore(
        table === "typegraph_identity_assertions" ?
          withoutIdentity(store.graphId)
        : store.graph,
        intercepting(context.getBackend(), (text) =>
          text.includes(`DELETE FROM "${table}"`) ? "skip" : "run",
        ),
        { history: true },
      );

      await expect(skipping.erase([SUBJECT])).rejects.toMatchObject({
        code: "DATABASE_OPERATION_ERROR",
        details: { operation: "erase" },
      });

      expect(await dumpGraph(store)).toEqual(before);
    });
  });
}
