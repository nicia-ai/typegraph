import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import {
  isFastBundledCommandPort,
  isTrustedBundledCommandPort,
  markFastBundledCommandPort,
} from "../src/backend/bundled-member-trust";
import { decorateBackend } from "../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import type {
  GraphBackend,
  GraphCommandPort,
  TransactionBackend,
} from "../src/backend/types";
import { buildRecordedCommandsPort } from "../src/store/recorded-capture/write-touch";
import { requireDefined } from "../src/utils/presence";
import { provisionPostgresTestDatabase } from "./postgres-test-database";
import { createTestBackend } from "./test-utils";

const Person = defineNode("Person", { schema: z.object({ name: z.string() }) });
const graph = defineGraph({
  id: "command_port_mark_not_copyable",
  nodes: {
    Person: {
      type: Person,
      unique: [
        {
          name: "u_name",
          fields: ["name"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {},
});

type Engine = "sqlite" | "pglite" | "pg";
const engines: readonly Engine[] =
  process.env["POSTGRES_URL"] ?
    ["sqlite", "pglite", "pg"]
  : ["sqlite", "pglite"];
const postgresUrl = await provisionPostgresTestDatabase(import.meta.url);

async function createBackend(
  engine: Engine,
): Promise<Readonly<{ root: GraphBackend; close: () => Promise<void> }>> {
  if (engine === "sqlite")
    return { root: createTestBackend(), close: () => Promise.resolve() };
  if (engine === "pglite") {
    const local = await createLocalPgliteBackend({ vector: false });
    return { root: local.backend, close: () => local.backend.close() };
  }
  const pool = new Pool({ connectionString: postgresUrl, max: 4 });
  await pool.query(generatePostgresMigrationSQL());
  return {
    root: createPostgresBackend(drizzle(pool)),
    close: () => pool.end(),
  };
}

it.each(engines)(
  "%s: copied command-port mark does not change duplicate uniqueness outcome",
  async (engine) => {
    const { root, close } = await createBackend(engine);
    try {
      const [plain] = await createStoreWithSchema(graph, root);
      await plain.nodes.Person.create({ name: "u" }, { id: "p0" });

      // Capture the gated transaction port through a pass-through backend.
      let captured: TransactionBackend | undefined;
      const harvestBackend = decorateBackend(root, {
        transaction(callback, options) {
          return root.transaction((raw) => {
            captured = raw;
            return callback(raw);
          }, options);
        },
      });
      const [harvestStore] = await createStoreWithSchema(graph, harvestBackend);
      let harvested: GraphCommandPort | undefined;
      await harvestStore.transaction(async (tx) => {
        await tx.nodes.Person.create({ name: "h" }, { id: "h0" });
        harvested = { ...requireDefined(captured).commands };
      });

      // A copied mark must have the same result as an unmarked custom port.
      const run = async (marked: boolean) => {
        let calls = 0;
        const backend = decorateBackend(root, {
          transaction(callback, options) {
            return root.transaction((raw) => {
              const realExecute = raw.commands.execute;
              const execute: GraphCommandPort["execute"] = (
                command,
                context,
              ) => {
                calls += 1;
                return realExecute(command, context);
              };
              const port: GraphCommandPort =
                marked ?
                  { ...requireDefined(harvested), execute }
                : { ...raw.commands, execute };
              return callback(decorateBackend(raw, { commands: port }));
            }, options);
          },
        });
        const [store] = await createStoreWithSchema(graph, backend);
        let result: string;
        try {
          await store.transaction(async (tx) => {
            await tx.nodes.Person.create(
              { name: "u" },
              { id: marked ? "dm" : "du" },
            );
          });
          result = "created";
        } catch (error) {
          result =
            error instanceof Error ?
              `${error.constructor.name}:${error.message.slice(0, 80)}`
            : "unknown";
        }
        const nodes = await plain.nodes.Person.find();
        return {
          result,
          calls,
          rowsNamedU: nodes.filter((node) => node.name === "u").length,
        };
      };
      const m = await run(true);
      const u = await run(false);
      expect(m.result).toBe(u.result);
      expect(m.result).toContain("UniquenessError");

      const copiedBackend = decorateBackend(root, {
        transaction(callback, options) {
          return root.transaction(
            (raw) =>
              callback(
                decorateBackend(raw, {
                  commands: { ...requireDefined(harvested) },
                }),
              ),
            options,
          );
        },
      });
      const [copiedStore] = await createStoreWithSchema(graph, copiedBackend);
      const copiedOutcome = await copiedStore
        .transaction(async (tx) => {
          await tx.nodes.Person.create({ name: "u" }, { id: "dc" });
        })
        .then(
          () => "created",
          (error: unknown) =>
            error instanceof Error ? error.constructor.name : "unknown",
        );
      expect(copiedOutcome).toBe("UniquenessError");

      const fastPort = markFastBundledCommandPort({ execute: () => 0 });
      expect(isFastBundledCommandPort({ ...fastPort })).toBe(false);
      expect(isFastBundledCommandPort(Object.assign({}, fastPort))).toBe(false);

      const gatedPort = requireDefined(captured).commands;
      expect(isTrustedBundledCommandPort({ ...gatedPort })).toBe(false);
      expect(isTrustedBundledCommandPort(Object.assign({}, gatedPort))).toBe(
        false,
      );
      expect(Object.getOwnPropertySymbols(gatedPort)).toEqual([]);
      expect(
        Reflect.ownKeys(gatedPort).every((key) => typeof key === "string"),
      ).toBe(true);
      expect(
        Reflect.ownKeys(Object.getOwnPropertyDescriptors(gatedPort)).every(
          (key) => typeof key === "string",
        ),
      ).toBe(true);
      const inherited = Object.create(gatedPort) as object;
      expect(Object.getOwnPropertySymbols(inherited)).toEqual([]);
      expect(isTrustedBundledCommandPort(inherited)).toBe(false);
    } finally {
      await close();
    }
  },
);

it("freezes a recorded-capture command port before marking it", async () => {
  const root = createTestBackend();
  await root.transaction((raw) => {
    const port = buildRecordedCommandsPort(
      raw as Parameters<typeof buildRecordedCommandsPort>[0],
      {
        touchNode: vi.fn(),
        touchEdge: vi.fn(),
        touchIdentity: vi.fn(),
      },
    );
    expect(Object.isFrozen(port)).toBe(true);
    return Promise.resolve();
  });
});
