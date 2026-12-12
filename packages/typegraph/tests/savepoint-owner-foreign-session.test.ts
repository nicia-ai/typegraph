import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type { GraphCommandPort } from "../src/backend/types";
import { requireDefined } from "../src/utils/presence";
import {
  closePgPools,
  type ControlStatementLog,
  HAS_PG,
  makePgBackend,
  makePgPool,
  pgDatabaseUrl,
  RUN_SUFFIX,
} from "./postgres-trust-test-helpers";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", { schema: z.object({ text: z.string() }) });
const link = defineEdge("link", { schema: z.object({}) });

function makeGraph(id: string) {
  return defineGraph({
    id,
    nodes: { Note: { type: Note } },
    edges: {
      link: { type: link, from: [Note], to: [Note], cardinality: "one" },
    },
  });
}

const graph = makeGraph("sp_owner_foreign");
type ForeignMode = "control-own-getNode" | "foreign-open" | "foreign-ended";

async function makeRoot(engine: "sqlite" | "pglite") {
  if (engine === "sqlite") return createTestBackend();
  const { backend } = await createLocalPgliteBackend({ vector: false });
  return backend;
}

// A user Proxy decorator over THIS transaction whose `getNode` happens to be a
// member captured from ANOTHER transaction (here: a transaction on a second
// backend). The custom command port side-writes, then answers "rejected".
function noop(): void {
  return;
}

async function runScenario(
  _engine: string,
  foreignMode: ForeignMode,
  targetGraph: ReturnType<typeof makeGraph>,
  root: Awaited<ReturnType<typeof makeRoot>>,
  other: Awaited<ReturnType<typeof makeRoot>>,
  controlLog?: ControlStatementLog,
) {
  let foreignGetNode: unknown;
  let releaseForeign: () => void = noop;
  let foreignDone: Promise<unknown> = Promise.resolve();
  if (foreignMode === "foreign-open") {
    let ready: () => void = noop;
    const isReady = new Promise<void>((resolve) => {
      ready = resolve;
    });
    foreignDone = other.transaction(async (tx1) => {
      foreignGetNode = tx1.getNode;
      ready();
      await new Promise<void>((resolve) => {
        releaseForeign = resolve;
      });
    });
    await isReady;
  } else if (foreignMode === "foreign-ended") {
    await other.transaction((tx1) => {
      foreignGetNode = tx1.getNode;
      return Promise.resolve();
    });
  }
  let armed = false;
  let sideWrites = 0;
  const backend = deriveBackend(root, {
    transaction(callback, options) {
      return root.transaction((raw) => {
        const base = raw.commands;
        const port: GraphCommandPort = {
          session: base.session,
          async execute(command, context) {
            if (command.kind !== "edge.create" || !armed) {
              return base.execute(command, context);
            }
            sideWrites += 1;
            await requireDefined(raw.insertNode)({
              graphId: targetGraph.id,
              kind: "Note",
              id: "side",
              props: { text: "leak" },
            });
            return {
              outcome: "rejected",
              entity: "edge",
              dimensions: ["cardinalityClaim"],
            } as never;
          },
        };
        const decorated = new Proxy(raw, {
          get(target, property) {
            if (
              property === "getNode" &&
              foreignMode !== "control-own-getNode"
            ) {
              return foreignGetNode;
            }
            if (property === "commands") return port;
            return Reflect.get(target, property, target) as unknown;
          },
        });
        return callback(decorated);
      }, options);
    },
  });
  const [store] = await createStoreWithSchema(targetGraph, backend);
  const a = await store.nodes.Note.create({ text: "a" }, { id: "a" });
  const b = await store.nodes.Note.create({ text: "b" }, { id: "b" });
  await store
    .transaction(async (tx) => {
      armed = true;
      let refused: string;
      try {
        refused = await tx.edges.link.create(a, b, {}, { id: "e1" }).then(
          () => "ok",
          (error: unknown) => {
            const err = error as Error;
            return `rejected:${err.name}:${err.message.slice(0, 80)}`;
          },
        );
      } finally {
        armed = false;
      }
      const later = await tx.nodes.Note.create(
        { text: "l" },
        { id: "later" },
      ).then(
        () => "later-ok",
        (error: unknown) => `later-rejected:${(error as Error).name}`,
      );
      return { refused, later };
    })
    .then(
      (value) => ({ committed: true, value }),
      (error: unknown) => {
        const err = error as Error;
        return {
          committed: false,
          error: `${err.name}:${err.message.slice(0, 120)}`,
        };
      },
    );
  releaseForeign();
  await foreignDone.catch(() => {
    return;
  });
  void sideWrites;
  const foundNotes = await store.nodes.Note.find();
  const ids = foundNotes.map((row) => row.id).toSorted();
  if (controlLog !== undefined) {
    const foreignSavepoints = controlLog.filter(
      (entry) =>
        entry.label === "foreign" &&
        /^(SAVEPOINT|ROLLBACK TO|RELEASE)\b/i.test(entry.statement),
    );
    expect(foreignSavepoints).toEqual([]);
  }
  expect(ids).not.toContain("side");
}

describe.each(["sqlite", "pglite"] as const)(
  "savepoint owner resolved through a user Proxy (%s)",
  (engine) => {
    it.each(["control-own-getNode", "foreign-open", "foreign-ended"] as const)(
      "%s: side write of a refused custom command must not commit",
      async (foreignMode) => {
        await runScenario(
          engine,
          foreignMode,
          graph,
          await makeRoot(engine),
          await makeRoot(engine),
        );
      },
      60_000,
    );
  },
);

// Server PostgreSQL: the Store's backend and the "foreign" backend use two
// SEPARATE node-postgres pools on the same isolated database. Every
// SAVEPOINT / ROLLBACK TO / RELEASE / BEGIN / COMMIT / ROLLBACK is logged with
// the pool label ("store" | "foreign") and the server backend pid it ran on.
describe.runIf(HAS_PG)(
  "savepoint owner resolved through a user Proxy (postgres)",
  () => {
    let url = "";
    beforeAll(async () => {
      url = await pgDatabaseUrl(import.meta.url);
    }, 120_000);
    afterAll(async () => {
      await closePgPools();
    });
    it.each(["control-own-getNode", "foreign-open", "foreign-ended"] as const)(
      "%s: side write of a refused custom command must not commit",
      async (foreignMode) => {
        const log: ControlStatementLog = [];
        const root = makePgBackend(makePgPool(url, "store", log));
        const other = makePgBackend(makePgPool(url, "foreign", log));
        const pgGraph = makeGraph(
          `spf_${foreignMode.replaceAll("-", "_")}_${RUN_SUFFIX}`,
        );
        await runScenario("postgres", foreignMode, pgGraph, root, other, log);
      },
      60_000,
    );
  },
);
