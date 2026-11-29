/**
 * A PostgreSQL atomic mutation program runs inside a savepoint of its own
 * (`session-atomic-batch.ts`), not inside a Store savepoint unit
 * (`runRecordedTransactionSavepoint`). When one of its statements fails and
 * the adapter then rejects `ROLLBACK TO SAVEPOINT` before sending it, the
 * program raises `CompilerInvariantError` caused by `SavepointRecoveryFailure`,
 * and nothing marks the native transaction doomed: a callback that catches
 * the error lets a TypeGraph-owned transaction commit the statements of the
 * program that ran before the failure.
 *
 * The atomic-batch adapter and the savepoint primitive are as on main, where
 * no recovery failure dooms anything, so this is pinned
 * (`atomic-program-recovery-not-doomed`) rather than changed here. The
 * adapter exists only on PostgreSQL drivers; PGlite carries the pin.
 */
import { PGlite, type Transaction } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, it } from "vitest";
import { z } from "zod";

import {
  asNodeId,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../src";
import { createPostgresBackend } from "../src/backend/postgres";
import { TransactionDoomedError } from "../src/errors";
import { requireDefined } from "../src/utils/presence";
import { expectObservation } from "./helpers/known-defect";

const Item = defineNode("Item", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "atomic_program_recovery",
  nodes: { Item: { type: Item } },
  edges: {},
});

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
 * program (its first has applied) and then the program's savepoint rollback.
 */
function faultAtomicPrograms(client: PGlite): ProgramFault {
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
  function faultTransaction(tx: Transaction): Transaction {
    const query = tx.query.bind(tx);
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property === "query") {
          return (text: string, ...rest: unknown[]) => {
            const fault = rejectIfFaulted(text);
            if (fault !== undefined) return Promise.reject(fault);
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
  return {
    arm: () => {
      armed = true;
    },
    rejected: () => [...rejected],
  };
}

describe("an atomic program whose savepoint rollback fails", () => {
  it("pin: does not doom a TypeGraph-owned transaction whose callback caught the failure", async () => {
    const client = await PGlite.create();
    try {
      const fault = faultAtomicPrograms(client);
      const backend = createPostgresBackend(drizzle(client));
      await requireDefined(backend.bootstrapTables)();
      const [store] = await createStoreWithSchema(graph, backend);
      await store.nodes.Item.create({ name: "a" }, { id: "item-a" });

      let program: string | undefined;
      const outcome = await store
        .transaction(async (tx) => {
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
        })
        .then(
          () => "committed",
          (error: unknown) =>
            error instanceof TransactionDoomedError ?
              "TransactionDoomedError"
            : `rejected: ${String(error)}`,
        );
      const items = await store.nodes.Item.find();

      expectObservation({
        lane: { driver: "pglite" },
        observed: {
          rejected: fault.rejected(),
          program,
          outcome,
          items: items
            .map((item) => `${String(item.id)}=${item.name}`)
            .toSorted(),
          itemNew:
            (await store.nodes.Item.getById(asNodeId("item-new"))) !==
            undefined,
        },
        correct: {
          rejected: ["second program statement", "rollback"],
          program: "CompilerInvariantError(SavepointRecoveryFailure)",
          outcome: "TransactionDoomedError",
          items: ["item-a=a"],
          itemNew: false,
        },
        defects: [
          {
            label: "atomic-program-recovery-not-doomed",
            on: {},
            today: {
              rejected: ["second program statement", "rollback"],
              program: "CompilerInvariantError(SavepointRecoveryFailure)",
              outcome: "committed",
              items: ["item-a=a", "item-new=new"],
              itemNew: true,
            },
          },
        ],
      });
    } finally {
      await client.close();
    }
  });
});
