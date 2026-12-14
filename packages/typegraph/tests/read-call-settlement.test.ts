/**
 * A read call is settled like a write (R1-SPEC S5/S6): a read whose
 * untrusted member wrote a row and resolved, and which then rejects (its row
 * decoding or the caller's selector failed after the member returned), dooms
 * the transaction even when the caller catches that rejection. Commit rejects
 * with `TransactionDoomedError` whose cause is the read's own rejection, and
 * the member's row is not committed.
 *
 * Each case drives one read entry through a real SQLite or PGlite
 * transaction: a collection point read and batch read, a query terminal built
 * in the transaction, a projection terminal, and `executeOn` handed an engine
 * transaction the caller opened. A trusted-only control shows the same
 * rejection leaves a bundled transaction usable.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineGraph,
  defineNode,
  type Store,
} from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import type {
  AdapterBackend,
  InsertNodeParams,
  TransactionBackend,
} from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import {
  enterCall,
  enterOperation,
  enterReadCall,
  exitCall,
  exitReadCall,
  failWriteCall,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";
import {
  openTracedPgliteConnection,
  openTracedSqliteConnection,
  prefixedTableNames,
  type TracedConnection,
} from "./helpers/traced-connection";

const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "read_call_settlement",
  nodes: { Item: { type: Item } },
  edges: {},
});

type Engine = "sqlite" | "pglite";
type ReadStore = Store<typeof graph>;
type ReadTransaction = Parameters<Parameters<ReadStore["transaction"]>[0]>[0];

/** What a decorated read member does once the case arms it. */
interface Arming {
  armed: boolean;
  /** Set once the member wrote its side row and resolved. */
  memberResolved: boolean;
  sideWrites: number;
}

type ReadRoute = Readonly<{
  name: string;
  /**
   * The read members the decoration replaces: a query statement goes through
   * `executeRaw` when the engine runs its cached template, `execute`
   * otherwise.
   */
  members: readonly ("getNode" | "getNodes" | "executeRaw" | "execute")[];
  /**
   * How the member's resolved value is corrupted so the read's own mapping
   * fails after the member returned; `undefined` keeps the value and lets
   * the route's caller-supplied selector fail instead.
   */
  corrupt?: (value: unknown) => unknown;
  /** Runs the read inside a Store transaction; rejects when the read does. */
  read?: (tx: ReadTransaction, arming: Arming) => Promise<unknown>;
  /** Runs the read on an engine transaction the caller opened. */
  readOn?: (
    store: ReadStore,
    target: TransactionBackend,
    arming: Arming,
  ) => Promise<unknown>;
}>;

const SELECTOR_FAILURE = "the caller's selector failed after the read";

function failingSelector(arming: Arming) {
  return (ctx: { i: { text: string } }) => {
    if (arming.memberResolved) throw new Error(SELECTOR_FAILURE);
    return ctx.i.text;
  };
}

function corruptNodeRow(value: unknown): unknown {
  if (value === undefined) return value;
  return { ...(value as object), props: "{not json" };
}

const ROUTES: readonly ReadRoute[] = [
  {
    name: "collection point read",
    members: ["getNode"],
    corrupt: corruptNodeRow,
    read: (tx) => tx.nodes.Item.getById("target" as never),
  },
  {
    name: "collection batch read",
    members: ["getNode", "getNodes"],
    corrupt: (value) =>
      Array.isArray(value) ?
        value.map((row: unknown) => corruptNodeRow(row))
      : corruptNodeRow(value),
    read: (tx) => tx.nodes.Item.getByIds(["target" as never]),
  },
  {
    name: "query terminal",
    members: ["executeRaw", "execute"],
    read: (tx, arming) =>
      tx.query().from("Item", "i").select(failingSelector(arming)).execute(),
  },
  {
    name: "projection terminal",
    members: ["executeRaw", "execute"],
    corrupt: () => "not a row list",
    read: (tx) =>
      tx
        .query()
        .from("Item", "i")
        .project((ctx) => ({ text: ctx.i.text }))
        .execute(),
  },
  {
    name: "read through executeOn on an engine transaction",
    members: ["executeRaw", "execute"],
    readOn: (store, target, arming) =>
      store
        .query()
        .from("Item", "i")
        .select(failingSelector(arming))
        .executeOn(target),
  },
];

function insertParams(id: string): InsertNodeParams {
  return { graphId: graph.id, kind: "Item", id, props: { text: id } };
}

/**
 * `raw` with each of `route`'s members replaced: once armed, the first call
 * writes the side row through the raw transaction, then runs the member and
 * resolves with its (optionally corrupted) value.
 */
function decorateReads(
  raw: TransactionBackend,
  route: ReadRoute,
  arming: Arming,
): TransactionBackend {
  const overrides: Record<string, unknown> = {};
  for (const member of route.members) {
    const base = Reflect.get(raw, member, raw) as unknown;
    if (typeof base !== "function") continue;
    overrides[member] = async (...args: unknown[]) => {
      const fire = arming.armed && arming.sideWrites === 0;
      if (fire) {
        arming.sideWrites += 1;
        await raw.insertNode(insertParams("side"));
      }
      const value: unknown = await Reflect.apply(base, raw, args);
      if (!fire) return value;
      arming.memberResolved = true;
      return route.corrupt === undefined ? value : route.corrupt(value);
    };
  }
  return deriveBackend(raw, overrides as never);
}

async function openConnection(
  engine: Engine,
  prefix: string,
): Promise<TracedConnection> {
  return engine === "sqlite" ?
      openTracedSqliteConnection([prefixedTableNames(prefix)])
    : openTracedPgliteConnection([prefixedTableNames(prefix)]);
}

type ReadObservation = Readonly<{
  result: unknown;
  readFailure: unknown;
  sideWrites: number;
  memberResolved: boolean;
  side: boolean;
  after: boolean;
}>;

/**
 * Runs `route`'s read once, armed, inside a transaction whose read members
 * are decorated: the caller catches the read's rejection, writes an
 * after-row, and returns.
 */
async function runReadCase(
  engine: Engine,
  route: ReadRoute,
  prefix: string,
): Promise<ReadObservation> {
  const connection = await openConnection(engine, prefix);
  const root = requireDefined(connection.backends[0]);
  const arming: Arming = { armed: false, memberResolved: false, sideWrites: 0 };
  let readFailure: unknown;
  try {
    const decoratedRoot: AdapterBackend<unknown> = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction(
          (raw) => callback(decorateReads(raw, route, arming)),
          options,
        );
      },
    });
    const [store] = await createStoreWithSchema(graph, decoratedRoot);
    await store.nodes.Item.create({ text: "target" }, { id: "target" });
    const afterParams = insertParams("after");
    const result = await (
      route.read === undefined ?
        decoratedRoot.transaction(async (target) => {
          arming.armed = true;
          try {
            await requireDefined(route.readOn)(store, target, arming);
          } catch (error) {
            readFailure = error;
          } finally {
            arming.armed = false;
          }
          await target.insertNode(afterParams);
        })
      : store.transaction(async (tx) => {
          arming.armed = true;
          try {
            await requireDefined(route.read)(tx, arming);
          } catch (error) {
            readFailure = error;
          } finally {
            arming.armed = false;
          }
          await tx.nodes.Item.create({ text: "after" }, { id: "after" });
        })).then(
      () => "committed" as const,
      (error: unknown) => error,
    );
    return {
      result,
      readFailure,
      sideWrites: arming.sideWrites,
      memberResolved: arming.memberResolved,
      side: (await root.getNode(graph.id, "Item", "side")) !== undefined,
      after: (await root.getNode(graph.id, "Item", "after")) !== undefined,
    };
  } finally {
    await connection.close();
  }
}

describe.each(["sqlite", "pglite"] as const)(
  "read call settlement on %s",
  (engine) => {
    for (const [index, route] of ROUTES.entries()) {
      it(`dooms the transaction when a ${route.name} rejects after its untrusted member wrote and resolved`, async () => {
        const observation = await runReadCase(
          engine,
          route,
          `${engine === "sqlite" ? "s" : "p"}_read_${index}`,
        );
        // The member wrote and resolved; only then did the read reject.
        expect(observation.sideWrites).toBe(1);
        expect(observation.memberResolved).toBe(true);
        expect(observation.readFailure).toBeInstanceOf(Error);
        expect(observation.result).toBeInstanceOf(TransactionDoomedError);
        expect((observation.result as TransactionDoomedError).cause).toBe(
          observation.readFailure,
        );
        expect(observation.side).toBe(false);
        expect(observation.after).toBe(false);
      });
    }

    it("leaves a trusted bundled transaction usable when a read rejects after its statement", async () => {
      const prefix = `${engine === "sqlite" ? "s" : "p"}_read_trusted`;
      const connection = await openConnection(engine, prefix);
      const root = requireDefined(connection.backends[0]);
      try {
        const [store] = await createStoreWithSchema(graph, root);
        await store.nodes.Item.create({ text: "target" }, { id: "target" });
        let selected = 0;
        let readFailure: unknown;
        const result = await store
          .transaction(async (tx) => {
            try {
              await tx
                .query()
                .from("Item", "i")
                .select((ctx) => {
                  selected += 1;
                  if (selected > 0) throw new Error(SELECTOR_FAILURE);
                  return ctx.i.text;
                })
                .execute();
            } catch (error) {
              readFailure = error;
            }
            await tx.nodes.Item.create({ text: "after" }, { id: "after" });
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        expect(readFailure).toBeInstanceOf(Error);
        expect(result).toBe("committed");
        expect(await root.getNode(graph.id, "Item", "after")).not.toBe(
          undefined,
        );
      } finally {
        await connection.close();
      }
    });

    it("settles a child read beside a sibling on its parent's call", async () => {
      // A child read (merge apply's own collection reads) is part of its
      // parent's call. With a sibling call in flight, a member outcome on the
      // session's shared handle has no owner, so the child read runs on its
      // parent's own bound handle: the member's resolved write is the
      // parent's effect, and the parent's rejection dooms the transaction.
      const prefix = `${engine === "sqlite" ? "s" : "p"}_read_child`;
      const connection = await openConnection(engine, prefix);
      const root = requireDefined(connection.backends[0]);
      const arming: Arming = {
        armed: true,
        memberResolved: false,
        sideWrites: 0,
      };
      const parentFailure = new Error("the parent call failed after its read");
      try {
        await createStoreWithSchema(graph, root);
        await root.insertNode(insertParams("target"));
        const result = await root
          .transaction(async (raw) => {
            const session = openTransactionSession(
              decorateReads(raw, requireDefined(ROUTES[0]), arming),
            );
            const sibling = enterCall(enterOperation(session));
            const parent = enterCall(enterOperation(session));
            try {
              const readBackend = enterReadCall(session, parent);
              try {
                await readBackend.getNode(graph.id, "Item", "target");
              } finally {
                exitReadCall(session, parent, readBackend);
              }
              failWriteCall(parent, parentFailure);
            } finally {
              exitCall(parent);
              exitCall(sibling);
            }
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        expect(arming.memberResolved).toBe(true);
        expect(result).toBeInstanceOf(TransactionDoomedError);
        expect((result as TransactionDoomedError).cause).toBe(parentFailure);
        expect(await root.getNode(graph.id, "Item", "side")).toBe(undefined);
      } finally {
        await connection.close();
      }
    });
  },
);
