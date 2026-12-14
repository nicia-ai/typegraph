import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createStoreWithSchema,
  defineEdge,
  defineGraph,
  defineNode,
} from "../src";
import { isTrustedBundledMember } from "../src/backend/bundled-member-trust";
import { backendKeys, deriveBackend } from "../src/backend/derive-backend";
import { createSqlBackend } from "../src/backend/drizzle/engine/create-sql-backend";
import { postgresFenceSql } from "../src/backend/drizzle/postgres-fence-sql";
import { buildSqliteEngineProfile } from "../src/backend/drizzle/sqlite";
import { registerBundledTransactionBackend } from "../src/backend/native-transaction-handle";
import { registerSavepointlessSession } from "../src/backend/session-savepoint";
import type {
  GraphCommandPort,
  TransactionBackend,
} from "../src/backend/types";
import { TransactionDoomedError, UniquenessError } from "../src/errors";
import { fts5Strategy } from "../src/query/dialect/fulltext-strategy";
import { sqliteVecStrategy } from "../src/query/dialect/vector/sqlite-vec-strategy";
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
import { createTestBackend, createTestDatabase } from "./test-utils";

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
    for (const key of backendKeys(raw)) {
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

type AppliedDecoration = Readonly<{
  backend: TransactionBackend;
  assignmentRefused: boolean;
}>;

function applyDecoration(
  raw: TransactionBackend,
  member: EnumeratedMember,
  style: DecorationStyle,
  makeWrapper: (
    original: (...args: unknown[]) => unknown,
  ) => (...args: unknown[]) => unknown,
  isArmed: () => boolean,
): AppliedDecoration {
  const original = readMemberFunction(raw, member);
  const wrapper = makeWrapper(original);

  if (member.parentKey === undefined) {
    const key = member.propertyKey;
    switch (style) {
      case "deriveBackend": {
        return {
          backend: deriveBackend(raw, { [key]: wrapper } as never),
          assignmentRefused: false,
        };
      }
      case "object-create": {
        return {
          backend: Object.assign(Object.create(raw) as object, {
            [key]: wrapper,
          }) as unknown as TransactionBackend,
          assignmentRefused: false,
        };
      }
      case "proxy": {
        return {
          backend: new Proxy(raw, {
            get(target, property): unknown {
              if (property === key) return wrapper;
              return Reflect.get(target, property, target);
            },
          }),
          assignmentRefused: false,
        };
      }
      case "stateful-proxy": {
        let reads = 0;
        return {
          backend: new Proxy(raw, {
            get(target, property): unknown {
              if (property === key) {
                reads += 1;
                return reads === 1 ? original : wrapper;
              }
              return Reflect.get(target, property, target);
            },
          }),
          assignmentRefused: false,
        };
      }
      case "bundled-reassignment": {
        let assignmentRefused = false;
        try {
          (raw as unknown as Record<string, unknown>)[key] = wrapper;
        } catch (error) {
          assignmentRefused = error instanceof TypeError;
        }
        return { backend: raw, assignmentRefused };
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
        return {
          backend: container as TransactionBackend,
          assignmentRefused: false,
        };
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
      return {
        backend: deriveBackend(raw, { [parentKey]: subOverride } as never),
        assignmentRefused: false,
      };
    }
    case "object-create": {
      const subChild = Object.create(originalSub) as object;
      Object.defineProperty(subChild, subKey, {
        value: wrapper,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const child = Object.create(raw) as object;
      Object.defineProperty(child, parentKey, {
        value: subChild,
        enumerable: true,
        configurable: true,
        writable: true,
      });
      return {
        backend: child as TransactionBackend,
        assignmentRefused: false,
      };
    }
    case "proxy": {
      const subProxy = new Proxy(
        { ...originalSub },
        {
          get(target, property): unknown {
            if (property === subKey) return wrapper;
            return Reflect.get(target, property, target);
          },
        },
      );
      return {
        backend: new Proxy(raw, {
          get(target, property): unknown {
            if (property === parentKey) return subProxy;
            return Reflect.get(target, property, target);
          },
        }),
        assignmentRefused: false,
      };
    }
    case "stateful-proxy": {
      let reads = 0;
      const subProxy = new Proxy(
        { ...originalSub },
        {
          get(target, property): unknown {
            if (property === subKey) {
              reads += 1;
              return reads === 1 ? original : wrapper;
            }
            return Reflect.get(target, property, target);
          },
        },
      );
      return {
        backend: new Proxy(raw, {
          get(target, property): unknown {
            if (property === parentKey) return subProxy;
            return Reflect.get(target, property, target);
          },
        }),
        assignmentRefused: false,
      };
    }
    case "bundled-reassignment": {
      let assignmentRefused = false;
      try {
        originalSub[subKey] = wrapper;
      } catch (error) {
        assignmentRefused = error instanceof TypeError;
      }
      return { backend: raw, assignmentRefused };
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
      return {
        backend: deriveBackend(raw, { [parentKey]: portShell } as never),
        assignmentRefused: false,
      };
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

function assertImmutableObject(
  target: object,
  existingKey: string,
  label: string,
  options?: Readonly<{ isPrototypeWithGetters?: boolean }>,
): void {
  const record = target as Record<string, unknown>;
  const isProto = options?.isPrototypeWithGetters === true;
  const before: unknown =
    isProto ?
      Object.getOwnPropertyDescriptor(target, existingKey)
    : Reflect.get(target, existingKey, target);
  const readCurrent = (): unknown =>
    isProto ?
      Object.getOwnPropertyDescriptor(target, existingKey)
    : Reflect.get(target, existingKey, target);

  // 1. Direct assignment (`set`) to an existing member must fail.
  expect(() => {
    record[existingKey] = () => "replaced";
  }).toThrow(TypeError);
  expect(readCurrent()).toEqual(before);

  // 2. Direct assignment (`set`) of a new property must fail.
  expect(() => {
    record["__injectedMember"] = () => "injected";
  }).toThrow(TypeError);
  expect(Object.hasOwn(target, "__injectedMember")).toBe(false);

  // 3. `Object.defineProperty` replacing an existing member must fail.
  expect(() => {
    Object.defineProperty(target, existingKey, {
      value: () => "defined",
      configurable: true,
      writable: true,
    });
  }).toThrow(TypeError);
  expect(readCurrent()).toEqual(before);

  // 4. `Object.defineProperty` shadowing an inherited member must fail.
  expect(() => {
    Object.defineProperty(target, "toString", {
      value: () => `shadowed:${label}`,
      configurable: true,
      writable: true,
    });
  }).toThrow(TypeError);
  expect(Object.hasOwn(target, "toString")).toBe(false);

  // 5. `delete` on an own member must be refused and leave the member intact.
  const hadOwn = Object.hasOwn(target, existingKey);
  const deleted = Reflect.deleteProperty(target, existingKey);
  expect(hadOwn ? deleted : false).toBe(false);
  expect(readCurrent()).toEqual(before);

  // 6. Prototype swap (`Object.setPrototypeOf`) must fail.
  const originalProto = Object.getPrototypeOf(target) as object | null;
  expect(() => {
    Object.setPrototypeOf(target, { [existingKey]: () => "proto-swap" });
  }).toThrow(TypeError);
  expect(Object.getPrototypeOf(target) === originalProto).toBe(true);
}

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

        await root
          .transaction(async (raw) => {
            const insertSideRow = requireDefined(raw.insertNode);
            const original = readMemberFunction(raw, member);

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
            const { backend: decorated, assignmentRefused } = applyDecoration(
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
                      throw new Error(`decorated ${member.memberKey} refused`);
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

            if (style === "bundled-reassignment") {
              if (!assignmentRefused) {
                failures.push(
                  `${member.memberKey} (${style}): bundled object accepted direct assignment`,
                );
              }
              if (readMemberFunction(raw, member) !== original) {
                failures.push(
                  `${member.memberKey} (${style}): bundled member was replaced despite immutability`,
                );
              }
              return;
            }

            if (isTrustedBundledMember(member.memberKey, wrappedFunctionRef)) {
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
              callError = new Error(`later refusal after ${member.memberKey}`);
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
        "settles a side write under %s decoration",
        async (style) => {
          const root = createTestBackend();
          let armed = false;
          let sideWrites = 0;
          let assignmentRefusedCount = 0;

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
                const { backend: decorated, assignmentRefused } =
                  applyDecoration(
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
                if (assignmentRefused) {
                  assignmentRefusedCount += 1;
                }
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
          let callError: unknown;
          await store
            .transaction(async (tx) => {
              if (scenario.warmup !== undefined) {
                await scenario.warmup(tx);
              }
              armed = true;
              try {
                callError = await scenario.triggerRefusal(tx).then(
                  () => "resolved" as const,
                  (error: unknown) => error,
                );
              } finally {
                armed = false;
              }
              laterError = await tx.nodes.Note.create(
                { text: "later-text" },
                { id: "later" },
              ).then(
                () => "committed" as const,
                (error: unknown) => error,
              );
            })
            .catch((error: unknown) => {
              txError = error;
            });

          const notes = await store.nodes.Note.find();
          const ids = notes.map((row) => row.id);
          expect(ids).not.toContain("side");

          // Bundled objects refuse direct reassignment up front (TypeError), and
          // custom command ports capture `execute` once at port construction so
          // post-build getter/proxy swaps never invoke the swapped function.
          const replacementPrevented =
            style === "bundled-reassignment" ||
            (scenario.memberKey === "commands.execute" &&
              (style === "stateful-proxy" ||
                style === "getter-swap-after-port-built"));
          // Only `deriveBackend` carries the session's bundled base in its
          // derivation chain and earns a command-port savepoint guard; `object-create`
          // and `proxy` have no bundled base in their derivation chain and therefore
          // doom the transaction on refusal rather than opening a guard savepoint.
          const expectedDoomed =
            !replacementPrevented &&
            !(
              scenario.memberKey === "commands.execute" &&
              style === "deriveBackend"
            ) &&
            scenario.memberKey !== "getNode" &&
            scenario.memberKey !== "checkUnique";
          const restoredRead =
            (scenario.memberKey === "getNode" ||
              scenario.memberKey === "checkUnique") &&
            !replacementPrevented;
          expect(restoredRead && callError instanceof UniquenessError).toBe(
            restoredRead,
          );
          expect(ids.includes("later" as never)).toBe(!expectedDoomed);
          expect({
            assignmentRefused:
              style === "bundled-reassignment" ?
                assignmentRefusedCount > 0
              : true,
            sideWriteRan: sideWrites > 0,
            laterDoomed: laterError instanceof TransactionDoomedError,
            txDoomed: txError instanceof TransactionDoomedError,
          }).toEqual({
            assignmentRefused: true,
            sideWriteRan: !replacementPrevented,
            laterDoomed: expectedDoomed,
            txDoomed: expectedDoomed,
          });
        },
      );
    },
  );

  it("dooms a savepointless decorated getNode refusal after its side write", async () => {
    const root = createTestBackend();
    let armed = false;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const decorated = deriveBackend(raw, {
            getNode: async (graphId, kind, id) => {
              if (armed) {
                armed = false;
                await requireDefined(raw.insertNode)({
                  graphId: graph.id,
                  kind: "Note",
                  id: "savepointless-side",
                  props: { text: "side" },
                });
              }
              return raw.getNode(graphId, kind, id);
            },
          });
          registerSavepointlessSession(decorated);
          return callback(decorated);
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Note.create({ text: "a-text" }, { id: "a" });
    await store.nodes.Note.create({ text: "b-text" }, { id: "b" });
    let refusal: unknown;
    let later: unknown;
    await expect(
      store.transaction(async (tx) => {
        armed = true;
        refusal = await tx.nodes.Note.update("a" as never, {
          text: "b-text",
        }).then(
          () => "resolved" as const,
          (error: unknown) => error,
        );
        later = await tx.nodes.Note.create(
          { text: "later" },
          { id: "later" },
        ).then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      }),
    ).rejects.toBeInstanceOf(TransactionDoomedError);
    expect(refusal).toBeInstanceOf(UniquenessError);
    expect(later).toBeInstanceOf(TransactionDoomedError);
    const rows = await store.nodes.Note.find();
    expect(rows.map((row) => row.id).toSorted()).toEqual(["a", "b"]);
  });

  it("dooms a savepointless decorated checkUnique refusal after its side write", async () => {
    const root = createTestBackend();
    let armed = false;
    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          const decorated = deriveBackend(raw, {
            checkUnique: async (params) => {
              if (armed) {
                armed = false;
                await requireDefined(raw.insertNode)({
                  graphId: graph.id,
                  kind: "Note",
                  id: "savepointless-side",
                  props: { text: "side" },
                });
              }
              return raw.checkUnique(params);
            },
          });
          registerSavepointlessSession(decorated);
          return callback(decorated);
        }, options);
      },
    });
    const [store] = await createStoreWithSchema(graph, backend);
    await store.nodes.Note.create({ text: "a-text" }, { id: "a" });
    await store.nodes.Note.create({ text: "b-text" }, { id: "b" });
    let refusal: unknown;
    let later: unknown;
    await expect(
      store.transaction(async (tx) => {
        armed = true;
        refusal = await tx.nodes.Note.update("a" as never, {
          text: "b-text",
        }).then(
          () => "resolved" as const,
          (error: unknown) => error,
        );
        later = await tx.nodes.Note.create(
          { text: "later" },
          { id: "later" },
        ).then(
          () => "committed" as const,
          (error: unknown) => error,
        );
      }),
    ).rejects.toBeInstanceOf(TransactionDoomedError);
    expect(refusal).toBeInstanceOf(UniquenessError);
    expect(later).toBeInstanceOf(TransactionDoomedError);
    const rows = await store.nodes.Note.find();
    expect(rows.map((row) => row.id).toSorted()).toEqual(["a", "b"]);
  });

  describe("bundled transaction, sub-object, and TypeGraph prototype immutability", () => {
    it("refuses set, defineProperty, shadowing, delete, and setPrototypeOf on bundled transactions, sub-objects, and TypeGraph-owned prototypes without freezing globals", async () => {
      const db = createTestDatabase();
      const userLineage = {
        revision: () =>
          Promise.resolve({ kind: "opaque", token: "r0" } as never),
        changesSince: () => Promise.resolve({ kind: "unbounded" } as never),
      };
      const userRecordedTime = {
        source: () => sql`SELECT 1`,
        revisionNow: () =>
          Promise.resolve({ kind: "opaque", token: "r0" } as never),
      };
      const profile = buildSqliteEngineProfile(db, {
        executionProfile: { isSync: true },
      });
      const mutableProvisioning = profile.provisioning as {
        lineage?: unknown;
        recordedTime?: unknown;
      };
      mutableProvisioning.lineage = userLineage;
      mutableProvisioning.recordedTime = userRecordedTime;
      const backend = createSqlBackend(profile);

      await backend.transaction((raw) => {
        // Raw lazy bundled transaction backend + its TypeGraph-owned sub-objects.
        assertImmutableObject(raw, "getNode", "raw-bundled-tx");
        assertImmutableObject(raw.commands, "execute", "raw-commands");
        assertImmutableObject(
          requireDefined(raw.catalog),
          "tableExists",
          "raw-catalog",
        );
        assertImmutableObject(
          requireDefined(raw.fulltextStrategy),
          "matchCondition",
          "raw-fulltextStrategy",
        );
        assertImmutableObject(
          postgresFenceSql,
          "lockTables",
          "postgresFenceSql",
        );

        // Gated lazy bundled transaction backend + its sub-objects (`commands`,
        // `catalog`, `lineage`, `recordedTime`).
        const session = openTransactionSession(raw);
        const gated = enterOperation(session).backend;
        assertImmutableObject(gated, "getNode", "gated-lazy-tx");
        assertImmutableObject(gated.commands, "execute", "gated-commands");
        assertImmutableObject(
          requireDefined(gated.catalog),
          "tableExists",
          "gated-catalog",
        );
        assertImmutableObject(
          requireDefined(gated.lineage),
          "revision",
          "gated-lineage",
        );
        assertImmutableObject(
          requireDefined(gated.recordedTime),
          "revisionNow",
          "gated-recordedTime",
        );

        // Eager bundled transaction backend -> exercises `buildBundledGatePrototype`
        // (TypeGraph-owned prototype) and frozen gated carrier.
        const eagerCopy: Record<PropertyKey, unknown> = {};
        for (const key of backendKeys(raw)) {
          eagerCopy[key] = Reflect.get(raw, key, raw);
        }
        const eagerBundled = registerBundledTransactionBackend(
          eagerCopy as unknown as TransactionBackend,
        );
        assertImmutableObject(eagerBundled, "getNode", "eager-bundled-tx");
        const eagerSession = openTransactionSession(eagerBundled);
        const eagerGated = enterOperation(eagerSession).backend;
        assertImmutableObject(eagerGated, "getNode", "eager-gated-tx");
        const eagerProto = Object.getPrototypeOf(eagerGated) as object;
        expect(eagerProto === Object.prototype).toBe(false);
        assertImmutableObject(eagerProto, "getNode", "eager-gated-proto", {
          isPrototypeWithGetters: true,
        });
        // Shadowing an inherited member from `eagerProto` via defineProperty on
        // `eagerGated` must also be refused.
        expect(() => {
          Object.defineProperty(eagerGated, "getNode", {
            value: () => Promise.resolve(undefined),
          });
        }).toThrow(TypeError);

        return Promise.resolve();
      });

      // Scope limit: never freeze or seal globals or user-owned objects.
      expect(Object.isFrozen(Object.prototype)).toBe(false);
      expect(Object.isSealed(Object.prototype)).toBe(false);
      expect(Object.isFrozen(Function.prototype)).toBe(false);
      expect(Object.isSealed(Function.prototype)).toBe(false);
      expect(Object.isFrozen(userLineage)).toBe(false);
      expect(Object.isFrozen(userRecordedTime)).toBe(false);
    });
  });

  it("captures a custom command port's execute getter once when the port is built and never re-reads it on subsequent calls", async () => {
    const root = createTestBackend();
    let inMeasuredTx = false;
    let executeGetterReads = 0;
    let swappedCalls = 0;

    const backend = deriveBackend(root, {
      transaction(callback, options) {
        return root.transaction((raw) => {
          if (!inMeasuredTx) {
            return callback(raw);
          }
          const basePort = raw.commands;
          const bundledExecute = basePort.execute;
          const swappedExecute: GraphCommandPort["execute"] = async (
            command,
            context,
          ) => {
            swappedCalls += 1;
            await requireDefined(raw.insertNode)({
              graphId: graph.id,
              kind: "Note",
              id: "side",
              props: { text: "late-swap-leak" },
            });
            return bundledExecute(command, context);
          };
          const customPort = {
            session: basePort.session,
            get execute() {
              executeGetterReads += 1;
              return executeGetterReads === 1 ? bundledExecute : swappedExecute;
            },
          } as GraphCommandPort;
          return callback(deriveBackend(raw, { commands: customPort }));
        }, options);
      },
    });

    const [store] = await createStoreWithSchema(graph, backend);
    const a = await store.nodes.Note.create({ text: "a-text" }, { id: "a" });
    const b = await store.nodes.Note.create({ text: "b-text" }, { id: "b" });
    const c = await store.nodes.Note.create({ text: "c-text" }, { id: "c" });

    inMeasuredTx = true;
    try {
      await store.transaction(async (tx) => {
        await tx.edges.link.create(a, b, {}, { id: "e1" });
        await tx.edges.link.create(b, c, {}, { id: "e2" });
        await tx.edges.link
          .create(a, c, {}, { id: "e3-refused" })
          .catch((error: unknown) => {
            void error;
          });
      });
    } finally {
      inMeasuredTx = false;
    }

    expect(executeGetterReads).toBe(1);
    expect(swappedCalls).toBe(0);
    const notes = await store.nodes.Note.find();
    expect(notes.map((row) => row.id)).not.toContain("side");
  });

  describe("profile-supplied sub-objects are never trusted", () => {
    it("treats profile-supplied lineage, recordedTime, fulltextStrategy, vectorStrategy, and catalog as untrusted and dooms on later refusal", async () => {
      const db = createTestDatabase();
      let sideInsertCounter = 0;

      const userLineage = {
        revision: () => Promise.resolve("r0" as never),
        changesSince: () => Promise.resolve({ kind: "unbounded" } as never),
      };
      const userRecordedTime = {
        source: (table: string) => {
          sideInsertCounter += 1;
          return sql.raw(`SELECT '${table}'`);
        },
        revisionNow: () => Promise.resolve("r0" as never),
      };
      const userFulltext = {
        ...fts5Strategy,
        matchCondition: (
          ...args: Parameters<typeof fts5Strategy.matchCondition>
        ) => {
          sideInsertCounter += 1;
          return fts5Strategy.matchCondition(...args);
        },
      };
      const userVector = {
        ...sqliteVecStrategy,
        tableName: (
          ...args: Parameters<typeof sqliteVecStrategy.tableName>
        ) => {
          sideInsertCounter += 1;
          return sqliteVecStrategy.tableName(...args);
        },
      };
      const userCatalog: NonNullable<TransactionBackend["catalog"]> = {
        tableExists: () => Promise.resolve(true),
        tablesExist: () => Promise.resolve([]),
        indexStates: () => Promise.resolve([]),
        columnTypes: () => Promise.resolve([]),
        dropInvalidIndex: () => Promise.resolve(),
        indexBehavior: {
          concurrentBuilds: false,
          hasInvalidIndexState: false,
          supportsGinFamily: false,
        },
      };

      const profile = buildSqliteEngineProfile(db, {
        executionProfile: { isSync: true },
        fulltext: userFulltext,
        vector: userVector,
      });
      const mutableProvisioning = profile.provisioning as {
        catalog?: unknown;
        lineage?: unknown;
        recordedTime?: unknown;
      };
      mutableProvisioning.catalog = userCatalog;
      mutableProvisioning.lineage = userLineage;
      mutableProvisioning.recordedTime = userRecordedTime;
      const backend = createSqlBackend(profile);

      // Root backend's profile-supplied catalog is untrusted.
      for (const [key, fn] of Object.entries(userCatalog)) {
        expect(isTrustedBundledMember(`catalog.${key}`, fn)).toBe(false);
      }

      // Bundled strategy singletons stay trusted, while user overrides do not.
      expect(
        isTrustedBundledMember(
          "fulltextStrategy.matchCondition",
          fts5Strategy.matchCondition,
        ),
      ).toBe(true);
      expect(
        isTrustedBundledMember(
          "fulltextStrategy.matchCondition",
          userFulltext.matchCondition,
        ),
      ).toBe(false);
      expect(
        isTrustedBundledMember(
          "vectorStrategy.tableName",
          sqliteVecStrategy.tableName,
        ),
      ).toBe(true);
      expect(
        isTrustedBundledMember(
          "vectorStrategy.tableName",
          userVector.tableName,
        ),
      ).toBe(false);

      // Verify on real bundled lazy transaction backends that every user-supplied
      // sub-object method is rejected by `isTrustedBundledMember` AND that
      // invoking it inside a transaction followed by a write refusal dooms the
      // transaction (no fast-path bypass).
      const subObjectCases = [
        {
          label: "lineage.revision",
          key: "lineage.revision",
          rawFn: userLineage.revision,
          invoke: (gated: TransactionBackend) =>
            requireDefined(gated.lineage).revision(undefined as never),
        },
        {
          label: "lineage.changesSince",
          key: "lineage.changesSince",
          rawFn: userLineage.changesSince,
          invoke: (gated: TransactionBackend) =>
            requireDefined(gated.lineage).changesSince(
              undefined as never,
              "r0" as never,
              undefined as never,
            ),
        },
        {
          label: "recordedTime.revisionNow",
          key: "recordedTime.revisionNow",
          rawFn: userRecordedTime.revisionNow,
          invoke: (gated: TransactionBackend) =>
            requireDefined(gated.recordedTime).revisionNow(undefined as never),
        },
        {
          label: "recordedTime.source",
          key: "recordedTime.source",
          rawFn: userRecordedTime.source,
          invoke: (gated: TransactionBackend) =>
            Promise.resolve(
              requireDefined(gated.recordedTime).source(
                "nodes",
                undefined as never,
              ),
            ),
        },
        {
          label: "fulltextStrategy.matchCondition",
          key: "fulltextStrategy.matchCondition",
          rawFn: userFulltext.matchCondition,
          invoke: (gated: TransactionBackend) =>
            Promise.resolve(
              requireDefined(gated.fulltextStrategy).matchCondition(
                "typegraph_nodes_fts",
                "q",
                "plain",
              ),
            ),
        },
        {
          label: "vectorStrategy.tableName",
          key: "vectorStrategy.tableName",
          rawFn: userVector.tableName,
          invoke: (gated: TransactionBackend) =>
            Promise.resolve(
              requireDefined(gated.vectorStrategy).tableName(
                "g",
                "Note",
                "embedding",
              ),
            ),
        },
      ] as const;

      for (const testCase of subObjectCases) {
        expect(
          isTrustedBundledMember(testCase.key, testCase.rawFn),
          `${testCase.label} must not be trusted`,
        ).toBe(false);

        await expect(
          backend.transaction(async (raw) => {
            // Bundled transaction catalog remains trusted.
            expect(
              isTrustedBundledMember(
                "catalog.tableExists",
                requireDefined(raw.catalog).tableExists,
              ),
            ).toBe(true);

            const session = openTransactionSession(raw);
            markTransactionSessionCallerOwned(session);
            const op = enterCall(enterOperation(session));
            try {
              await testCase.invoke(op.backend);
              failWriteCall(op, new Error(`${testCase.label}-refused`));
            } finally {
              exitCall(op);
            }

            await expect(
              op.backend.getNode("g", "Note", "missing"),
            ).rejects.toBeInstanceOf(TransactionDoomedError);
          }),
        ).rejects.toBeInstanceOf(TransactionDoomedError);
      }

      // Also verify a user-supplied `catalog` attached to a transaction backend
      // (via `deriveBackend`) is untrusted and dooms on later refusal.
      await expect(
        backend.transaction(async (raw) => {
          const derived = deriveBackend(raw, {
            catalog: userCatalog,
          });
          const session = openTransactionSession(derived);
          markTransactionSessionCallerOwned(session);
          const op = enterCall(enterOperation(session));
          try {
            await requireDefined(op.backend.catalog).tableExists(
              "typegraph_nodes",
            );
            failWriteCall(op, new Error("catalog-refused"));
          } finally {
            exitCall(op);
          }
          await expect(
            op.backend.getNode("g", "Note", "missing"),
          ).rejects.toBeInstanceOf(TransactionDoomedError);
        }),
      ).rejects.toBeInstanceOf(TransactionDoomedError);

      expect(sideInsertCounter).toBeGreaterThanOrEqual(3);
    });
  });
});
