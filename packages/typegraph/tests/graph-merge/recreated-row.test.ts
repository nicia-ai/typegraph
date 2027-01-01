/**
 * `mergeIncremental()` beside a writer that replaces a row between planning and
 * the commit transaction.
 *
 * A hard-deleted id that is created again starts at version 1, and an edge has
 * no version at all, so neither tells the row the plan read from its successor.
 * The commit compares what the plan read: each row it writes or deletes must
 * still hold it, and a row that was absent must still be absent. Otherwise the
 * merge is refused and the other writer's row stays as it is.
 */
import type { GraphBackend, Store } from "@nicia-ai/typegraph";
import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "@nicia-ai/typegraph";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { asEdgeId, asNodeId } from "../../src";
import { deriveBackend } from "../../src/backend/derive-backend";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import { branch } from "../../src/graph-merge/branch";
import { BaseVersionMismatchError } from "../../src/graph-merge/errors";
import { mergeIncremental } from "../../src/graph-merge/merge";
import { isErr, unwrap } from "../../src/graph-merge/result";
import type { MergeOptions } from "../../src/graph-merge/types";
import { requireDefined } from "../../src/utils/presence";
import { backendMatrix } from "./test-utils";

const Person = defineNode("Person", {
  schema: z.object({ email: z.string(), note: z.string() }),
});
const knows = defineEdge("knows", { schema: z.object({ note: z.string() }) });
const graph = defineGraph({
  id: "recreated-row",
  nodes: {
    Person: {
      type: Person,
      onDelete: "cascade",
      unique: [
        {
          name: "email",
          fields: ["email"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: { knows: { type: knows, from: [Person], to: [Person] } },
});
type PeopleStore = Store<typeof graph>;

const START = "2020-01-01T00:00:00.000Z";
const SOONER = "2021-01-01T00:00:00.000Z";
const LATER = "2022-01-01T00:00:00.000Z";

const personId = (id: string) => asNodeId<typeof Person>(id);
const ANN = personId("ann");
const NEW = personId("new");
const KNOWS = asEdgeId<typeof knows>("knows");
const NEW_KNOWS = asEdgeId<typeof knows>("new-knows");
const ENDS = [
  { kind: "Person", id: personId("bob") },
  { kind: "Person", id: personId("cid") },
] as const;

const ORIGINAL = { email: "ann@example.com", note: "original" };
const ANOTHER = { email: "ann@example.com", note: "another" };

function createAnn(
  store: PeopleStore,
  props: Readonly<{ email: string; note: string }>,
  validTo?: string,
) {
  return store.nodes.Person.create(props, {
    id: ANN,
    validFrom: START,
    ...(validTo === undefined ? {} : { validTo }),
  });
}

function createKnows(store: PeopleStore, note: string, validTo?: string) {
  return store.edges.knows.create(
    ENDS[0],
    ENDS[1],
    { note },
    {
      id: KNOWS,
      validFrom: START,
      ...(validTo === undefined ? {} : { validTo }),
    },
  );
}

async function replaceAnn(
  store: PeopleStore,
  props: Readonly<{ email: string; note: string }>,
  validTo?: string,
): Promise<void> {
  await store.nodes.Person.hardDelete(ANN);
  await createAnn(store, props, validTo);
}

async function replaceKnows(
  store: PeopleStore,
  note: string,
  validTo?: string,
): Promise<void> {
  await store.edges.knows.hardDelete(KNOWS);
  await createKnows(store, note, validTo);
}

type Work = (store: PeopleStore) => Promise<unknown>;
type Case = Readonly<{
  name: string;
  /** What the branch did to its copy. */
  branch: Work;
  /** What the target did after the fork, before the merge was planned. */
  target?: Work;
  /** What another writer does after planning, before the commit. */
  between: Work;
}>;

const updateAnn: Work = (store) =>
  store.nodes.Person.update(ANN, { note: "from the branch" });
const deleteAnn: Work = (store) => store.nodes.Person.delete(ANN);
const updateKnows: Work = (store) =>
  store.edges.knows.update(KNOWS, { note: "from the branch" });
const deleteKnows: Work = (store) => store.edges.knows.delete(KNOWS);
const createNew =
  (note: string): Work =>
  (store) =>
    store.nodes.Person.create(
      { email: `${note}@example.com`, note },
      { id: NEW, validFrom: START },
    );
const createNewKnows =
  (note: string): Work =>
  (store) =>
    store.edges.knows.create(
      ENDS[1],
      ENDS[0],
      { note },
      { id: NEW_KNOWS, validFrom: START },
    );

const REFUSED: readonly Case[] = [
  {
    name: "a node it updates, created again",
    branch: updateAnn,
    between: (store) => replaceAnn(store, ANOTHER),
  },
  {
    name: "a node it deletes, created again",
    branch: deleteAnn,
    between: (store) => replaceAnn(store, ANOTHER),
  },
  {
    name: "a node it ends, created again",
    branch: (store) => store.nodes.Person.update(ANN, {}, { validTo: SOONER }),
    between: (store) => replaceAnn(store, ANOTHER),
  },
  {
    name: "a node created again with the same properties and another end",
    branch: updateAnn,
    between: (store) => replaceAnn(store, ORIGINAL, LATER),
  },
  {
    name: "a node that was deleted when it was planned, created again",
    branch: updateAnn,
    target: (store) => store.nodes.Person.hardDelete(ANN),
    between: (store) => createAnn(store, ANOTHER),
  },
  {
    name: "a node that was soft-deleted when it was planned, created again",
    branch: updateAnn,
    target: deleteAnn,
    between: (store) => replaceAnn(store, ANOTHER),
  },
  {
    name: "a node soft-deleted and brought back",
    branch: updateAnn,
    between: async (store) => {
      await store.nodes.Person.delete(ANN);
      await store.nodes.Person.upsertById(ANN, ANOTHER);
    },
  },
  {
    name: "a node only the target had, which an addition resolved to, created again",
    branch: (store) =>
      store.nodes.Person.create(
        { email: "dan@example.com", note: "from the branch" },
        { id: personId("branch-dan") },
      ),
    target: (store) =>
      store.nodes.Person.create(
        { email: "dan@example.com", note: "from the target" },
        { id: personId("dan") },
      ),
    between: async (store) => {
      await store.nodes.Person.hardDelete(personId("dan"));
      await store.nodes.Person.create(
        { email: "dan@example.com", note: "another" },
        { id: personId("dan") },
      );
    },
  },
  {
    name: "a node it adds, under an id the target took meanwhile",
    branch: createNew("from-the-branch"),
    between: createNew("another"),
  },
  {
    name: "an edge it updates, created again with another end",
    branch: updateKnows,
    between: (store) => replaceKnows(store, "original", SOONER),
  },
  {
    name: "an edge it deletes, created again with another end",
    branch: deleteKnows,
    between: (store) => replaceKnows(store, "original", SOONER),
  },
  {
    name: "an edge it deletes, created again with other properties",
    branch: deleteKnows,
    between: (store) => replaceKnows(store, "another"),
  },
  {
    name: "an edge it ends, ended by another writer",
    branch: (store) => store.edges.knows.update(KNOWS, {}, { validTo: LATER }),
    between: (store) =>
      store.edges.knows.update(KNOWS, {}, { validTo: SOONER }),
  },
  {
    name: "an edge that was deleted when it was planned, created again",
    branch: updateKnows,
    target: (store) => store.edges.knows.hardDelete(KNOWS),
    between: (store) => createKnows(store, "another"),
  },
  {
    name: "an edge it adds, under an id the target took meanwhile",
    branch: createNewKnows("from the branch"),
    between: createNewKnows("another"),
  },
];

/** How the merge is told where its branch forked. */
const FORK_POINTS = [
  { name: "a store fork point", recorded: false },
  { name: "a recorded fork point", recorded: true },
] as const;

const OPTIONS = {
  resolve: {
    Person: {
      block: (node) => node.email,
      similarity: {
        kind: "custom",
        score: (left, right) => (left.email === right.email ? 1 : 0),
      },
      threshold: 0.9,
    },
  },
  onBasePropertyConflict: "flag",
} satisfies MergeOptions<typeof graph>;

async function everyRow(store: PeopleStore) {
  const all = store.view({ mode: "includeTombstones" });
  return {
    nodes: await all.nodes.Person.find(),
    edges: await all.edges.knows.find(),
  };
}

describe.each(backendMatrix())(
  "mergeIncremental beside a writer that replaces its rows [$name]",
  (entry) => {
    const cleanups: (() => Promise<void>)[] = [];

    afterEach(async () => {
      for (const cleanup of cleanups.splice(0)) await cleanup();
    });

    async function makeTarget(): Promise<GraphBackend> {
      const fixture = await entry.make();
      cleanups.push(fixture.cleanup);
      return fixture.backend;
    }

    /** The commit reads only its target, so the branches are SQLite throughout. */
    function makeBranch(): Promise<GraphBackend> {
      const { backend } = createLocalSqliteBackend();
      cleanups.push(() => backend.close());
      return Promise.resolve(backend);
    }

    /** Plans a merge, lets `between` commit, and returns what the merge did. */
    async function mergeBeside(
      { branch: onBranch, target: onTarget, between }: Omit<Case, "name">,
      recorded: boolean,
    ) {
      const backend = await makeTarget();
      const options = recorded ? { history: true } : {};
      const [writer] = (await createStoreWithSchema(
        graph,
        backend,
        options,
      )) as readonly [PeopleStore, ...unknown[]];
      let merging = false;
      // The merge opens one transaction on its target: the commit.
      let window: Promise<unknown> | undefined;
      let left: Awaited<ReturnType<typeof everyRow>> | undefined;
      const [target] = (await createStoreWithSchema(
        graph,
        deriveBackend(backend, {
          transaction: async (run, transactionOptions) => {
            if (merging && window === undefined) {
              window = between(writer);
              await window;
              left = await everyRow(writer);
            }
            return backend.transaction(run, transactionOptions);
          },
        }),
        options,
      )) as readonly [PeopleStore, ...unknown[]];

      await createAnn(writer, ORIGINAL);
      for (const { id } of ENDS) {
        await writer.nodes.Person.create(
          { email: `${id}@example.com`, note: "original" },
          { id },
        );
      }
      await createKnows(writer, "original");
      const instant = recorded ? await writer.recordedNow() : undefined;
      const origin =
        recorded ? writer : unwrap(await branch(writer, makeBranch)).store;
      const fork = unwrap(await branch(origin, makeBranch));
      await onBranch(fork.store);
      await onTarget?.(writer);

      merging = true;
      const result = await mergeIncremental({
        forkPoint:
          recorded ?
            { recorded: requireDefined(instant), base: fork.base }
          : origin,
        target,
        branches: [fork],
        options: OPTIONS,
      });
      merging = false;
      return {
        result,
        left: requireDefined(left),
        now: await everyRow(writer),
        writer,
      };
    }

    describe.each(FORK_POINTS)("from $name", ({ recorded }) => {
      it.each(REFUSED)("refuses $name", async (scenario) => {
        const { result, left, now } = await mergeBeside(scenario, recorded);

        expect(isErr(result) ? result.error : result.data).toBeInstanceOf(
          BaseVersionMismatchError,
        );
        expect(now).toEqual(left);
      });

      it("applies to a row created again exactly as the plan read it", async () => {
        const { result, writer } = await mergeBeside(
          {
            branch: updateAnn,
            between: (store) => replaceAnn(store, ORIGINAL),
          },
          recorded,
        );

        // A plan made from the new row would be the same plan.
        expect(isErr(result)).toBe(false);
        expect(await writer.nodes.Person.getById(ANN)).toMatchObject({
          note: "from the branch",
          meta: { version: 2 },
        });
      });

      it("applies beside a writer of other rows", async () => {
        const { result, writer } = await mergeBeside(
          {
            branch: async (store) => {
              await updateAnn(store);
              await updateKnows(store);
              await createNew("from-the-branch")(store);
            },
            between: async (store) => {
              const [bob] = ENDS;
              await store.nodes.Person.update(bob.id, { note: "another" });
              await store.nodes.Person.create(
                { email: "eve@example.com", note: "another" },
                { id: personId("eve") },
              );
            },
          },
          recorded,
        );

        expect(isErr(result)).toBe(false);
        const notes = (await writer.nodes.Person.find()).map(
          ({ id, note }) => `${id}: ${note}`,
        );
        expect(notes.toSorted()).toEqual([
          "ann: from the branch",
          "bob: another",
          "cid: original",
          "eve: another",
          "new: from-the-branch",
        ]);
        expect(await writer.edges.knows.getById(KNOWS)).toMatchObject({
          note: "from the branch",
        });
      });
    });
  },
);
