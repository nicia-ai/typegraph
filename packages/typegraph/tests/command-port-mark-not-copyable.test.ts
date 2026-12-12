import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import {
  isFastBundledCommandPort,
  isTrustedBundledCommandPort,
  isTrustedBundledMember,
  markFastBundledCommandPort,
} from "../src/backend/bundled-member-trust";
import {
  executeAuthoritativeGraphCommand,
  graphCommandExecutionContext,
} from "../src/backend/command-contract";
import { decorateBackend } from "../src/backend/derive-backend";
import { generatePostgresMigrationSQL } from "../src/backend/drizzle/ddl";
import { createPostgresBackend } from "../src/backend/postgres";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { registerSavepointlessSession } from "../src/backend/session-savepoint";
import { wrapTransactionWithGate } from "../src/backend/transaction-gate";
import type {
  AdapterBackend,
  GraphCommandPort,
  TransactionBackend,
} from "../src/backend/types";
import { resolveNativeTransactionState } from "../src/store/native-transaction-state";
import {
  enterCall,
  enterOperation,
  exitCall,
  markTransactionSessionCallerOwned,
  openTransactionSession,
} from "../src/store/operation-scope";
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
type BindableCommandExecute = (
  this: GraphCommandPort,
  ...args: Parameters<GraphCommandPort["execute"]>
) => ReturnType<GraphCommandPort["execute"]>;
const engines: readonly Engine[] =
  process.env["POSTGRES_URL"] ?
    ["sqlite", "pglite", "pg"]
  : ["sqlite", "pglite"];
const postgresUrl = await provisionPostgresTestDatabase(import.meta.url);

function rejectUserCommand(): ReturnType<GraphCommandPort["execute"]> {
  return Promise.reject(new Error("user command ran"));
}

async function createBackend(
  engine: Engine,
): Promise<
  Readonly<{ root: AdapterBackend<unknown>; close: () => Promise<void> }>
> {
  if (engine === "sqlite")
    return {
      root: createTestBackend() as AdapterBackend<unknown>,
      close: () => Promise.resolve(),
    };
  if (engine === "pglite") {
    const local = await createLocalPgliteBackend({ vector: false });
    return {
      root: local.backend as AdapterBackend<unknown>,
      close: () => local.backend.close(),
    };
  }
  const pool = new Pool({ connectionString: postgresUrl, max: 4 });
  await pool.query(generatePostgresMigrationSQL());
  return {
    root: createPostgresBackend(drizzle(pool)) as AdapterBackend<unknown>,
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
              const realExecute = (
                raw.commands.execute as BindableCommandExecute
              ).bind(raw.commands);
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

it.each(engines)(
  "%s: an adopted command port cannot replace its trusted execute",
  async (engine) => {
    const { root, close } = await createBackend(engine);
    try {
      await root.transactionWithNative((_transaction, native) => {
        const adopted = root.adoptTransaction(native);
        const port = adopted.commands;
        const replacement: GraphCommandPort["execute"] = rejectUserCommand;
        expect(isTrustedBundledCommandPort(port)).toBe(true);
        expect(Object.isFrozen(port)).toBe(true);
        expect(Reflect.set(port, "execute", replacement)).toBe(false);
        const copy = { ...port };
        expect(isTrustedBundledCommandPort(copy)).toBe(false);
        expect(isTrustedBundledMember("commands.execute", copy.execute)).toBe(
          true,
        );
        const symbol = Symbol("typegraph.command-port-test");
        const decorated = decorateBackend(adopted, {
          commands: { ...copy, [symbol]: "private" },
        });
        const gated = wrapTransactionWithGate(
          decorated,
          resolveNativeTransactionState(decorated),
        );
        const proxy = gated.commands;
        expect(Object.isFrozen(proxy)).toBe(false);
        expect(isTrustedBundledCommandPort(proxy)).toBe(false);
        expect(isTrustedBundledMember("commands.execute", proxy.execute)).toBe(
          false,
        );
        expect(Reflect.get(proxy, symbol)).toBeUndefined();
        expect(Reflect.has(proxy, symbol)).toBe(false);
        expect(Reflect.getOwnPropertyDescriptor(proxy, symbol)).toBeUndefined();
        expect(Reflect.ownKeys(proxy)).not.toContain(symbol);
        return Promise.resolve();
      });
    } finally {
      await close();
    }
  },
);

it.each(engines)(
  "%s: a replaced adopted execute cannot bypass duplicate precheck",
  async (engine) => {
    const { root, close } = await createBackend(engine);
    try {
      const [plain] = await createStoreWithSchema(graph, root);
      await plain.nodes.Person.create(
        { name: "adopted-u" },
        { id: "original" },
      );
      let calls = 0;
      const decorated = decorateBackend(root, {
        adoptTransaction(native) {
          const adopted = root.adoptTransaction(native);
          const original = (
            adopted.commands.execute as BindableCommandExecute
          ).bind(adopted.commands);
          const replacement: GraphCommandPort["execute"] = (
            command,
            context,
          ) => {
            calls += 1;
            return original(command, context);
          };
          Reflect.set(adopted.commands, "execute", replacement);
          return adopted;
        },
      });
      const [store] = await createAdapterStoreWithSchema(graph, decorated);
      let attempted = false;
      await expect(
        root.transactionWithNative(async (_transaction, native) => {
          const adopted = store.withTransaction(native);
          attempted = true;
          await adopted.nodes.Person.create(
            { name: "adopted-u" },
            { id: "duplicate" },
          );
        }),
      ).rejects.toMatchObject({ name: "UniquenessError" });
      expect(attempted).toBe(true);
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  },
);

it("a copied adopted port opens the untrusted command savepoint", async () => {
  const root = createTestBackend();
  await createStoreWithSchema(graph, root);
  await root.transactionWithNative(async (_transaction, native) => {
    const adopted = root.adoptTransaction(native);
    const copy = { ...adopted.commands };
    expect(isTrustedBundledCommandPort(copy)).toBe(false);
    expect(isTrustedBundledMember("commands.execute", copy.execute)).toBe(true);
    const decorated = decorateBackend(adopted, { commands: copy });
    const session = openTransactionSession(decorated);
    markTransactionSessionCallerOwned(session);
    const operation = enterCall(enterOperation(session));
    const observedFrames: number[] = [];
    try {
      const result = await executeAuthoritativeGraphCommand(
        operation.backend.commands,
        {
          kind: "node.create",
          plan: {
            entity: "node",
            params: {
              graphId: graph.id,
              kind: "Person",
              id: "copy-savepoint",
              get props() {
                observedFrames.push(
                  resolveNativeTransactionState(decorated).savepointFrames
                    .length,
                );
                return { name: "copy-savepoint" };
              },
            },
            idGenerated: false,
            mode: { kind: "ordinary" },
            claims: [],
            projections: [],
          },
        },
      );
      expect(result.outcome).toBe("created");
      expect(observedFrames).toContain(1);
    } finally {
      exitCall(operation);
    }
  });
});

it("a hostile copied port preserves only the bundled function's no-change proof", async () => {
  const root = createTestBackend();
  await createStoreWithSchema(graph, root);
  const command = {
    kind: "edge.create",
    plan: {
      entity: "edge",
      params: {
        graphId: graph.id,
        kind: "missing_link",
        id: "rejected-edge",
        fromKind: "Person",
        fromId: "missing-a",
        toKind: "Person",
        toId: "missing-b",
        props: {},
      },
    },
  } as const;

  for (const kind of ["bundled", "user"] as const) {
    const outcome = await root
      .transaction(async (raw) => {
        const reads: PropertyKey[] = [];
        const source = {
          ...raw.commands,
          execute:
            kind === "bundled" ?
              raw.commands.execute
            : () =>
                Promise.resolve({
                  outcome: "rejected" as const,
                  entity: "edge" as const,
                  reason: "unknown" as const,
                }),
        };
        const hostile = new Proxy(source, {
          get(target, property, receiver) {
            reads.push(property);
            if (property === "session") return "root";
            return Reflect.get(target, property, receiver) as unknown;
          },
        });
        const decorated = decorateBackend(raw, { commands: hostile });
        registerSavepointlessSession(decorated);
        const session = openTransactionSession(decorated);
        markTransactionSessionCallerOwned(session);
        const operation = enterCall(enterOperation(session));
        try {
          const gatedPort = operation.backend.commands;
          const readsBeforeCall = reads.length;
          const result = await gatedPort.execute(
            command,
            graphCommandExecutionContext(raw.commands.session, "none"),
          );
          expect(reads.length).toBe(readsBeforeCall);
          expect(reads).toContain("execute");
          expect(reads).toContain("session");
          return result.outcome;
        } finally {
          exitCall(operation);
        }
      })
      .then(
        (value) => value,
        (error: unknown) =>
          error instanceof Error ? error.constructor.name : "unknown",
      );
    expect(outcome).toBe(
      kind === "bundled" ? "rejected" : "TransactionDoomedError",
    );
  }
});
