/**
 * Cross-backend contract of `store.erase()`: what it removes, what it leaves,
 * what it refuses before writing anything, and that a call that fails part-way
 * changes nothing. `erasure-audit.ts` scans every relation for a subject that
 * touches all of them; `store-erase-identity.ts` covers a graph with identity; `tests/formal/history-erasure.test.ts` interleaves the
 * call with readers of history.
 */
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  ConfigurationError,
  createStore,
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
  type GraphBackend,
  type GraphDef,
  partOf,
  RestrictedDeleteError,
  type Store,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { recordedInstantRevision } from "../../../src/core/temporal";
import {
  asBranchId,
  captureStoreOperationTarget,
  openProvenanceStore,
  operateStore,
  persistProvenanceRecords,
  readProvenance,
  readProvenanceStore,
  unwrap,
} from "../../../src/graph-merge";
import { inspectGraphStorage } from "../../../src/maintenance";
import { sql } from "../../../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  type CompiledRowsSql,
} from "../../../src/query/sql-intent";
import type { ErasureReport } from "../../../src/store-entry";
import { requireDefined } from "../../../src/utils/presence";
import { prefixedTableNames } from "../../helpers/traced-connection";
import { type IntegrationTestContext } from "./test-context";

const Album = defineNode("SeAlbum", {
  schema: z.object({ title: z.string() }),
});
const Track = defineNode("SeTrack", {
  schema: z.object({ title: z.string() }),
});
const Person = defineNode("SePerson", {
  schema: z.object({ name: z.string(), email: z.string() }),
});
const Vault = defineNode("SeVault", { schema: z.object({ name: z.string() }) });
const trackOf = defineEdge("seTrackOf", { schema: z.object({}) });
const knows = defineEdge("seKnows", {
  schema: z.object({ since: z.string() }),
});
const guards = defineEdge("seGuards", { schema: z.object({}) });

function buildGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      SeAlbum: { type: Album, onDelete: "cascade" },
      SeTrack: { type: Track, onDelete: "cascade" },
      SePerson: {
        type: Person,
        onDelete: "cascade",
        unique: [
          {
            name: "se_person_email",
            fields: ["email"],
            scope: "kind",
            collation: "binary",
          },
        ],
      },
      SeVault: { type: Vault, onDelete: "restrict" },
    },
    edges: {
      seTrackOf: {
        type: trackOf,
        from: [Track],
        to: [Album],
        cardinality: "one",
      },
      seKnows: { type: knows, from: [Person], to: [Person] },
      seGuards: { type: guards, from: [Person], to: [Vault] },
    },
    ontology: [partOf(Track, Album, { via: trackOf })],
  });
}

type EraseGraph = ReturnType<typeof buildGraph>;
type EraseStore = Store<EraseGraph> & Readonly<{ backend: GraphBackend }>;

let graphCounter = 0;
function nextGraphId(): string {
  graphCounter += 1;
  return `store_erase_${graphCounter}`;
}

const personId = (id: string) => asNodeId<typeof Person>(id);
const person = (id: string) =>
  ({ kind: "SePerson", id: personId(id) }) as const;

/** Every row of every relation of the store's graph, as text. */
export async function dumpGraph<G extends GraphDef>(
  store: Store<G> & Readonly<{ backend: GraphBackend }>,
  backend = store.backend,
): Promise<Readonly<Record<string, readonly string[]>>> {
  const { relations } = await inspectGraphStorage(store);
  const dump: Record<string, readonly string[]> = {};
  for (const { relation, table, rows: count } of relations) {
    if (count === 0) continue;
    const rows = await backend.execute<Readonly<Record<string, unknown>>>(
      asCompiledRowsSql(
        sql`SELECT * FROM ${sql.identifier(table)} WHERE graph_id = ${store.graphId}`,
      ),
    );
    dump[relation] = rows
      .map((row) =>
        JSON.stringify(row, (_key, value: unknown) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      )
      .toSorted();
  }
  return dump;
}

async function revisionOf(store: EraseStore): Promise<number> {
  return recordedInstantRevision(requireDefined(await store.recordedNow()));
}

/** Annalise in two versions, Bob, Cid, an edge each way for Annalise and one without her. */
async function seedPeople(store: EraseStore): Promise<void> {
  const people = store.nodes.SePerson;
  await people.create(
    { name: "Annalise", email: "annalise@x" },
    { id: personId("annalise") },
  );
  await people.create({ name: "Bob", email: "bob@x" }, { id: personId("bob") });
  await people.create({ name: "Cid", email: "cid@x" }, { id: personId("cid") });
  await store.edges.seKnows.create(
    person("annalise"),
    person("bob"),
    { since: "2001" },
    { id: "annalise-bob" },
  );
  await store.edges.seKnows.create(
    person("bob"),
    person("cid"),
    { since: "2002" },
    { id: "bob-cid" },
  );
  await store.edges.seKnows.create(
    person("cid"),
    person("annalise"),
    { since: "2000" },
    { id: "cid-annalise" },
  );
  await people.update(personId("annalise"), { name: "Annalise Two" });
}

/** A backend whose transactions ask `decide` what becomes of each statement. */
export function intercepting(
  backend: GraphBackend,
  decide: (text: string) => "run" | "skip" | "fail",
): GraphBackend {
  return deriveBackend(backend, {
    transaction: (run, options) =>
      backend.transaction(
        (transaction) =>
          run(
            deriveBackend(transaction, {
              execute: async <T>(query: CompiledRowsSql) => {
                const text = requireDefined(backend.compileSql)(query).sql;
                const decision = decide(text);
                if (decision === "fail") throw new Error("injected failure");
                if (decision === "skip") return [];
                return transaction.execute<T>(query);
              },
            }),
          ),
        options,
      ),
  });
}

/** What the report of a graph without identity counts there. */
const NO_IDENTITY_ROWS = {
  identityAssertions: 0,
  identityClosure: 0,
  identitySeparation: 0,
  recordedIdentityAssertions: 0,
  identityTransitions: 0,
} as const;

export function registerStoreEraseIntegrationTests(
  context: IntegrationTestContext,
): void {
  const createHistory = async (): Promise<EraseStore> =>
    (await context.createHistoryStore(
      buildGraph(nextGraphId()),
    )) as unknown as EraseStore;

  /** Stores what a merge with `persistProvenance` would, for a made-up branch. */
  const persistContributions = async (
    store: EraseStore,
    contributions: readonly (readonly [
      role: "node" | "edge",
      canonicalKind: string,
      canonicalId: string,
      sourceId: string,
    ])[],
  ): Promise<void> => {
    await persistProvenanceRecords(
      await openProvenanceStore(context.getBackend(), store.graphId),
      store.graphId,
      contributions.map(([role, canonicalKind, canonicalId, sourceId]) => ({
        role,
        canonicalKind,
        canonicalId,
        branchId: asBranchId("branch"),
        sourceId,
      })),
    );
  };

  /** A journal keeps entries for every graph of its database. */
  const installJournal = () =>
    context.createStore(buildGraph(nextGraphId()), { revisionTracking: true });

  describe("store.erase()", () => {
    it("removes a live node, its edges and their history, and reports it", async () => {
      await installJournal();
      const store = await createHistory();
      await seedPeople(store);
      const before = requireDefined(await store.recordedNow());

      const report: ErasureReport = await store.erase([
        person("annalise"),
        person("annalise"),
      ]);

      const floor = requireDefined(await store.recordedErasureFloor());
      expect(floor).toBe(await store.recordedNow());
      expect(recordedInstantRevision(floor)).toBe(
        recordedInstantRevision(before) + 1,
      );
      const { removed, ...rest } = report;
      expect(rest).toEqual({
        graphId: store.graphId,
        floor,
        subjects: { requested: 1, found: 1, cascadedParts: 0 },
        remaining: 0,
        notReached: [],
      });
      // Every write of the node and of its two edges left a journal entry.
      expect(removed.revisionChanges).toBeGreaterThanOrEqual(7);
      // Two versions of the node, and one of each edge.
      expect({ ...removed, revisionChanges: 0 }).toEqual({
        nodes: 1,
        edges: 2,
        uniques: 1,
        fulltext: 0,
        recordedNodes: 2,
        recordedEdges: 2,
        revisionChanges: 0,
        ...NO_IDENTITY_ROWS,
      });
      expect(JSON.stringify(report)).not.toContain("annalise");

      const past = store.asOfRecorded(before);
      expect(
        await past.nodes.SePerson.getById(personId("annalise")),
      ).toBeUndefined();
      expect(
        await past.edges.seKnows.getById("annalise-bob" as never),
      ).toBeUndefined();
      // Everyone else's history is whole.
      expect(await past.nodes.SePerson.getById(personId("bob"))).toMatchObject({
        name: "Bob",
      });
      expect(
        await past.edges.seKnows.getById("bob-cid" as never),
      ).toMatchObject({
        since: "2002",
      });
      expect(JSON.stringify(await dumpGraph(store))).not.toMatch(/annalise/i);
    });

    it("erases a node that was hard-deleted earlier, and then finds nothing", async () => {
      await installJournal();
      const store = await createHistory();
      await seedPeople(store);
      await store.nodes.SePerson.hardDelete(personId("annalise"));
      const deleted = await revisionOf(store);

      const report = await store.erase([person("annalise")]);

      expect(report).toMatchObject({
        subjects: { requested: 1, found: 1, cascadedParts: 0 },
        removed: {
          nodes: 0,
          edges: 0,
          uniques: 0,
          recordedNodes: 2,
          recordedEdges: 2,
        },
      });
      // The revision advances although only history was removed.
      expect(await revisionOf(store)).toBe(deleted + 1);
      // Nor any entry of an edge that was deleted with the node before.
      expect(report.removed.revisionChanges).toBeGreaterThanOrEqual(7);
      const erased = await dumpGraph(store);
      expect(JSON.stringify(erased)).not.toMatch(/annalise/i);

      expect(await store.erase([person("annalise"), person("nobody")])).toEqual(
        {
          ...report,
          subjects: { requested: 2, found: 0, cascadedParts: 0 },
          removed: {
            nodes: 0,
            edges: 0,
            uniques: 0,
            fulltext: 0,
            recordedNodes: 0,
            recordedEdges: 0,
            revisionChanges: 0,
            ...NO_IDENTITY_ROWS,
          },
        },
      );
      expect(await dumpGraph(store)).toEqual(erased);
    });

    it("erases a soft-deleted node", async () => {
      const store = await createHistory();
      await seedPeople(store);
      await store.nodes.SePerson.delete(personId("annalise"));

      const report = await store.erase([person("annalise")]);

      expect(report.subjects.found).toBe(1);
      expect(JSON.stringify(await dumpGraph(store))).not.toMatch(/annalise/i);
    });

    it("removes edge versions by endpoint, not by edge id", async () => {
      const store = await createHistory();
      await seedPeople(store);
      // The id of Annalise's edge is used again, between two others.
      await store.edges.seKnows.hardDelete("annalise-bob" as never);
      await store.edges.seKnows.create(
        person("cid"),
        person("bob"),
        { since: "2003" },
        { id: "annalise-bob" },
      );
      const before = requireDefined(await store.recordedNow());

      const report = await store.erase([person("annalise")]);

      expect(report.removed).toMatchObject({ edges: 1, recordedEdges: 2 });
      expect(
        await store
          .asOfRecorded(before)
          .edges.seKnows.getById("annalise-bob" as never),
      ).toMatchObject({ since: "2003" });
      expect(
        await store.edges.seKnows.getById("annalise-bob" as never),
      ).toMatchObject({ since: "2003" });
    });

    it("erases the parts it cascades to, and a part or a whole named with the other", async () => {
      const store = await createHistory();
      const seedAlbum = async (name: string) => {
        await store.nodes.SeAlbum.create({ title: name }, { id: name });
        for (const side of ["a", "b"]) {
          const id = `${name}-${side}`;
          await store.nodes.SeTrack.create(
            { title: id },
            { id, partOf: { whole: { kind: "SeAlbum", id: name as never } } },
          );
        }
      };
      await seedAlbum("longplay1");
      await seedAlbum("longplay2");
      await seedAlbum("longplay3");
      const before = requireDefined(await store.recordedNow());

      const cascaded = await store.erase([
        { kind: "SeAlbum", id: "longplay1" },
      ]);
      expect(cascaded).toMatchObject({
        subjects: { requested: 1, found: 1, cascadedParts: 2 },
        removed: { nodes: 3, edges: 2, recordedNodes: 3, recordedEdges: 2 },
      });

      const named = await store.erase([
        { kind: "SeTrack", id: "longplay2-a" },
        { kind: "SeAlbum", id: "longplay2" },
      ]);
      expect(named).toMatchObject({
        subjects: { requested: 2, found: 2, cascadedParts: 1 },
        removed: { nodes: 3, edges: 2, recordedNodes: 3, recordedEdges: 2 },
      });

      const dump = JSON.stringify(await dumpGraph(store));
      expect(dump).not.toMatch(/longplay[12]/);
      const past = store.asOfRecorded(before);
      for (const id of ["longplay3-a", "longplay3-b"])
        expect(await past.nodes.SeTrack.getById(id as never)).toBeDefined();
    });

    it("leaves a graph that older anchors are unbounded in and newer ones are not", async () => {
      const store = await createHistory();
      await seedPeople(store);
      const before = requireDefined(await store.lineageRevisionNow());
      await store.erase([person("annalise")]);
      const after = requireDefined(await store.lineageRevisionNow());
      await store.nodes.SePerson.create(
        { name: "Another Annalise", email: "annalise@x" },
        { id: personId("annalise") },
      );

      expect(await store.changesSince(before)).toEqual({ kind: "unbounded" });
      expect(await store.changesSince(after)).toMatchObject({
        kind: "keys",
        nodes: [{ kind: "SePerson", id: "annalise" }],
      });
      expect(
        await store.nodes.SePerson.getById(personId("annalise")),
      ).toMatchObject({ name: "Another Annalise" });
    });

    it("erases the history of a kind the graph no longer declares, and refuses its live rows", async () => {
      const wide = buildGraph(nextGraphId());
      const first = await context.createHistoryStore(wide);
      await first.nodes.SeVault.create({ name: "gone" }, { id: "gone" });
      await first.nodes.SeVault.create({ name: "kept" }, { id: "kept" });
      await first.nodes.SeVault.hardDelete("gone" as never);
      const narrow = defineGraph({
        id: wide.id,
        nodes: { SePerson: { type: Person } },
        edges: {},
      });
      const store = createStore(narrow, context.getBackend(), {
        history: true,
      });

      await expect(
        store.erase([{ kind: "SeVault", id: "kept" }]),
      ).rejects.toMatchObject({ code: "KIND_NOT_FOUND" });
      const report = await store.erase([{ kind: "SeVault", id: "gone" }]);
      expect(report).toMatchObject({
        subjects: { found: 1 },
        removed: { recordedNodes: 1 },
      });
    });

    it("counts journal entries of deleted edges that history never recorded", async () => {
      const graph = buildGraph(nextGraphId());
      const tracked = (await context.createStore(graph, {
        revisionTracking: true,
      })) as unknown as EraseStore;
      await seedPeople(tracked);
      // One edge is gone when history starts. The other is deleted after, as it
      // was, so no version of it is recorded either.
      await tracked.edges.seKnows.hardDelete("annalise-bob" as never);
      const store = (await context.createHistoryStore(
        graph,
      )) as unknown as EraseStore;
      await store.nodes.SePerson.hardDelete(personId("annalise"));

      const report = await store.erase([person("annalise")]);

      const { revisionChanges: entries = [], ...others } =
        await dumpGraph(store);
      expect(JSON.stringify(others)).not.toMatch(/annalise/i);
      const left = entries.filter((entry) => /annalise/i.test(entry));
      expect(left.length).toBeGreaterThan(0);
      expect(left.every((entry) => entry.includes("seKnows"))).toBe(true);
      expect(report.notReached).toEqual([
        { place: "unattributedJournalEntries", count: left.length },
      ]);
      // Known on every later call too, whatever that finds.
      const next = await store.erase([person("nobody")]);
      expect(next.notReached).toEqual(report.notReached);
    });

    it("counts stored operations and merge provenance it does not reach", async () => {
      const store = await createHistory();
      await seedPeople(store);
      unwrap(
        await operateStore(
          store,
          {
            target: await captureStoreOperationTarget(store),
            idempotencyKey: "rename",
            metadata: {},
            mutation: { name: "Annalise Three" },
          },
          async (tx) => {
            await tx.nodes.SePerson.update(personId("annalise"), {
              name: "Annalise Three",
            });
            return {};
          },
        ),
      );
      await persistContributions(store, [
        ["node", "SePerson", "annalise", "annalise"],
      ]);

      const { notReached } = await store.erase([person("annalise")]);

      expect(notReached).toEqual([
        { place: "storeOperations", count: 1 },
        { place: "provenanceSidecar", count: 1, naming: 1 },
      ]);
    });

    it("counts which merge contributions name what it erased", async () => {
      const store = await createHistory();
      await seedPeople(store);
      // Only its recorded version still names this edge's end.
      await store.edges.seKnows.hardDelete("annalise-bob" as never);
      await persistContributions(store, [
        ["node", "SePerson", "annalise", "other"],
        ["node", "SePerson", "bob", "annalise"],
        ["node", "SePerson", "never-held", "other"],
        ["edge", "seKnows", "cid-annalise", "other"],
        ["edge", "seKnows", "annalise-bob", "other"],
        ["edge", "seKnows", "bob-cid", "cid-annalise"],
        // None of these names an erased node or edge.
        ["node", "SePerson", "bob", "bob"],
        ["node", "SeVault", "annalise", "other"],
        ["node", "SePerson", "cid-annalise", "cid-annalise"],
        ["edge", "seKnows", "annalise", "annalise"],
        ["edge", "seKnows", "bob-cid", "bob-cid"],
      ]);
      const sidecar = async (...references: readonly string[]) => {
        const { notReached } = await store.erase(
          references.map((id) => person(id)),
        );
        return notReached;
      };

      const report = await sidecar("annalise", "never-held");
      expect(report).toEqual([
        { place: "provenanceSidecar", count: 11, naming: 6 },
      ]);
      // The graph no longer knows the edges, but the nodes are still named.
      expect(await sidecar("annalise", "never-held")).toEqual([
        { place: "provenanceSidecar", count: 11, naming: 3 },
      ]);
      expect(await sidecar("nobody")).toEqual([
        { place: "provenanceSidecar", count: 11, naming: 0 },
      ]);
    });

    it("counts merge contributions that name an erased composition part", async () => {
      const store = await createHistory();
      const album = await store.nodes.SeAlbum.create(
        { title: "Whole" },
        { id: "whole" },
      );
      const track = await store.nodes.SeTrack.create(
        { title: "Part" },
        { id: "part" },
      );
      await store.edges.seTrackOf.create(track, album);
      await persistContributions(store, [
        ["node", "SeTrack", "part", "other"],
        ["node", "SeTrack", "elsewhere", "other"],
      ]);

      const report = await store.erase([album]);

      expect(report).toMatchObject({
        subjects: { cascadedParts: 1 },
        notReached: [{ place: "provenanceSidecar", count: 2, naming: 1 }],
      });
    });

    it("leaves merge contributions that the sidecar's own store can remove", async () => {
      await installJournal();
      const store = await createHistory();
      await seedPeople(store);
      await persistContributions(store, [
        ["node", "SePerson", "annalise", "other"],
        ["node", "SePerson", "bob", "annalise"],
        ["edge", "seKnows", "cid-annalise", "other"],
        ["node", "SePerson", "bob", "bob"],
      ]);
      const first = await store.erase([person("annalise")]);

      // The steps of the erasure runbook, with published functions only.
      const sidecar = requireDefined(
        await readProvenanceStore(context.getBackend(), store.graphId),
      );
      const edgeIds = new Set(["annalise-bob", "cid-annalise"]);
      const contributions = await readProvenance(sidecar);
      const matching = contributions.filter((row) =>
        row.role === "edge" ?
          edgeIds.has(row.canonicalId) || edgeIds.has(row.sourceId)
        : row.sourceId === "annalise" ||
          (row.canonicalKind === "SePerson" && row.canonicalId === "annalise"),
      );
      expect(first.notReached).toEqual([
        { place: "provenanceSidecar", count: 4, naming: matching.length },
      ]);
      await sidecar.nodes.Provenance.bulkHardDelete(
        matching.map((row) => row.id),
      );

      const { notReached } = await store.erase([person("annalise")]);
      expect(notReached).toEqual([
        { place: "provenanceSidecar", count: 1, naming: 0 },
      ]);
      const sidecarStore = sidecar as unknown as EraseStore;
      const left = await dumpGraph(sidecarStore, context.getBackend());
      expect(JSON.stringify(left)).not.toMatch(/annalise/i);
      const { revisionChanges: entries } = left;
      // The journal keeps each removed contribution's id, which is a hash.
      expect(JSON.stringify(entries)).toContain(requireDefined(matching[0]).id);

      // Clearing the sidecar removes the journal entries too, and it opens again.
      await sidecar.clear();
      const cleared = Object.keys(
        await dumpGraph(sidecarStore, context.getBackend()),
      );
      expect(cleared).not.toContain("nodes");
      expect(cleared).not.toContain("revisionChanges");
      const reopened = await openProvenanceStore(
        context.getBackend(),
        store.graphId,
      );
      expect(await readProvenance(reopened)).toEqual([]);
    });

    it("changes nothing when a statement after the history is removed fails", async () => {
      const graph = buildGraph(nextGraphId());
      const store = (await context.createHistoryStore(
        graph,
      )) as unknown as EraseStore;
      await seedPeople(store);
      const before = await dumpGraph(store);
      let removedHistory = false;
      const failing = createStore(
        graph,
        intercepting(context.getBackend(), (text) => {
          removedHistory ||= text.includes(
            'DELETE FROM "typegraph_recorded_nodes"',
          );
          return text.includes('SET "erasure_floor"') ? "fail" : "run";
        }),
        { history: true },
      );

      await expect(failing.erase([person("annalise")])).rejects.toThrow(
        "injected failure",
      );

      expect(removedHistory).toBe(true);
      expect(await dumpGraph(store)).toEqual(before);
      expect(await store.recordedErasureFloor()).toBeUndefined();
    });

    it("rolls back when a removal leaves rows behind", async () => {
      const graph = buildGraph(nextGraphId());
      const store = (await context.createHistoryStore(
        graph,
      )) as unknown as EraseStore;
      await seedPeople(store);
      const before = await dumpGraph(store);
      const skipping = createStore(
        graph,
        intercepting(context.getBackend(), (text) =>
          text.includes('DELETE FROM "typegraph_recorded_edges"') ? "skip" : (
            "run"
          ),
        ),
        { history: true },
      );

      await expect(skipping.erase([person("annalise")])).rejects.toMatchObject({
        code: "DATABASE_OPERATION_ERROR",
        details: { operation: "erase" },
      });

      expect(await dumpGraph(store)).toEqual(before);
    });

    it("refuses a restricted node before its first write, whatever kinds precede it", async () => {
      const graph = buildGraph(nextGraphId());
      const connection = await context.openTracedConnection([
        prefixedTableNames(`se_${String(process.pid)}`),
      ]);
      try {
        const [store] = await createStoreWithSchema(
          graph,
          requireDefined(connection.backends[0]),
          { history: true },
        );
        await seedPeople(store as unknown as EraseStore);
        await store.nodes.SeVault.create({ name: "vault" }, { id: "vault" });
        await store.edges.seGuards.create(
          person("bob"),
          { kind: "SeVault", id: "vault" as never },
          {},
          { id: "bob-vault" },
        );
        const before = await store.recordedNow();
        connection.reset();

        await expect(
          store.erase([person("annalise"), { kind: "SeVault", id: "vault" }]),
        ).rejects.toThrow(RestrictedDeleteError);

        expect(
          connection
            .statements()
            .map(({ text }) => text)
            .filter((text) =>
              /^\s*(?:WITH[\s\S]*)?\b(?:DELETE|UPDATE)\b(?! OF)/i.test(text),
            ),
        ).toEqual([]);
        expect(await store.recordedNow()).toBe(before);
        // With the edge's other end named first, the edge is gone by then.
        await store.erase([person("bob"), { kind: "SeVault", id: "vault" }]);
      } finally {
        await connection.close();
      }
    });

    it("refuses a store without history, before any statement", async () => {
      const graph = buildGraph(nextGraphId());
      const live = await context.createStore(graph, { revisionTracking: true });
      const plain = await context.createStore(graph);

      for (const store of [live, plain]) {
        await expect(store.erase([person("annalise")])).rejects.toMatchObject({
          constructor: ConfigurationError,
          details: { code: "ERASURE_REQUIRES_HISTORY" },
        });
      }
    });

    it("refuses a session that cannot show it reads past the graph lock", async () => {
      const graph = buildGraph(nextGraphId());
      const store = (await context.createHistoryStore(
        graph,
      )) as unknown as EraseStore;
      await seedPeople(store);
      const before = await dumpGraph(store);
      const backend = context.getBackend();
      const snapshot = createStore(
        graph,
        deriveBackend(backend, {
          transaction: (run, options) =>
            backend.transaction(run, {
              ...options,
              isolationLevel: "repeatable_read",
            }),
        }),
        { history: true },
      );

      const outcome = await snapshot
        .erase([person("annalise")])
        .then((report) => report.subjects.found, String);
      // SQLite has one writer at a time: the transaction reads what the last
      // one left. Elsewhere capture, which has the same rule, refuses first.
      const erases = store.backend.dialect === "sqlite";
      expect(String(outcome)).toContain(
        erases ? "1" : "requires read_committed isolation",
      );
      const after = await dumpGraph(store);
      expect(isDeepStrictEqual(after, before)).toBe(!erases);
    });
  });
}
