import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { deriveBackend } from "../../../src/backend/derive-backend";
import { registerSavepointlessSession } from "../../../src/backend/session-savepoint";
import { snapshotExportContention } from "../../../src/backend/transaction-resource";
import { recordedInstantRevision } from "../../../src/core";
import {
  ConfigurationError,
  DatabaseOperationError,
} from "../../../src/errors";
import { type IdentityTransferAssertion } from "../../../src/identity/service";
import { IdentityEndpointValidityError } from "../../../src/identity-entry";
import type * as InterchangeModule from "../../../src/interchange";
import {
  exportGraph,
  exportGraphStream,
  FORMAT_VERSION,
  importGraph,
  importGraphStream,
} from "../../../src/interchange";
import { storeBackend, storeRuntime } from "../../../src/store/runtime-port";
import { type Store } from "../../../src/store/store";
import { requireDefined } from "../../../src/utils/presence";
import {
  createTestBackend,
  expectAuditedBackend,
  matchingArray,
  matchingObject,
} from "../../test-utils";
import { type IntegrationTestContext } from "./test-context";

/**
 * Identity interchange parity.
 *
 * Identity import was covered only by SQLite-backed unit tests, yet its
 * correctness turns on values that cross the driver boundary: assertion
 * validity instants are compared as canonical ISO strings, while a driver may
 * hand back a `Date` (PostgreSQL) or a zoneless string depending on dialect. An
 * idempotent re-import, which decides "already imported" by comparing stored
 * `valid_from`/`valid_to` against the document, is the assertion that fails
 * first when canonicalization regresses on one backend.
 *
 * Source and target graphs are normally separate `graph_id`s on the same
 * per-test backend. The streaming snapshot case picks its target with
 * {@link createStreamingImportTarget}: same backend where the engine can write
 * while the export's snapshot transaction is open, an independent backend
 * where it cannot.
 */
const InterchangePerson = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const InterchangeAuthor = defineNode("Author", {
  schema: z.object({ penName: z.string() }),
});

function identityInterchangeGraph(id: string) {
  return defineGraph({
    id,
    nodes: {
      Person: { type: InterchangePerson },
      Author: { type: InterchangeAuthor },
    },
    edges: {},
    identity: { sameIdAcrossKinds: "fold" },
  });
}

const identityInterchangeSourceGraph = identityInterchangeGraph(
  "identity_interchange_source",
);
const identityInterchangeTargetGraph = identityInterchangeGraph(
  "identity_interchange_target",
);

const HOUR_MS = 60 * 60 * 1000;

/** What a window-end node update another copy imports comes to. */
type ForeignWindowEndImport =
  | Readonly<{
      errors: readonly unknown[];
      nodes: Readonly<{ created: number; updated: number; skipped: number }>;
    }>
  | Readonly<{ refused: unknown }>;
const CANONICAL_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Ref = Readonly<{ kind: string; id: string }>;

function isoAt(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/** Orders endpoints by code point, as the interchange format requires. */
function orderPair(left: Ref, right: Ref): readonly [Ref, Ref] {
  const byKind =
    left.kind < right.kind ? -1
    : left.kind > right.kind ? 1
    : 0;
  const order =
    byKind === 0 ?
      left.id < right.id ? -1
      : left.id > right.id ? 1
      : 0
    : byKind;
  return order <= 0 ? [left, right] : [right, left];
}

function transfer(
  id: string,
  first: Ref,
  second: Ref,
  validFrom: string,
  validTo?: string,
): IdentityTransferAssertion {
  const [a, b] = orderPair(first, second);
  return {
    id,
    relation: "same",
    a,
    b,
    validFrom,
    ...(validTo === undefined ? {} : { validTo }),
  };
}

async function seedSource(context: IntegrationTestContext) {
  const store = await context.createStore(identityInterchangeSourceGraph);
  // `createStreamingImportTarget` below picks this suite's import target by
  // asking `snapshotExportContention`, which answers `undefined` both for a
  // genuinely independent backend and for one nobody audited — the same answer
  // for opposite situations. So the fixture states which one it is in: an
  // unaudited fixture would silently route every lane down the independent
  // branch and the suite would still be green.
  expectAuditedBackend(storeBackend(store));
  const alice = await store.nodes.Person.create(
    { name: "Alice" },
    { id: "alice" },
  );
  const author = await store.nodes.Author.create(
    { penName: "A." },
    { id: "author" },
  );
  const bob = await store.nodes.Person.create({ name: "Bob" }, { id: "bob" });
  return {
    store,
    alice,
    author,
    bob,
    // The identity read API takes graph-typed refs; the interchange format
    // speaks plain ones.
    aliceRef: { kind: "Person", id: alice.id } satisfies Ref,
    authorRef: { kind: "Author", id: author.id } satisfies Ref,
  };
}

/**
 * A store the suite's snapshot export can legally be streamed into.
 *
 * `importGraphStream` refuses a target that shares the source's SERIALIZED
 * database connection: the export's repeatable-read transaction holds that one
 * connection for its whole life, so the import could never take the writer
 * lock. That is true of SQLite and of PGlite (one in-process instance), and
 * `snapshotExportContention` — the same predicate the refusal itself consults —
 * is what says so.
 *
 * A pooled PostgreSQL backend is NOT serialized: the export transaction and
 * the import's writes take different connections from the pool. Those suites
 * therefore import into a second graph id on the SUITE'S OWN backend, so
 * PostgreSQL is exercised as the import TARGET. Unconditionally importing into
 * a fresh in-memory SQLite backend, as this used to, silently reduced every
 * backend's target coverage to SQLite.
 */
async function createStreamingImportTarget(
  context: IntegrationTestContext,
): Promise<Store<typeof identityInterchangeTargetGraph>> {
  const backend = context.getBackend();
  if (snapshotExportContention(backend, backend) === undefined) {
    return context.createStore(identityInterchangeTargetGraph);
  }
  const [target] = await createStoreWithSchema(
    identityInterchangeTargetGraph,
    createTestBackend(),
  );
  return target;
}

/** A one-node document stating that node's window end. */
function windowEndDocument(
  ref: Ref,
  properties: Record<string, unknown>,
  validTo: string,
) {
  return {
    formatVersion: FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    source: { type: "external" as const },
    nodes: [{ ...ref, properties, validTo }],
    edges: [],
  };
}

/** A same-id fold class: Person and Author both named `shared`. */
async function makeFoldClass(context: IntegrationTestContext, graphId: string) {
  const store = await context.createHistoryStore(
    identityInterchangeGraph(graphId),
  );
  await store.nodes.Person.create({ name: "S" }, { id: "shared" });
  await store.nodes.Author.create({ penName: "S" }, { id: "shared" });
  return store;
}

/**
 * How many `window-end` transitions the fold class records once `endWindow`
 * has ended the Person member's window.
 */
async function windowEndTransitions(
  context: IntegrationTestContext,
  graphId: string,
  endWindow: (
    store: Awaited<ReturnType<typeof makeFoldClass>>,
    validTo: string,
  ) => Promise<void>,
): Promise<number> {
  const store = await makeFoldClass(context, graphId);
  await endWindow(store, isoAt(24 * HOUR_MS));
  const history = await store.identity.transitionsOf({
    kind: "Author",
    id: "shared",
  });
  return history.transitions.filter(
    (transition) => transition.cause === "window-end",
  ).length;
}

export function registerIdentityImportIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("Operational Identity interchange", () => {
    it("imports identity into a history store from another copy of the library", async () => {
      // Another copy's importer: the registry is reset so the interchange
      // module tree evaluates afresh, as an ES module and a CommonJS build of
      // one release do in one process. It reaches the Store through the
      // runtime port's global symbol and hands the import to the Store's own
      // copy, which opens the write transaction through its capture overlay.
      vi.resetModules();
      const foreign: typeof InterchangeModule =
        await import("../../../src/interchange");
      expect(foreign.importGraph).not.toBe(importGraph);
      const store = await context.createHistoryStore(
        identityInterchangeGraph("identity_import_foreign_copy"),
      );
      const validFrom = isoAt(-HOUR_MS);
      const result = await foreign.importGraph(
        store,
        {
          formatVersion: FORMAT_VERSION,
          exportedAt: validFrom,
          source: { type: "external" },
          nodes: [
            { kind: "Person", id: "a", properties: { name: "A" }, validFrom },
            { kind: "Person", id: "b", properties: { name: "B" }, validFrom },
          ],
          edges: [],
          identity: {
            profile: "typegraph-identity-v1",
            mode: "state",
            assertions: [
              {
                id: "assertion-foreign-copy",
                relation: "same",
                a: { kind: "Person", id: "a" },
                b: { kind: "Person", id: "b" },
                validFrom,
              },
            ],
          },
        },
        { onConflict: "error", onUnknownProperty: "error" },
      );

      expect(result.errors).toEqual([]);
      expect(result.identity).toEqual({ created: 1, skipped: 0 });
      const members = await store.identity.membersOf({
        kind: "Person",
        id: "a",
      });
      expect(members.map((member) => member.id).toSorted()).toEqual(["a", "b"]);
    });

    it("updates a node with a window end into a history store from another copy of the library", async () => {
      // Another copy's importer, as in the case above. A node update that
      // states `validTo` runs behind a savepoint, which the Store's own copy
      // opens in the session of its capture overlay.
      vi.resetModules();
      const foreign: typeof InterchangeModule =
        await import("../../../src/interchange");
      expect(foreign.importGraph).not.toBe(importGraph);
      const store = await context.createHistoryStore(
        identityInterchangeGraph("identity_import_foreign_copy_window_end"),
      );
      await store.nodes.Person.create({ name: "A" }, { id: "a" });
      const validTo = isoAt(24 * HOUR_MS);
      const observed: ForeignWindowEndImport = await foreign
        .importGraph(
          store,
          {
            formatVersion: FORMAT_VERSION,
            exportedAt: isoAt(0),
            source: { type: "external" },
            nodes: [
              {
                kind: "Person",
                id: "a",
                properties: { name: "A2" },
                validTo,
              },
            ],
            edges: [],
          },
          { onConflict: "update", onUnknownProperty: "error" },
        )
        .then(
          (result) => ({ errors: result.errors, nodes: result.nodes }),
          (error: unknown) => ({
            refused:
              error instanceof ConfigurationError ?
                error.details["code"]
              : String(error),
          }),
        );
      expect(observed).toEqual({
        errors: [],
        nodes: { created: 0, updated: 1, skipped: 0 },
      });
    });

    describe("a node window end stated by onConflict: update", () => {
      it("refuses an end an open identity assertion would outlive, as the store update does", async () => {
        const store = await context.createHistoryStore(
          identityInterchangeGraph("identity_import_window_end_refusal"),
        );
        const a = await store.nodes.Person.create({ name: "A" }, { id: "a" });
        const b = await store.nodes.Person.create({ name: "B" }, { id: "b" });
        await store.identity.assertSame(a, b);
        const validTo = isoAt(24 * HOUR_MS);

        await expect(
          store.nodes.Person.update(a.id, {}, { validTo }),
        ).rejects.toBeInstanceOf(IdentityEndpointValidityError);

        const result = await importGraph(
          store,
          windowEndDocument(
            { kind: "Person", id: "a" },
            { name: "A" },
            validTo,
          ),
          { onConflict: "update" },
        );
        console.info("import window-end refusal", {
          nodes: result.nodes,
          errors: result.errors,
        });
        expect(result.nodes).toEqual({ created: 0, updated: 0, skipped: 0 });
        expect(result.errors).toEqual([
          matchingObject({ entityType: "node", kind: "Person", id: "a" }),
        ]);
        const stored = await store.nodes.Person.getById(a.id);
        expect(stored?.meta.validTo).toBeUndefined();
        expect(await store.identity.assertionsOf(a)).toHaveLength(1);
      });

      it("records no window-end transition for a row the import then refuses", async () => {
        const UniquePerson = defineNode("Person", {
          schema: z.object({ name: z.string() }),
        });
        const store = await context.createHistoryStore(
          defineGraph({
            id: "identity_import_window_end_refused_row",
            nodes: {
              Person: {
                type: UniquePerson,
                unique: [
                  {
                    name: "iwe_person_name",
                    fields: ["name"],
                    scope: "kind",
                    collation: "binary",
                  },
                ],
              },
              Author: { type: InterchangeAuthor },
            },
            edges: {},
            identity: { sameIdAcrossKinds: "fold" },
          }),
        );
        await store.nodes.Person.create({ name: "S" }, { id: "shared" });
        await store.nodes.Author.create({ penName: "S" }, { id: "shared" });

        // The first row reserves "Dup", so the second row's update, which also
        // states a window end for a fold-class member, is refused on its own
        // claim after the end was decided.
        const result = await importGraph(
          store,
          {
            formatVersion: FORMAT_VERSION,
            exportedAt: new Date().toISOString(),
            source: { type: "external" as const },
            nodes: [
              { kind: "Person", id: "fresh", properties: { name: "Dup" } },
              {
                kind: "Person",
                id: "shared",
                properties: { name: "Dup" },
                validTo: isoAt(24 * HOUR_MS),
              },
            ],
            edges: [],
          },
          { onConflict: "update" },
        );
        const history = await store.identity.transitionsOf({
          kind: "Author",
          id: "shared",
        });
        const causes = history.transitions.map(
          (transition) => transition.cause,
        );
        console.info("refused-row import", {
          nodes: result.nodes,
          errors: result.errors,
          causes,
        });

        expect(result.nodes).toEqual({ created: 1, updated: 0, skipped: 0 });
        expect(result.errors).toEqual([
          matchingObject({ entityType: "node", kind: "Person", id: "shared" }),
        ]);
        expect(causes).not.toContain("window-end");
        const stored = await store.nodes.Person.getById("shared" as never);
        expect(stored?.meta.validTo).toBeUndefined();
      });

      it("records no window-end transition or revision for a refused update without savepoints", async () => {
        const UniquePerson = defineNode("Person", {
          schema: z.object({ name: z.string() }),
        });
        const graph = defineGraph({
          id: "identity_import_window_end_savepointless_refusal",
          nodes: {
            Person: {
              type: UniquePerson,
              unique: [
                {
                  name: "iwe_person_name",
                  fields: ["name"],
                  scope: "kind",
                  collation: "binary",
                },
              ],
            },
            Author: { type: InterchangeAuthor },
          },
          edges: {},
          identity: { sameIdAcrossKinds: "fold" },
        });
        const baseBackend = context.getBackend();
        const savepointlessBackend = deriveBackend(baseBackend, {
          transaction: (fn, options) =>
            baseBackend.transaction((target) => {
              const savepointlessTarget = deriveBackend(target, {});
              registerSavepointlessSession(savepointlessTarget);
              return fn(savepointlessTarget);
            }, options),
        });
        const [store] = await createAdapterStoreWithSchema(
          graph,
          savepointlessBackend,
          { history: true },
        );
        await store.nodes.Person.create({ name: "S" }, { id: "shared" });
        await store.nodes.Author.create({ penName: "S" }, { id: "shared" });
        await store.nodes.Person.create({ name: "Dup" }, { id: "incumbent" });
        const recordedBefore = await store.recordedNow();

        const result = await importGraph(
          store,
          windowEndDocument(
            { kind: "Person", id: "shared" },
            { name: "Dup" },
            isoAt(24 * HOUR_MS),
          ),
          { onConflict: "update" },
        );
        const history = await store.identity.transitionsOf({
          kind: "Author",
          id: "shared",
        });

        expect(result.nodes).toEqual({ created: 0, updated: 0, skipped: 0 });
        expect(result.errors).toEqual([
          matchingObject({ entityType: "node", kind: "Person", id: "shared" }),
        ]);
        expect(
          history.transitions.map((transition) => transition.cause),
        ).not.toContain("window-end");
        expect(await store.recordedNow()).toEqual(recordedBefore);
        const stored = await store.nodes.Person.getById("shared" as never);
        expect(stored?.meta.validTo).toBeUndefined();
      });

      it("keeps the window-end transition for a successful update without savepoints", async () => {
        const graph = identityInterchangeGraph(
          "identity_import_window_end_savepointless_success",
        );
        const baseBackend = context.getBackend();
        const savepointlessBackend = deriveBackend(baseBackend, {
          transaction: (fn, options) =>
            baseBackend.transaction((target) => {
              const savepointlessTarget = deriveBackend(target, {});
              registerSavepointlessSession(savepointlessTarget);
              return fn(savepointlessTarget);
            }, options),
        });
        const [store] = await createAdapterStoreWithSchema(
          graph,
          savepointlessBackend,
          { history: true },
        );
        await store.nodes.Person.create({ name: "S" }, { id: "shared" });
        await store.nodes.Author.create({ penName: "S" }, { id: "shared" });
        const recordedBefore = requireDefined(await store.recordedNow());

        const result = await importGraph(
          store,
          windowEndDocument(
            { kind: "Person", id: "shared" },
            { name: "S" },
            isoAt(24 * HOUR_MS),
          ),
          { onConflict: "update" },
        );
        const history = await store.identity.transitionsOf({
          kind: "Author",
          id: "shared",
        });

        expect(result.errors).toEqual([]);
        expect(result.nodes).toEqual({ created: 0, updated: 1, skipped: 0 });
        expect(
          history.transitions.filter(
            (transition) => transition.cause === "window-end",
          ),
        ).toHaveLength(1);
        expect(
          recordedInstantRevision(requireDefined(await store.recordedNow())),
        ).toBeGreaterThan(recordedInstantRevision(recordedBefore));
      });

      it("stops the import and keeps no window-end transition when an update throws without savepoints", async () => {
        const graph = identityInterchangeGraph(
          "identity_import_window_end_savepointless_thrown_refusal",
        );
        const baseBackend = context.getBackend();
        let updateAttempts = 0;
        const savepointlessBackend = deriveBackend(baseBackend, {
          transaction: (fn, options) =>
            baseBackend.transaction((target) => {
              const savepointlessTarget = deriveBackend(target, {
                capabilities: target.capabilities,
                updateNode: (params) => {
                  if (params.id === "shared") {
                    updateAttempts += 1;
                    throw new DatabaseOperationError(
                      "Node changed before update",
                      {
                        operation: "update",
                        entity: "node",
                        reason: "no_row_returned",
                      },
                    );
                  }
                  return target.updateNode(params);
                },
              });
              registerSavepointlessSession(savepointlessTarget);
              return fn(savepointlessTarget);
            }, options),
        });
        const [store] = await createAdapterStoreWithSchema(
          graph,
          savepointlessBackend,
          { history: true },
        );
        await store.nodes.Person.create({ name: "S" }, { id: "shared" });
        await store.nodes.Author.create({ penName: "S" }, { id: "shared" });
        const recordedBefore = await store.recordedNow();

        // A decorated member's failure proves nothing about what it wrote, and a
        // savepointless session cannot restore the attempt, so the import stops
        // at this row and its transaction rolls back rather than reporting the
        // row and committing the rest.
        const failure = await importGraph(
          store,
          windowEndDocument(
            { kind: "Person", id: "shared" },
            { name: "S" },
            isoAt(24 * HOUR_MS),
          ),
          { onConflict: "update" },
        ).then(
          (result) => result,
          (error: unknown) => error,
        );
        const history = await store.identity.transitionsOf({
          kind: "Author",
          id: "shared",
        });

        expect(updateAttempts).toBe(1);
        expect(failure).toBeInstanceOf(DatabaseOperationError);
        expect(failure).toMatchObject({
          details: { reason: "no_row_returned" },
        });
        expect(
          history.transitions.map((transition) => transition.cause),
        ).not.toContain("window-end");
        const stored = await store.nodes.Person.getById("shared" as never);
        expect(stored?.meta.validTo).toBeUndefined();
        expect(await store.recordedNow()).toEqual(recordedBefore);
      });

      it("records the window-end transition the store update records", async () => {
        const viaStore = await windowEndTransitions(
          context,
          "identity_import_window_end_store",
          async (store, validTo) => {
            const person = await store.nodes.Person.getById("shared" as never);
            await store.nodes.Person.update(
              requireDefined(person).id,
              {},
              { validTo },
            );
          },
        );
        const viaImport = await windowEndTransitions(
          context,
          "identity_import_window_end_import",
          async (store, validTo) => {
            const result = await importGraph(
              store,
              windowEndDocument(
                { kind: "Person", id: "shared" },
                { name: "S" },
                validTo,
              ),
              { onConflict: "update" },
            );
            expect(result.errors).toEqual([]);
            expect(result.nodes.updated).toBe(1);
          },
        );

        console.info("window-end transitions", { viaStore, viaImport });
        expect(viaStore).toBe(1);
        expect(viaImport).toBe(viaStore);
      });
    });

    it("round-trips state identity and re-imports it idempotently", async () => {
      const { store: source, alice, author, bob } = await seedSource(context);
      await source.identity.assertSame(alice, author);
      await source.identity.assertSame(alice, bob);

      const document = await exportGraph(source);
      expect(document.identity?.mode).toBe("state");
      expect(document.identity?.assertions).toHaveLength(2);

      const target = await context.createStore(identityInterchangeTargetGraph);
      const first = await importGraph(target, document, {
        onConflict: "skip",
      });
      expect(first.errors).toEqual([]);
      expect(first.identity).toEqual({ created: 2, skipped: 0 });
      expect(await target.identity.membersOf(alice)).toEqual(
        await source.identity.membersOf(alice),
      );

      // Re-import decides "already present" by comparing the stored validity
      // instants to the document as strings; a driver-shaped timestamp would
      // report a conflict or a spurious create here rather than a skip.
      const second = await importGraph(target, document, {
        onConflict: "skip",
      });
      expect(second.errors).toEqual([]);
      expect(second.identity).toEqual({ created: 0, skipped: 2 });
      await expect(
        storeRuntime(target).validateIdentity(),
      ).resolves.toBeUndefined();
    });

    it("restores an archival export with byte-identical timestamps", async () => {
      const { store: source, alice, author, bob } = await seedSource(context);
      const retracted = await source.identity.assertSame(alice, author);
      await source.identity.retractAssertion(retracted.assertion.id);
      await source.identity.assertSame(alice, bob);

      const archive = await exportGraph(source, {
        identityMode: "archival",
        includeDeleted: true,
      });
      const assertions = archive.identity?.assertions ?? [];
      expect(assertions).toHaveLength(2);
      // One retracted (windowed) and one open row, every present instant in the
      // canonical millisecond-and-Z form regardless of what the driver returned.
      const instants = assertions.flatMap((assertion) => [
        assertion.validFrom,
        ...(assertion.validTo === undefined ? [] : [assertion.validTo]),
      ]);
      expect(instants).toHaveLength(3);
      for (const instant of instants) {
        expect(instant).toMatch(CANONICAL_TIMESTAMP_PATTERN);
      }

      const target = await context.createStore(identityInterchangeTargetGraph);
      const result = await importGraph(target, archive, {
        onConflict: "skip",
      });
      expect(result.errors).toEqual([]);
      expect(result.identity).toEqual({ created: 2, skipped: 0 });

      const restored = await exportGraph(target, {
        identityMode: "archival",
        includeDeleted: true,
      });
      expect(restored.identity).toEqual(archive.identity);
      expect(await target.identity.membersOf(alice)).toEqual(
        await source.identity.membersOf(alice),
      );
      await expect(
        storeRuntime(target).validateIdentity(),
      ).resolves.toBeUndefined();
    });

    it("carries a cascade cause through an archival round-trip", async () => {
      // An archival export exists to preserve endings, and an ending is not
      // fully described by WHEN it happened: a merge treats a cascade and an
      // explicit retraction differently. Dropping the cause on export would
      // silently downgrade every cascade in the document to an explicit
      // retraction, so it travels with the row.
      const { store: source, alice, author, bob } = await seedSource(context);
      const cascaded = await source.identity.assertSame(alice, author);
      const explicit = await source.identity.assertSame(alice, bob);
      await source.identity.retractAssertion(explicit.assertion.id);
      await source.nodes.Author.delete(author.id);

      const archive = await exportGraph(source, {
        identityMode: "archival",
        includeDeleted: true,
      });
      const exported = archive.identity?.assertions ?? [];
      expect(
        exported.find((assertion) => assertion.id === cascaded.assertion.id)
          ?.endedBy,
      ).toEqual({ kind: "Author", id: "author" });
      expect(
        exported.find((assertion) => assertion.id === explicit.assertion.id)
          ?.endedBy,
      ).toBeUndefined();

      const target = await context.createStore(identityInterchangeTargetGraph);
      const result = await importGraph(target, archive, {
        onConflict: "skip",
      });
      expect(result.errors).toEqual([]);
      expect(result.identity).toEqual({ created: 2, skipped: 0 });

      const restored = await exportGraph(target, {
        identityMode: "archival",
        includeDeleted: true,
      });
      expect(restored.identity).toEqual(archive.identity);

      // A re-import still recognizes the row as already present, which it can
      // only do if the stored cause matches the document's.
      const again = await importGraph(target, archive, { onConflict: "skip" });
      expect(again.errors).toEqual([]);
      expect(again.identity).toEqual({ created: 0, skipped: 2 });
    });

    it("rejects an ending cause that no ending or endpoint supports", async () => {
      const {
        store: source,
        alice,
        aliceRef,
        authorRef,
      } = await seedSource(context);
      const bobRef: Ref = { kind: "Person", id: "bob" };

      // A cause without an ending describes nothing.
      await expect(
        storeRuntime(source).importIdentityAssertionsAtTarget(
          source.backend,
          [
            {
              ...transfer("open-cause", aliceRef, authorRef, isoAt(-HOUR_MS)),
              endedBy: aliceRef,
            },
          ],
          "archival",
        ),
      ).rejects.toMatchObject({
        name: "ValidationError",
        details: matchingObject({
          issues: matchingArray([
            expect.objectContaining({
              code: "IDENTITY_IMPORT_ENDED_BY_WITHOUT_END",
            }),
          ]),
        }),
      });

      // A cascade only ever ends assertions that TOUCH the deleted node, so a
      // cause naming a stranger describes an ending that cannot have happened.
      await expect(
        storeRuntime(source).importIdentityAssertionsAtTarget(
          source.backend,
          [
            {
              ...transfer(
                "stranger-cause",
                aliceRef,
                authorRef,
                isoAt(-HOUR_MS),
                isoAt(-HOUR_MS / 2),
              ),
              endedBy: bobRef,
            },
          ],
          "archival",
        ),
      ).rejects.toMatchObject({
        name: "ValidationError",
        details: matchingObject({
          issues: matchingArray([
            expect.objectContaining({
              code: "IDENTITY_IMPORT_ENDED_BY_NOT_ENDPOINT",
            }),
          ]),
        }),
      });

      expect(await source.identity.membersOf(alice)).toEqual([aliceRef]);
      await expect(
        storeRuntime(source).validateIdentity(),
      ).resolves.toBeUndefined();
    });

    it("rejects an archival assertion that ends in the future", async () => {
      const {
        store: source,
        alice,
        aliceRef,
        authorRef,
      } = await seedSource(context);

      await expect(
        storeRuntime(source).importIdentityAssertionsAtTarget(
          source.backend,
          [
            transfer(
              "ends-later",
              aliceRef,
              authorRef,
              isoAt(-HOUR_MS),
              isoAt(HOUR_MS),
            ),
          ],
          "archival",
        ),
      ).rejects.toMatchObject({
        name: "ValidationError",
        details: matchingObject({
          issues: matchingArray([
            expect.objectContaining({
              code: "IDENTITY_IMPORT_FUTURE_VALID_TO",
            }),
          ]),
        }),
      });

      expect(await source.identity.membersOf(alice)).toEqual([aliceRef]);
      await expect(
        storeRuntime(source).validateIdentity(),
      ).resolves.toBeUndefined();
    });

    it("rejects an open assertion dated in the future", async () => {
      const { store: source, aliceRef, authorRef } = await seedSource(context);

      await expect(
        storeRuntime(source).importIdentityAssertionsAtTarget(
          source.backend,
          [transfer("starts-later", aliceRef, authorRef, isoAt(HOUR_MS))],
          "archival",
        ),
      ).rejects.toMatchObject({
        name: "ValidationError",
        details: matchingObject({
          issues: matchingArray([
            expect.objectContaining({
              code: "IDENTITY_IMPORT_FUTURE_VALID_FROM",
            }),
          ]),
        }),
      });
    });

    it("rejects a negative validity window and accepts a zero-width one", async () => {
      const { store: source, aliceRef, authorRef } = await seedSource(context);
      const instant = isoAt(-HOUR_MS);

      await expect(
        storeRuntime(source).importIdentityAssertionsAtTarget(
          source.backend,
          [
            transfer(
              "negative",
              aliceRef,
              authorRef,
              isoAt(-HOUR_MS),
              isoAt(-2 * HOUR_MS),
            ),
          ],
          "archival",
        ),
      ).rejects.toMatchObject({
        name: "ValidationError",
        details: matchingObject({
          issues: matchingArray([
            expect.objectContaining({ code: "IDENTITY_IMPORT_INVALID_WINDOW" }),
          ]),
        }),
      });

      // A same-instant retraction emits exactly this window, so it must import.
      const summary = await storeRuntime(
        source,
      ).importIdentityAssertionsAtTarget(
        source.backend,
        [transfer("zero-width", aliceRef, authorRef, instant, instant)],
        "archival",
      );
      expect(summary).toEqual({ created: 1, skipped: 0 });
      await expect(
        storeRuntime(source).validateIdentity(),
      ).resolves.toBeUndefined();
    });

    it("round-trips identity through the interchange stream", async () => {
      const { store: source, alice, author, bob } = await seedSource(context);
      await source.identity.assertSame(alice, author);
      await source.identity.assertSame(alice, bob);

      const target = await createStreamingImportTarget(context);
      const result = await importGraphStream(
        target,
        exportGraphStream(source, { includeTemporal: true, batchSize: 1 }),
        { onConflict: "error" },
      );

      expect(result.errors).toEqual([]);
      expect(result.success).toBe(true);
      expect(result.identity).toEqual({ created: 2, skipped: 0 });
      expect(await target.identity.membersOf(alice)).toEqual(
        await source.identity.membersOf(alice),
      );
      await expect(
        storeRuntime(target).validateIdentity(),
      ).resolves.toBeUndefined();
    });
  });
}
