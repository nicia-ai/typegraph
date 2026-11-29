/**
 * A PostgreSQL atomic mutation program runs inside a savepoint of its own
 * (`session-atomic-batch.ts`), not inside a Store savepoint unit
 * (`runRecordedTransactionSavepoint`). When one of its statements fails and
 * the adapter then rejects `ROLLBACK TO SAVEPOINT` before sending it, the
 * program raises `CompilerInvariantError` caused by `SavepointRecoveryFailure`
 * and dooms the native transaction through the one doom owner every session
 * of it reads (`doomNativeTransaction`): a callback that catches the error
 * cannot let a TypeGraph-owned transaction commit the statements of the
 * program that ran before the failure.
 *
 * The adapter exists on every PostgreSQL driver. The fault is injected at
 * the driver client, so the case runs where this file can reach one: PGlite
 * always, and node-postgres when `POSTGRES_URL` is set.
 */
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { drizzle as drizzleNodePostgres } from "drizzle-orm/node-postgres";
import { drizzle } from "drizzle-orm/pglite";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { createPostgresBackend } from "../src/backend/postgres";
import type { AdapterBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";
import { provisionPostgresTestDatabase } from "./postgres-test-database";

const Item = defineNode("Item", {
  schema: z.object({ name: z.string() }),
});

/**
 * The graph of the case `opener` opens: one per opener, so the cases that
 * share the node-postgres test database never read each other's rows.
 */
function graphFor(opener: ProgramOpener) {
  return defineGraph({
    id:
      opener === "store.transaction" ?
        "atomic_program_recovery"
      : "atomic_program_recovery_native",
    nodes: { Item: { type: Item } },
    edges: {},
  });
}

const PROGRAM_SAVEPOINT = "SAVEPOINT typegraph_atomic_program";
const PROGRAM_ROLLBACK = "ROLLBACK TO SAVEPOINT typegraph_atomic_program";

type ProgramFault = Readonly<{
  /** Arms the fault for the next atomic program. */
  arm: () => void;
  /** What the client rejected, in order. */
  rejected: () => readonly string[];
}>;

/**
 * Rejects, before sending them, the second statement of the next atomic
 * program (its first has applied) and then the program's savepoint
 * rollback. `rejectIfFaulted` is asked with the text of every statement the
 * driver client is about to send.
 */
function programFault(): ProgramFault &
  Readonly<{ rejectIfFaulted: (text: string) => Error | undefined }> {
  let armed = false;
  let programStatements: number | undefined;
  const rejected: string[] = [];
  function rejectIfFaulted(text: string): Error | undefined {
    if (!armed) return undefined;
    if (text.startsWith(PROGRAM_SAVEPOINT)) {
      programStatements = 0;
      return undefined;
    }
    if (programStatements === undefined) return undefined;
    if (text.startsWith(PROGRAM_ROLLBACK)) {
      armed = false;
      rejected.push("rollback");
      return new Error("the adapter refused to send the savepoint rollback");
    }
    programStatements += 1;
    if (programStatements === 2) {
      rejected.push("second program statement");
      return new Error("injected failure of the program's second statement");
    }
    return undefined;
  }
  return {
    rejectIfFaulted,
    arm: () => {
      armed = true;
    },
    rejected: () => [...rejected],
  };
}

/** {@link programFault} on every transaction of a PGlite client. */
function faultPgliteAtomicPrograms(client: PGlite): ProgramFault {
  const fault = programFault();
  function faultTransaction(tx: Transaction): Transaction {
    const query = tx.query.bind(tx);
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property === "query") {
          return (text: string, ...rest: unknown[]) => {
            const rejection = fault.rejectIfFaulted(text);
            if (rejection !== undefined) return Promise.reject(rejection);
            return (query as (...args: unknown[]) => Promise<unknown>)(
              text,
              ...rest,
            );
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
  }
  const transaction = client.transaction.bind(client);
  client.transaction = <T>(
    callback: (tx: Transaction) => Promise<T>,
  ): Promise<T> => transaction((tx) => callback(faultTransaction(tx)));
  return fault;
}

/** The SQL text of a `pg` query argument: a string or a query config. */
function nodePostgresQueryText(query: unknown): string | undefined {
  if (typeof query === "string") return query;
  if (typeof query === "object" && query !== null && "text" in query) {
    const text: unknown = query.text;
    return typeof text === "string" ? text : undefined;
  }
  return undefined;
}

/**
 * A one-connection node-postgres pool whose client asks `fault` before it
 * sends each query.
 */
function faultingNodePostgresPool(
  connectionString: string,
  fault: ReturnType<typeof programFault>,
): pg.Pool {
  class FaultingClient extends pg.Client {
    override query(...args: unknown[]): never {
      const text = nodePostgresQueryText(args[0]);
      const rejection =
        text === undefined ? undefined : fault.rejectIfFaulted(text);
      if (rejection !== undefined) return Promise.reject(rejection) as never;
      return (super.query as (...queryArguments: unknown[]) => never)(...args);
    }
  }
  return new pg.Pool({ connectionString, max: 1, Client: FaultingClient });
}

/**
 * Who opens the transaction the failed program runs in: the Store
 * (`store.transaction()`), or the backend (`transactionWithNative()`, whose
 * callback adopts the handle it is given with `store.withTransaction()`).
 * Either way TypeGraph opened it, so it rolls back.
 */
type ProgramOpener = "store.transaction" | "transactionWithNative";

type ItemCollections = Readonly<{
  nodes: Readonly<{
    Item: Readonly<{
      bulkUpsertById: (
        items: readonly Readonly<{ id: string; props: { name: string } }>[],
      ) => Promise<unknown>;
    }>;
  }>;
}>;

/**
 * Runs the case on `backend`, whose driver client `fault` rejects
 * statements of: the transaction's callback catches the failed program and
 * returns.
 */
async function runFailedProgram(
  backend: AdapterBackend<unknown>,
  fault: ProgramFault,
  opener: ProgramOpener = "store.transaction",
): Promise<unknown> {
  await requireDefined(backend.bootstrapTables)();
  const [store] = await createAdapterStoreWithSchema(graphFor(opener), backend);
  await store.nodes.Item.create({ name: "a" }, { id: "item-a" });

  let program: string | undefined;
  function inTransaction(
    work: (tx: ItemCollections) => Promise<void>,
  ): Promise<unknown> {
    return opener === "store.transaction" ?
        store.transaction((tx) => work(tx))
      : backend.transactionWithNative((_transaction, native) =>
          work(store.withTransaction(native)),
        );
  }
  const outcome = await inTransaction(async (tx) => {
    fault.arm();
    program = await tx.nodes.Item.bulkUpsertById([
      { id: "item-new", props: { name: "new" } },
      { id: "item-a", props: { name: "changed" } },
    ]).then(
      () => "applied",
      (error: unknown) =>
        error instanceof Error ?
          `${error.name}(${error.cause instanceof Error ? error.cause.name : String(error.cause)})`
        : String(error),
    );
  }).then(
    () => "committed",
    (error: unknown) =>
      error instanceof TransactionDoomedError ?
        `TransactionDoomedError(${error.cause instanceof Error ? error.cause.name : String(error.cause)})`
      : `rejected: ${String(error)}`,
  );
  const items = await store.nodes.Item.find();
  return {
    rejected: fault.rejected(),
    program,
    outcome,
    items: items.map((item) => `${String(item.id)}=${item.name}`).toSorted(),
    itemNew:
      (await store.nodes.Item.getById(asNodeId("item-new"))) !== undefined,
  };
}

const DOOMED = {
  rejected: ["second program statement", "rollback"],
  program: "CompilerInvariantError(SavepointRecoveryFailure)",
  outcome: "TransactionDoomedError(SavepointRecoveryFailure)",
  items: ["item-a=a"],
  itemNew: false,
};

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

describe("an atomic program whose savepoint rollback fails", () => {
  const openers: readonly ProgramOpener[] = [
    "store.transaction",
    "transactionWithNative",
  ];
  for (const opener of openers) {
    it(`dooms a TypeGraph-owned transaction whose callback caught the failure, opened by ${opener} (PGlite)`, async () => {
      const client = await PGlite.create();
      try {
        const fault = faultPgliteAtomicPrograms(client);
        const observed = await runFailedProgram(
          createPostgresBackend(drizzle(client)) as AdapterBackend<unknown>,
          fault,
          opener,
        );
        expect(observed).toEqual(DOOMED);
      } finally {
        await client.close();
      }
    });

    it.runIf(process.env["POSTGRES_URL"] !== undefined)(
      `dooms a TypeGraph-owned transaction whose callback caught the failure, opened by ${opener} (node-postgres)`,
      async () => {
        const fault = programFault();
        const pool = faultingNodePostgresPool(TEST_DATABASE_URL, fault);
        try {
          const observed = await runFailedProgram(
            createPostgresBackend(
              drizzleNodePostgres(pool),
            ) as AdapterBackend<unknown>,
            fault,
            opener,
          );
          expect(observed).toEqual(DOOMED);
        } finally {
          await pool.end();
        }
      },
    );
  }
});
