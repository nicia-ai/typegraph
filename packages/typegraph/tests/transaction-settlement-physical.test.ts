import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createStoreWithSchema, defineGraph, defineNode } from "../src";
import { statementExecutionVerdict } from "../src/backend/capabilities/resolve";
import {
  backendKeys,
  carryBackendEvidenceForGate,
  deriveBackend,
} from "../src/backend/derive-backend";
import {
  createLazyBackendFactory,
  getAttachedLazyBackendGateState,
} from "../src/backend/lazy-backend";
import {
  markProvenZeroRowRejection,
  registerBundledTransactionBackend,
} from "../src/backend/native-transaction-handle";
import type { TransactionBackend } from "../src/backend/types";
import type { GraphCommand } from "../src/backend/types";
import { TransactionDoomedError } from "../src/errors";
import { sql } from "../src/query/sql-fragment";
import { asCompiledControlStatementSql } from "../src/query/sql-intent";
import {
  enterCall,
  enterOperation,
  exitCall,
  failWriteCall,
  markTransactionSessionCallerOwned,
  openAttemptUnit,
  openTransactionSession,
} from "../src/store/operation-scope";
import { runRecordedTransactionSavepoint } from "../src/store/recorded-capture";
import { requireDefined } from "../src/utils/presence";
import { observeTransactionGateCalls } from "./helpers/gate-observation";
import {
  openTracedPgliteConnection,
  openTracedSqliteConnection,
  prefixedTableNames,
} from "./helpers/traced-connection";

const Item = defineNode("Item", { schema: z.object({ text: z.string() }) });
const graph = defineGraph({
  id: "physical_settlement_matrix",
  nodes: { Item: { type: Item } },
  edges: {},
});

const INSERT_ROUTES = ["custom proxy", "lazy wrapper"] as const;
type InsertRoute = (typeof INSERT_ROUTES)[number];
const OUTCOMES = [
  "proven no-change refusal",
  "unproved failure after write",
  "failure inside restored unit",
  "engine end mid-member",
  "unit unavailable",
] as const;

function lazyWrappedBackend(
  raw: TransactionBackend,
  insertNode: TransactionBackend["insertNode"],
): TransactionBackend {
  const snapshot: Record<string, unknown> = {};
  for (const key of backendKeys(raw)) {
    if (typeof key === "string") snapshot[key] = Reflect.get(raw, key, raw);
  }
  snapshot["insertNode"] = insertNode;
  const factory = createLazyBackendFactory<
    Record<string, unknown>,
    TransactionBackend
  >([{ name: "core", build: (base) => ({ ...base }) }]);
  const lazy = registerBundledTransactionBackend(factory(snapshot));
  carryBackendEvidenceForGate(lazy, raw);
  return lazy;
}

function routedBackend(
  raw: TransactionBackend,
  route: InsertRoute,
  insertNode: TransactionBackend["insertNode"],
): TransactionBackend {
  if (route === "custom proxy") return deriveBackend(raw, { insertNode });
  return lazyWrappedBackend(raw, insertNode);
}

function nodeCreateCommand(id: string): GraphCommand {
  return {
    kind: "node.create",
    plan: {
      entity: "node",
      params: {
        graphId: graph.id,
        kind: "Item",
        id,
        props: { text: id },
      },
      idGenerated: false,
      mode: { kind: "ordinary" },
      claims: [],
      projections: [],
    },
  };
}

describe.each(["sqlite", "pglite"] as const)(
  "Physical O8 %s transaction settlement",
  (engine) => {
    it("bound operation target: tx.backend is admitted while a Store read is in flight", async () => {
      const connection =
        engine === "sqlite" ?
          await openTracedSqliteConnection([prefixedTableNames("s_bound")])
        : await openTracedPgliteConnection([prefixedTableNames("s_bound")]);
      const root = requireDefined(connection.backends[0]);
      let enteredRead: (() => void) | undefined;
      let releaseRead: (() => void) | undefined;
      const entered = new Promise<void>((resolve) => {
        enteredRead = resolve;
      });
      const release = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      let armed = false;
      let wrapperCalls = 0;
      let gateCalls = 0;
      const decoratedRoot = deriveBackend(root, {
        transaction(callback, options) {
          return root.transaction(async (raw) => {
            const decorated = deriveBackend(raw, {
              countNodesByKind: async (params) => {
                if (armed) {
                  enteredRead?.();
                  await release;
                }
                return raw.countNodesByKind(params);
              },
              getNode: () => {
                wrapperCalls += 1;
                return Promise.reject(new Error("bound operation target failure"));
              },
            });
            const stop = observeTransactionGateCalls(decorated, (member) => {
              if (member === "getNode") gateCalls += 1;
            });
            try {
              return await callback(decorated);
            } finally {
              stop();
            }
          }, options);
        },
      });
      try {
        const [store] = await createStoreWithSchema(graph, decoratedRoot);
        const result = await store
          .transaction(async (tx) => {
            armed = true;
            const sibling = tx.nodes.Item.count();
            await entered;
            try {
              return await tx.backend.getNode(graph.id, "Item", "bound-target");
            } finally {
              releaseRead?.();
              await sibling;
            }
          })
          .then(
            (value) => value,
            (error: unknown) => error,
          );
        expect(gateCalls).toBe(1);
        expect(wrapperCalls).toBe(1);
        expect(result).toBeInstanceOf(Error);
        expect(
          await root.getNode(graph.id, "Item", "bound-target"),
        ).toBeUndefined();
      } finally {
        releaseRead?.();
        await connection.close();
      }
    });
    it.each([
      "gated command port",
      "savepoint-guarded custom command",
    ] as const)(
      "%s: a custom port writes and fails through its gate",
      async (route) => {
        const guarded = route === "savepoint-guarded custom command";
        const connection =
          engine === "sqlite" ?
            await openTracedSqliteConnection([
              prefixedTableNames(guarded ? "s_guardcmd" : "s_gatecmd"),
            ])
          : await openTracedPgliteConnection([
              prefixedTableNames(guarded ? "s_guardcmd" : "s_gatecmd"),
            ]);
        const root = requireDefined(connection.backends[0]);
        const sideId = guarded ? "side-guarded-command" : "side-gated-command";
        const failure = new Error(`${route} failed after side write`);
        let wrapperCalls = 0;
        let gateCalls = 0;
        try {
          await createStoreWithSchema(graph, root);
          connection.reset();
          const result = await root
            .transaction(async (raw) => {
              const baseCommands = raw.commands;
              const decorated = deriveBackend(raw, {
                commands: {
                  session: baseCommands.session,
                  async execute(command) {
                    wrapperCalls += 1;
                    expect(command.plan.params.id).toBe(
                      guarded ?
                        "requested-guarded-command"
                      : "requested-gated-command",
                    );
                    await raw.insertNode({
                      graphId: graph.id,
                      kind: "Item",
                      id: sideId,
                      props: { text: "side" },
                    });
                    throw failure;
                  },
                },
              });
              const stop = observeTransactionGateCalls(decorated, (member) => {
                if (member === "commands.execute") gateCalls += 1;
              });
              const session = openTransactionSession(decorated);
              if (guarded) markTransactionSessionCallerOwned(session);
              const tx = enterCall(enterOperation(session));
              try {
                await tx.backend.commands.execute(
                  nodeCreateCommand(
                    guarded ?
                      "requested-guarded-command"
                    : "requested-gated-command",
                  ),
                  { session: "transaction", coordination: "none" },
                );
              } catch (error) {
                if (!guarded) failWriteCall(tx, error);
              } finally {
                exitCall(tx);
                stop();
              }
              if (guarded) {
                await raw.insertNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: "after-guarded-command",
                  props: { text: "after" },
                });
              }
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          expect(wrapperCalls).toBe(1);
          expect(gateCalls).toBeGreaterThan(0);
          expect(
            result === "committed" ? "unit-restored"
            : result instanceof TransactionDoomedError ? "doomed"
            : "other",
          ).toBe(guarded ? "unit-restored" : "doomed");
          expect(await root.getNode(graph.id, "Item", sideId)).toBeUndefined();
          expect(
            (await root.getNode(graph.id, "Item", "after-guarded-command")) !==
              undefined,
          ).toBe(guarded);
          expect(
            connection
              .statements()
              .some((statement) => /ROLLBACK TO/i.test(statement.text)),
          ).toBe(guarded);
        } finally {
          await connection.close();
        }
      },
    );
    it("fast command port: a bundled create passes through its physical gate", async () => {
      const connection =
        engine === "sqlite" ?
          await openTracedSqliteConnection([prefixedTableNames("s_fast")])
        : await openTracedPgliteConnection([prefixedTableNames("s_fast")]);
      const root = requireDefined(connection.backends[0]);
      let gateCalls = 0;
      try {
        await createStoreWithSchema(graph, root);
        await root.transaction(async (raw) => {
          const stop = observeTransactionGateCalls(raw, (member) => {
            if (member === "commands.execute") gateCalls += 1;
          });
          try {
            const tx = enterCall(enterOperation(openTransactionSession(raw)));
            try {
              const result = await tx.backend.commands.execute(
                nodeCreateCommand("fast-command-created"),
                { session: "transaction", coordination: "none" },
              );
              expect(result.outcome).toBe("created");
            } finally {
              exitCall(tx);
            }
          } finally {
            stop();
          }
        });
        expect(gateCalls).toBe(1);
        expect(
          await root.getNode(graph.id, "Item", "fast-command-created"),
        ).toBeDefined();
      } finally {
        await connection.close();
      }
    });
    it.each(OUTCOMES)("sub-object catalog: %s", async (outcome) => {
      const outcomeIndex = OUTCOMES.indexOf(outcome);
      const connection =
        engine === "sqlite" ?
          await openTracedSqliteConnection([
            prefixedTableNames(`s_catalog_${outcomeIndex}`),
          ])
        : await openTracedPgliteConnection([
            prefixedTableNames(`s_catalog_${outcomeIndex}`),
          ]);
      const root = requireDefined(connection.backends[0]);
      const failure =
        outcome === "proven no-change refusal" ?
          markProvenZeroRowRejection(new Error("catalog proven refusal"))
        : new Error(`catalog ${outcome}`);
      const sideId = `side-catalog-${outcomeIndex}`;
      let wrapperCalls = 0;
      let unitOpened: boolean | undefined;
      let restorationCompleted = false;
      const statementExecution = statementExecutionVerdict(root);
      expect(statementExecution.supported).toBe(true);
      if (!statementExecution.supported)
        throw new Error("No statement execution");
      try {
        await createStoreWithSchema(graph, root);
        connection.reset();
        const result = await root
          .transaction(async (raw) => {
            const baseCatalog = requireDefined(raw.catalog);
            const decorated = deriveBackend(raw, {
              catalog: {
                ...baseCatalog,
                async tableExists(name: string): Promise<boolean> {
                  wrapperCalls += 1;
                  expect(name).toBe(`matrix_catalog_${outcomeIndex}`);
                  if (outcome !== "proven no-change refusal") {
                    await raw.insertNode({
                      graphId: graph.id,
                      kind: "Item",
                      id: sideId,
                      props: { text: "side" },
                    });
                  }
                  if (outcome === "engine end mid-member") {
                    await requireDefined(raw.executeStatement)(
                      asCompiledControlStatementSql(sql.raw("ROLLBACK")),
                    );
                  }
                  throw failure;
                },
              },
            });
            const session = openTransactionSession(decorated);
            const sibling =
              outcome === "unit unavailable" ?
                enterCall(enterOperation(session))
              : undefined;
            const tx = enterCall(enterOperation(session));
            const call = () =>
              requireDefined(tx.backend.catalog).tableExists(
                `matrix_catalog_${outcomeIndex}`,
              );
            try {
              if (outcome === "unit unavailable")
                unitOpened = openAttemptUnit(tx);
              if (outcome === "failure inside restored unit") {
                await runRecordedTransactionSavepoint(
                  tx,
                  tx.control,
                  statementExecution,
                  `matrix_catalog_restore_${outcomeIndex}`,
                  async () => {
                    try {
                      await call();
                    } catch (error) {
                      return {
                        action: "rollback",
                        value: undefined,
                        cause: error,
                      };
                    }
                    throw new Error("Catalog member unexpectedly resolved");
                  },
                  "s4-attempt",
                );
                restorationCompleted = true;
              } else {
                await call();
              }
            } catch (error) {
              failWriteCall(tx, error);
            } finally {
              exitCall(tx);
              if (sibling !== undefined) exitCall(sibling);
            }
            if (outcome === "failure inside restored unit") {
              await raw.insertNode({
                graphId: graph.id,
                kind: "Item",
                id: `after-catalog-${outcomeIndex}`,
                props: { text: "after" },
              });
            }
          })
          .then(
            () => "committed" as const,
            (error: unknown) => error,
          );
        expect(wrapperCalls).toBe(1);
        expect(unitOpened).toBe(
          outcome === "unit unavailable" ? false : undefined,
        );
        expect(restorationCompleted).toBe(
          outcome === "failure inside restored unit",
        );
        expect(
          result === "committed" ? "unit-restored"
          : result instanceof TransactionDoomedError ? "doomed"
          : "other",
        ).toBe(
          outcome === "failure inside restored unit" ? "unit-restored" : (
            "doomed"
          ),
        );
        expect(
          (await root.getNode(
            graph.id,
            "Item",
            `after-catalog-${outcomeIndex}`,
          )) !== undefined,
        ).toBe(outcome === "failure inside restored unit");
        expect(
          connection
            .statements()
            .some((statement) => /ROLLBACK TO/i.test(statement.text)),
        ).toBe(outcome === "failure inside restored unit");
        expect(await root.getNode(graph.id, "Item", sideId)).toBeUndefined();
      } finally {
        await connection.close();
      }
    });
    it.each(INSERT_ROUTES)(
      "%s: an unproved failure after a real write dooms and rolls back",
      async (route) => {
        const routeSlug = route.replaceAll(" ", "_");
        const connection =
          engine === "sqlite" ?
            await openTracedSqliteConnection([
              prefixedTableNames(`settle_${routeSlug}`),
            ])
          : await openTracedPgliteConnection([
              prefixedTableNames(`settle_${routeSlug}`),
            ]);
        const root = requireDefined(connection.backends[0]);
        const failure = new Error(`${route} failed after side write`);
        let wrapperCalls = 0;
        let lazyAttached = false;
        try {
          await createStoreWithSchema(graph, root);
          const result = await root
            .transaction(async (raw) => {
              const decorated = routedBackend(raw, route, async (params) => {
                wrapperCalls += 1;
                await raw.insertNode({
                  ...params,
                  id: `side-${routeSlug}`,
                  props: { text: "side" },
                });
                throw failure;
              });
              const tx = enterCall(
                enterOperation(openTransactionSession(decorated)),
              );
              if (route === "lazy wrapper")
                lazyAttached =
                  getAttachedLazyBackendGateState(decorated) !== undefined;
              try {
                await tx.backend.insertNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: `requested-${routeSlug}`,
                  props: { text: "requested" },
                });
              } catch (error) {
                failWriteCall(tx, error);
              } finally {
                exitCall(tx);
              }
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          expect(lazyAttached).toBe(route === "lazy wrapper");
          expect(wrapperCalls).toBe(1);
          expect(result).toBeInstanceOf(TransactionDoomedError);
          expect(
            await root.getNode(graph.id, "Item", `side-${routeSlug}`),
          ).toBeUndefined();
          expect(
            await root.getNode(graph.id, "Item", `requested-${routeSlug}`),
          ).toBeUndefined();
        } finally {
          await connection.close();
        }
      },
    );

    it.each(INSERT_ROUTES)(
      "%s: a failed member is restored by a real ROLLBACK TO",
      async (route) => {
        const routeSlug = route.replaceAll(" ", "_");
        const connection =
          engine === "sqlite" ?
            await openTracedSqliteConnection([
              prefixedTableNames(`settle_restore_${routeSlug}`),
            ])
          : await openTracedPgliteConnection([
              prefixedTableNames(`settle_restore_${routeSlug}`),
            ]);
        const root = requireDefined(connection.backends[0]);
        const failure = new Error(`${route} failed inside unit`);
        const statementExecution = statementExecutionVerdict(root);
        expect(statementExecution.supported).toBe(true);
        if (!statementExecution.supported)
          throw new Error("No statement execution");
        let wrapperCalls = 0;
        let lazyAttached = false;
        try {
          await createStoreWithSchema(graph, root);
          connection.reset();
          const result = await root.transaction(async (raw) => {
            const decorated = routedBackend(raw, route, async (params) => {
              wrapperCalls += 1;
              await raw.insertNode({
                ...params,
                id: `side-${routeSlug}-restored`,
                props: { text: "side" },
              });
              throw failure;
            });
            const tx = enterCall(
              enterOperation(openTransactionSession(decorated)),
            );
            if (route === "lazy wrapper")
              lazyAttached =
                getAttachedLazyBackendGateState(decorated) !== undefined;
            try {
              await runRecordedTransactionSavepoint(
                tx,
                tx.control,
                statementExecution,
                `matrix_${routeSlug}_restore`,
                async () => {
                  try {
                    await tx.backend.insertNode({
                      graphId: graph.id,
                      kind: "Item",
                      id: `requested-${routeSlug}-restored`,
                      props: { text: "requested" },
                    });
                  } catch (error) {
                    return {
                      action: "rollback",
                      value: undefined,
                      cause: error,
                    };
                  }
                  throw new Error("The decorated member unexpectedly resolved");
                },
                "s4-attempt",
              );
            } finally {
              exitCall(tx);
            }
            await raw.insertNode({
              graphId: graph.id,
              kind: "Item",
              id: `after-${routeSlug}-restored`,
              props: { text: "after" },
            });
            return "committed" as const;
          });
          expect(result).toBe("committed");
          expect(lazyAttached).toBe(route === "lazy wrapper");
          expect(wrapperCalls).toBe(1);
          expect(
            await root.getNode(graph.id, "Item", `side-${routeSlug}-restored`),
          ).toBeUndefined();
          expect(
            await root.getNode(graph.id, "Item", `after-${routeSlug}-restored`),
          ).toBeDefined();
          expect(
            connection
              .statements()
              .some((statement) => /ROLLBACK TO/i.test(statement.text)),
          ).toBe(true);
        } finally {
          await connection.close();
        }
      },
    );

    it.each(
      INSERT_ROUTES.flatMap((route) =>
        (["proven no-change", "unit unavailable"] as const).map((outcome) => ({
          route,
          outcome,
        })),
      ),
    )(
      "$route: $outcome uses the physical member",
      async ({ route, outcome }) => {
        const routeSlug = route.replaceAll(" ", "_");
        const outcomeSlug =
          outcome === "proven no-change" ? "proven" : "unavail";
        const connection =
          engine === "sqlite" ?
            await openTracedSqliteConnection([
              prefixedTableNames(
                `s_${route === "custom proxy" ? "c" : "l"}_${outcomeSlug}`,
              ),
            ])
          : await openTracedPgliteConnection([
              prefixedTableNames(
                `s_${route === "custom proxy" ? "c" : "l"}_${outcomeSlug}`,
              ),
            ]);
        const root = requireDefined(connection.backends[0]);
        const id = `side-${routeSlug}-${outcomeSlug}`;
        const failure = markProvenZeroRowRejection(new Error("proven refusal"));
        let wrapperCalls = 0;
        let unitOpened: boolean | undefined;
        let lazyAttached = false;
        try {
          await createStoreWithSchema(graph, root);
          const result = await root
            .transaction(async (raw) => {
              const decorated = routedBackend(raw, route, async (params) => {
                wrapperCalls += 1;
                if (outcome === "proven no-change") throw failure;
                await raw.insertNode({
                  ...params,
                  id,
                  props: { text: "side" },
                });
                throw new Error("unproved failure with unit unavailable");
              });
              const session = openTransactionSession(decorated);
              if (route === "lazy wrapper")
                lazyAttached =
                  getAttachedLazyBackendGateState(decorated) !== undefined;
              const sibling =
                outcome === "unit unavailable" ?
                  enterCall(enterOperation(session))
                : undefined;
              const tx = enterCall(enterOperation(session));
              try {
                if (sibling !== undefined) unitOpened = openAttemptUnit(tx);
                await tx.backend.insertNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: `requested-${routeSlug}-${outcomeSlug}`,
                  props: { text: "requested" },
                });
              } catch (error) {
                failWriteCall(tx, error);
              } finally {
                exitCall(tx);
                if (sibling !== undefined) exitCall(sibling);
              }
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          expect(wrapperCalls).toBe(1);
          expect(lazyAttached).toBe(route === "lazy wrapper");
          expect(unitOpened).toBe(
            outcome === "unit unavailable" ? false : undefined,
          );
          expect(result).toBeInstanceOf(TransactionDoomedError);
          expect(await root.getNode(graph.id, "Item", id)).toBeUndefined();
        } finally {
          await connection.close();
        }
      },
    );

    it.each(INSERT_ROUTES)(
      "%s: an engine ROLLBACK ends the transaction mid-member",
      async (route) => {
        const routeSlug = route.replaceAll(" ", "_");
        const connection =
          engine === "sqlite" ?
            await openTracedSqliteConnection([
              prefixedTableNames(`settle_end_${routeSlug}`),
            ])
          : await openTracedPgliteConnection([
              prefixedTableNames(`settle_end_${routeSlug}`),
            ]);
        const root = requireDefined(connection.backends[0]);
        const failure = new Error(`engine ended during ${route} member`);
        let wrapperCalls = 0;
        let lazyAttached = false;
        try {
          await createStoreWithSchema(graph, root);
          connection.reset();
          const result = await root
            .transaction(async (raw) => {
              const decorated = routedBackend(raw, route, async (params) => {
                wrapperCalls += 1;
                await raw.insertNode({
                  ...params,
                  id: `side-${routeSlug}-ended`,
                  props: { text: "side" },
                });
                await requireDefined(raw.executeStatement)(
                  asCompiledControlStatementSql(sql.raw("ROLLBACK")),
                );
                throw failure;
              });
              const session = openTransactionSession(decorated);
              if (route === "lazy wrapper")
                lazyAttached =
                  getAttachedLazyBackendGateState(decorated) !== undefined;
              const tx = enterCall(enterOperation(session));
              try {
                await tx.backend.insertNode({
                  graphId: graph.id,
                  kind: "Item",
                  id: `requested-${routeSlug}-ended`,
                  props: { text: "requested" },
                });
              } catch (error) {
                failWriteCall(tx, error);
              } finally {
                exitCall(tx);
              }
            })
            .then(
              () => "committed" as const,
              (error: unknown) => error,
            );
          expect(wrapperCalls).toBe(1);
          expect(lazyAttached).toBe(route === "lazy wrapper");
          expect(result).toBeInstanceOf(TransactionDoomedError);
          expect(
            connection
              .statements()
              .some((statement) => /^ROLLBACK\b/i.test(statement.text)),
          ).toBe(true);
          expect(
            await root.getNode(graph.id, "Item", `side-${routeSlug}-ended`),
          ).toBeUndefined();
        } finally {
          await connection.close();
        }
      },
    );
  },
);
