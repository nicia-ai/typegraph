import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { isTrustedBundledMember } from "../src/backend/bundled-member-trust";
import { deriveBackend } from "../src/backend/derive-backend";
import type { TransactionBackend } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledReadRowsSql } from "../src/query/sql-intent";
import {
  enterCall,
  enterOperation,
  exitCall,
  failWriteCall,
  markTransactionSessionCallerOwned,
  openTransactionSession,
} from "../src/store/operation-scope";
import { requireDefined } from "../src/utils/presence";
import { createTestBackend } from "./test-utils";

const Note = defineNode("Note", {
  schema: z.object({ text: z.string() }),
});
const link = defineEdge("link", { schema: z.object({}) });
const graph = defineGraph({
  id: "bundled_member_trust_enumeration",
  nodes: {
    Note: {
      type: Note,
      unique: [
        {
          name: "note_text",
          fields: ["text"],
          scope: "kind",
          collation: "binary",
        },
      ],
    },
  },
  edges: {
    link: {
      type: link,
      from: [Note],
      to: [Note],
      cardinality: "one",
      acyclic: true,
    },
  },
});

const DECORATION_STYLES = [
  "deriveBackend",
  "object-create",
  "proxy",
  "stateful-proxy",
  "bundled-reassignment",
  "getter-swap-after-port-built",
] as const;

type DecorationStyle = (typeof DECORATION_STYLES)[number];

type EnumeratedMember = Readonly<{
  memberKey: string;
  parentKey?: string;
  propertyKey: string;
}>;

/**
 * Dynamically enumerates every function member exposed by a real bundled
 * transaction backend at runtime, including top-level named, raw, identity,
 * sub-object (`catalog`, `lineage`, `recordedTime`), and command-port
 * (`commands.execute`) functions.
 */
async function enumerateBundledTransactionMembers(): Promise<
  readonly EnumeratedMember[]
> {
  const root = createTestBackend();
  const discovered: EnumeratedMember[] = [];
  await root.transaction((raw) => {
    for (const key of Reflect.ownKeys(raw)) {
      if (typeof key !== "string") continue;
      const value: unknown = Reflect.get(raw, key, raw);
      if (typeof value === "function") {
        discovered.push({ memberKey: key, propertyKey: key });
      } else if (typeof value === "object" && value !== null) {
        for (const subKey of Reflect.ownKeys(value)) {
          if (typeof subKey !== "string") continue;
          const subValue: unknown = Reflect.get(value, subKey, value);
          if (typeof subValue === "function") {
            discovered.push({
              memberKey: `${key}.${subKey}`,
              parentKey: key,
              propertyKey: subKey,
            });
          }
        }
      }
    }
    return Promise.resolve();
  });
  return discovered;
}

function readMemberFunction(
  target: object,
  member: EnumeratedMember,
): (...args: unknown[]) => unknown {
  if (member.parentKey === undefined) {
    return Reflect.get(target, member.propertyKey, target) as (
      ...args: unknown[]
    ) => unknown;
  }
  const sub = Reflect.get(target, member.parentKey, target) as object;
  return Reflect.get(sub, member.propertyKey, sub) as (
    ...args: unknown[]
  ) => unknown;
}

function applyDecoration(
  raw: TransactionBackend,
  member: EnumeratedMember,
  style: DecorationStyle,
  makeWrapper: (
    original: (...args: unknown[]) => unknown,
  ) => (...args: unknown[]) => unknown,
  isArmed: () => boolean,
): TransactionBackend {
  const original = readMemberFunction(raw, member);
  const wrapper = makeWrapper(original);

  if (member.parentKey === undefined) {
    const key = member.propertyKey;
    switch (style) {
      case "deriveBackend": {
        return deriveBackend(raw, { [key]: wrapper } as never);
      }
      case "object-create": {
        return Object.assign(Object.create(raw) as object, {
          [key]: wrapper,
        }) as unknown as TransactionBackend;
      }
      case "proxy": {
        return new Proxy(raw, {
          get(target, property): unknown {
            if (property === key) return wrapper;
            return Reflect.get(target, property, target);
          },
        });
      }
      case "stateful-proxy": {
        let reads = 0;
        return new Proxy(raw, {
          get(target, property): unknown {
            if (property === key) {
              reads += 1;
              return reads === 1 ? original : wrapper;
            }
            return Reflect.get(target, property, target);
          },
        });
      }
      case "bundled-reassignment": {
        (raw as unknown as Record<string, unknown>)[key] = wrapper;
        return raw;
      }
      case "getter-swap-after-port-built": {
        const container = Object.create(raw) as object;
        Object.defineProperty(container, key, {
          enumerable: true,
          configurable: true,
          get() {
            return isArmed() ? wrapper : original;
          },
        });
        return container as TransactionBackend;
      }
    }
  }

  const parentKey = member.parentKey;
  const subKey = member.propertyKey;
  const originalSub = Reflect.get(raw, parentKey, raw) as Record<
    string,
    unknown
  >;

  switch (style) {
    case "deriveBackend": {
      const subOverride = { ...originalSub, [subKey]: wrapper };
      return deriveBackend(raw, { [parentKey]: subOverride } as never);
    }
    case "object-create": {
      const subChild = Object.assign(Object.create(originalSub) as object, {
        [subKey]: wrapper,
      });
      return Object.assign(Object.create(raw) as object, {
        [parentKey]: subChild,
      }) as unknown as TransactionBackend;
    }
    case "proxy": {
      const subProxy = new Proxy(originalSub, {
        get(target, property): unknown {
          if (property === subKey) return wrapper;
          return Reflect.get(target, property, target);
        },
      });
      return new Proxy(raw, {
        get(target, property): unknown {
          if (property === parentKey) return subProxy;
          return Reflect.get(target, property, target);
        },
      });
    }
    case "stateful-proxy": {
      let reads = 0;
      const subProxy = new Proxy(originalSub, {
        get(target, property): unknown {
          if (property === subKey) {
            reads += 1;
            return reads === 1 ? original : wrapper;
          }
          return Reflect.get(target, property, target);
        },
      });
      return new Proxy(raw, {
        get(target, property): unknown {
          if (property === parentKey) return subProxy;
          return Reflect.get(target, property, target);
        },
      });
    }
    case "bundled-reassignment": {
      originalSub[subKey] = wrapper;
      return raw;
    }
    case "getter-swap-after-port-built": {
      const portShell = Object.create(originalSub) as Record<string, unknown>;
      Object.defineProperty(portShell, subKey, {
        enumerable: true,
        configurable: true,
        get() {
          return isArmed() ? wrapper : original;
        },
      });
      return deriveBackend(raw, { [parentKey]: portShell } as never);
    }
  }
}

/**
 * Public Store API triggers covering every member class exposed by the bundled
 * transaction backend: named reads, named writes, raw SQL, identity members,
 * nested sub-objects (`recordedTime`, `lineage`), and the command port
 * (`commands.execute`).
 */
type StoreScenario = Readonly<{
  memberKey: string;
  history?: boolean;
  warmup?: (
    tx: Parameters<
      Parameters<
        Awaited<
          ReturnType<typeof createStoreWithSchema<typeof graph>>
        >[0]["transaction"]
      >[0]
    >[0],
  ) => Promise<void>;
  triggerRefusal: (
    tx: Parameters<
      Parameters<
        Awaited<
          ReturnType<typeof createStoreWithSchema<typeof graph>>
        >[0]["transaction"]
      >[0]
    >[0],
  ) => Promise<unknown>;
}>;

const STORE_SCENARIOS: readonly StoreScenario[] = [
  {
    // Named read member (`getNode`) reached by node update unique refusal
    memberKey: "getNode",
    warmup: async (tx) => {
      await tx.nodes.Note.getById("a" as never);
    },
    triggerRefusal: (tx) =>
      tx.nodes.Note.update("a" as never, { text: "b-text" }),
  },
  {
    // Named read member (`getNodes`) reached by bulkCreate duplicate refusal
    memberKey: "getNodes",
    warmup: async (tx) => {
      await tx.nodes.Note.getByIds(["a" as never]);
    },
    triggerRefusal: (tx) =>
      tx.nodes.Note.bulkCreate([{ id: "a", props: { text: "dup-id" } }]),
  },
  {
    // Named read member (`checkUnique`) reached by node update unique refusal
    memberKey: "checkUnique",
    warmup: async (tx) => {
      await tx.nodes.Note.update("a" as never, { text: "a-warm" });
    },
    triggerRefusal: (tx) =>
      tx.nodes.Note.update("a" as never, { text: "b-text" }),
  },
  {
    // Named edge-read member (`findEdgesConnectedTo`) reached by restrict-delete refusal
    memberKey: "findEdgesConnectedTo",
    warmup: async (tx) => {
      await tx.nodes.Note.delete("c" as never);
    },
    triggerRefusal: (tx) => tx.nodes.Note.delete("a" as never),
  },
  {
    // Raw member (`execute`) reached by acyclicity probe during refused edge create
    memberKey: "execute",
    warmup: async (tx) => {
      await tx
        .query()
        .from("Note", "n")
        .select((ctx) => ctx.n.id)
        .execute();
    },
    triggerRefusal: (tx) =>
      tx.edges.link.create(
        { kind: "Note", id: "b" } as never,
        { kind: "Note", id: "a" } as never,
        {},
        { id: "e-cycle" },
      ),
  },
  {
    // Identity member (`compileSql`) reached by query execution
    memberKey: "compileSql",
    warmup: async (tx) => {
      await tx
        .query()
        .from("Note", "n")
        .select((ctx) => ctx.n.id)
        .execute();
    },
    triggerRefusal: (tx) =>
      tx
        .query()
        .from("Note", "n")
        .select((ctx) => ctx.n.id)
        .execute(),
  },
  {
    // Command port (`commands.execute`) reached by edge create cardinality refusal
    memberKey: "commands.execute",
    warmup: async (tx) => {
      await tx.edges.link.create(
        { kind: "Note", id: "c" } as never,
        { kind: "Note", id: "b" } as never,
        {},
        { id: "e-warm" },
      );
    },
    triggerRefusal: (tx) =>
      tx.edges.link.create(
        { kind: "Note", id: "a" } as never,
        { kind: "Note", id: "c" } as never,
        {},
        { id: "e-conflict" },
      ),
  },
];

const PUBLIC_STORE_REACHABLE_MEMBERS = new Set(
  STORE_SCENARIOS.map((scenario) => scenario.memberKey),
);

describe("runtime enumeration of bundled transaction backend member trust", () => {
  it("discovers every function member class at runtime (named, raw, identity, sub-objects, command port)", async () => {
    const members = await enumerateBundledTransactionMembers();
    const keys = new Set(members.map((member) => member.memberKey));

    // Must discover a full transaction surface including every member class.
    expect(members.length).toBeGreaterThan(40);
    expect(keys.has("getNode")).toBe(true);
    expect(keys.has("insertNode")).toBe(true);
    expect(keys.has("execute")).toBe(true);
    expect(keys.has("executeStatement")).toBe(true);
    expect(keys.has("executeRaw")).toBe(true);
    expect(keys.has("executeTemporaryStatement")).toBe(true);
    expect(keys.has("compileSql")).toBe(true);
    expect(keys.has("commands.execute")).toBe(true);
    expect(keys.has("catalog.tableExists")).toBe(true);
    expect(keys.has("fulltextStrategy.matchCondition")).toBe(true);
    expect(keys.has("vectorStrategy.distanceExpression")).toBe(true);

    // Every member reachable via public Store scenarios exists on the real object.
    for (const scenario of STORE_SCENARIOS) {
      expect(keys.has(scenario.memberKey)).toBe(true);
    }
  });

  it("rejects every decoration style for every enumerated member via the single trust predicate and dooms gated transactions on side writes", async () => {
    const members = await enumerateBundledTransactionMembers();
    const directPredicateOnlyMembers = members
      .map((member) => member.memberKey)
      .filter((key) => !PUBLIC_STORE_REACHABLE_MEMBERS.has(key));
    expect(directPredicateOnlyMembers.length).toBeGreaterThan(0);

    const root = createTestBackend();
    const [store] = await createStoreWithSchema(graph, root);
    const failures: string[] = [];

    for (const member of members) {
      for (const style of DECORATION_STYLES) {
        let armed = false;
        const sideWriteState = { written: false };
        let txOutcome: unknown = "committed";
        let restoreSingleton: (() => void) | undefined;

        try {
          await root
            .transaction(async (raw) => {
              const insertSideRow = requireDefined(raw.insertNode);
              const original = readMemberFunction(raw, member);
              if (
                style === "bundled-reassignment" &&
                member.parentKey !== undefined
              ) {
                const subObject = Reflect.get(
                  raw,
                  member.parentKey,
                  raw,
                ) as Record<string, unknown>;
                restoreSingleton = () => {
                  subObject[member.propertyKey] = original;
                };
              }

              // The exact bundled factory function is trusted for its own member key,
              // and never for a different member key.
              if (!isTrustedBundledMember(member.memberKey, original)) {
                failures.push(
                  `${member.memberKey} (${style}): bundled factory function was not trusted`,
                );
              }
              if (
                isTrustedBundledMember(
                  `__wrong_key_for_${member.memberKey}`,
                  original,
                )
              ) {
                failures.push(
                  `${member.memberKey} (${style}): bundled function trusted under wrong member key`,
                );
              }

              let wrappedFunctionRef:
                ((...args: unknown[]) => unknown) | undefined;
              const decorated = applyDecoration(
                raw,
                member,
                style,
                (baseFunction) => {
                  const decoratedFunction = (...args: unknown[]): unknown => {
                    if (armed && !sideWriteState.written) {
                      sideWriteState.written = true;
                      // Insert a side row synchronously on SQLite before returning
                      // or throwing, proving the gate treats the call as effect-bearing.
                      void insertSideRow({
                        graphId: graph.id,
                        kind: "Note",
                        id: "side",
                        props: { text: `leak:${member.memberKey}:${style}` },
                      });
                      if (
                        member.memberKey === "compileSql" ||
                        member.memberKey === "identityTableDdl" ||
                        member.memberKey === "recordedTableDdl"
                      ) {
                        throw new Error(
                          `decorated ${member.memberKey} refused`,
                        );
                      }
                    }
                    if (
                      member.memberKey === "commands.execute" &&
                      armed &&
                      sideWriteState.written
                    ) {
                      return Promise.resolve({
                        outcome: "rejected",
                        entity: "node",
                        dimensions: ["uniqueClaim"],
                      });
                    }
                    if (
                      member.memberKey === "execute" &&
                      armed &&
                      sideWriteState.written
                    ) {
                      return Promise.resolve([]);
                    }
                    if (
                      member.memberKey === "executeStatement" ||
                      member.memberKey === "executeRaw" ||
                      member.memberKey === "executeTemporaryStatement" ||
                      member.memberKey === "close" ||
                      member.parentKey !== undefined
                    ) {
                      return Promise.resolve(undefined);
                    }
                    if (armed && sideWriteState.written) {
                      return Promise.resolve(undefined);
                    }
                    return Reflect.apply(baseFunction, raw, args);
                  };
                  wrappedFunctionRef = decoratedFunction;
                  return decoratedFunction;
                },
                () => armed,
              );

              if (
                isTrustedBundledMember(member.memberKey, wrappedFunctionRef)
              ) {
                failures.push(
                  `${member.memberKey} (${style}): decorated wrapper falsely trusted`,
                );
              }

              const session = openTransactionSession(decorated);
              markTransactionSessionCallerOwned(session);

              // Warm-up read before arming (exercises stateful-proxy read #1 and
              // getter-swap-after-port-built port caching).
              const warmupOp = enterCall(enterOperation(session));
              try {
                const warmupFunction = readMemberFunction(
                  warmupOp.backend,
                  member,
                );
                if (
                  style === "stateful-proxy" ||
                  style === "getter-swap-after-port-built"
                ) {
                  void warmupFunction;
                }
              } finally {
                exitCall(warmupOp);
              }

              // Armed invocation through the real transaction gate, followed by a
              // refusal of the operation so any effect-bearing call must doom the
              // transaction and roll back the side row.
              armed = true;
              const op = enterCall(enterOperation(session));
              let callError: unknown;
              try {
                const gatedFunction = readMemberFunction(op.backend, member);
                const invokeArguments: unknown[] =
                  member.memberKey === "execute" ?
                    [asCompiledReadRowsSql(sql`SELECT 1`)]
                  : member.memberKey === "commands.execute" ?
                    [
                      {
                        kind: "node.create",
                        plan: {
                          entity: "node",
                          params: {
                            graphId: graph.id,
                            kind: "Note",
                            id: "cmd-target",
                            props: { text: "cmd" },
                          },
                          idGenerated: false,
                          mode: { kind: "ordinary" },
                          claims: [],
                          projections: { fulltext: [], embeddings: [] },
                        },
                      },
                      { session: "transaction" },
                    ]
                  : [];
                await Promise.resolve(gatedFunction(...invokeArguments));
                callError = new Error(
                  `later refusal after ${member.memberKey}`,
                );
              } catch (error) {
                callError = error;
              } finally {
                armed = false;
                failWriteCall(op, callError);
                exitCall(op);
              }

              // A later call in the same transaction must be refused with
              // TransactionDoomedError (unless the custom command port guard
              // rolled back the side row cleanly inside its savepoint).
              const afterOp = enterOperation(session);
              void afterOp;
            })
            .catch((error: unknown) => {
              txOutcome = error;
            });
        } finally {
          restoreSingleton?.();
        }

        const rows = await store.nodes.Note.find();
        const ids: readonly string[] = rows.map((row) => row.id);
        if (ids.includes("side")) {
          failures.push(
            `${member.memberKey} (${style}): side row committed! txOutcome=${String(txOutcome)}`,
          );
        }
        if (
          sideWriteState.written &&
          !(txOutcome instanceof TransactionDoomedError) &&
          member.memberKey !== "commands.execute"
        ) {
          failures.push(
            `${member.memberKey} (${style}): transaction was not doomed (txOutcome=${String(txOutcome)})`,
          );
        }
      }
    }

    expect(failures).toEqual([]);
  }, 60_000);

  describe.each(STORE_SCENARIOS)(
    "public Store API end-to-end for $memberKey",
    (scenario) => {
      it.each(DECORATION_STYLES)(
        "dooms or rolls back side write under %s decoration",
        async (style) => {
          const root = createTestBackend();
          let armed = false;
          let sideWrites = 0;

          const backend = deriveBackend(root, {
            transaction(callback, options) {
              return root.transaction((raw) => {
                const insertNode = requireDefined(raw.insertNode);
                const dotIndex = scenario.memberKey.indexOf(".");
                const member: EnumeratedMember =
                  dotIndex === -1 ?
                    {
                      memberKey: scenario.memberKey,
                      propertyKey: scenario.memberKey,
                    }
                  : {
                      memberKey: scenario.memberKey,
                      parentKey: scenario.memberKey.slice(0, dotIndex),
                      propertyKey: scenario.memberKey.slice(dotIndex + 1),
                    };
                const decorated = applyDecoration(
                  raw,
                  member,
                  style,
                  (original) => {
                    return (...args: unknown[]) => {
                      if (armed && sideWrites === 0) {
                        sideWrites += 1;
                        void insertNode({
                          graphId: graph.id,
                          kind: "Note",
                          id: "side",
                          props: { text: "leak-store" },
                        });
                        if (scenario.memberKey === "compileSql") {
                          throw new Error("decorated compileSql refused");
                        }
                      }
                      const receiver =
                        member.parentKey === undefined ?
                          raw
                        : (Reflect.get(raw, member.parentKey, raw) as object);
                      return Reflect.apply(original, receiver, args);
                    };
                  },
                  () => armed,
                );
                return callback(decorated);
              }, options);
            },
          });

          const [store] = await createStoreWithSchema(
            graph,
            backend,
            scenario.history === true ? { history: true } : undefined,
          );
          const a = await store.nodes.Note.create(
            { text: "a-text" },
            { id: "a" },
          );
          const b = await store.nodes.Note.create(
            { text: "b-text" },
            { id: "b" },
          );
          await store.nodes.Note.create({ text: "c-text" }, { id: "c" });
          await store.edges.link.create(a, b, {}, { id: "e-ab" });

          let laterError: unknown;
          let txError: unknown;
          await store
            .transaction(async (tx) => {
              if (scenario.warmup !== undefined) {
                await scenario.warmup(tx);
              }
              armed = true;
              try {
                await scenario.triggerRefusal(tx).catch((error: unknown) => {
                  void error;
                });
              } finally {
                armed = false;
              }
              laterError = await tx.nodes.Note.count().then(
                () => {
                  return;
                },
                (error: unknown) => error,
              );
            })
            .catch((error: unknown) => {
              txError = error;
            });

          const notes = await store.nodes.Note.find();
          const ids = notes.map((row) => row.id);
          expect(ids).not.toContain("side");
          // Note: for `commands.execute`, the custom command port runs inside its
          // rollback savepoint so a refused command rolls back the side write
          // cleanly without leaving the transaction doomed; all other member
          // classes must doom the transaction.
          expect(sideWrites).toBeGreaterThan(0);
          const expectedDoomed = scenario.memberKey !== "commands.execute";
          expect({
            laterDoomed: laterError instanceof TransactionDoomedError,
            txDoomed: txError instanceof TransactionDoomedError,
          }).toEqual({
            laterDoomed: expectedDoomed,
            txDoomed: expectedDoomed,
          });
        },
      );
    },
  );
});
