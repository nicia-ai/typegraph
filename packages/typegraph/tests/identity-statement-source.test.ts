/**
 * Identity statements run on statement sources. The facade resolves each
 * source to the handle its statements go through, so every identity lock,
 * maintenance statement and schema-commit preflight step lands on the same
 * backend object, in the same order, as when the callers passed that handle.
 *
 * Statements are observed through `withOverrides(operation, …, "restate")` or
 * a recording `deriveBackend` under the Store, never a spy on a `src` module
 * (a spy cannot see a call inside its own module).
 */
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode, type GraphBackend } from "../src";
import {
  resolveWriteFencePlan,
  type WriteFencePlan,
} from "../src/backend/capabilities/write-fence";
import { deriveBackend } from "../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts, withOverrides } from "../src/backend/statements";
import type { TransactionBackend } from "../src/backend/types";
import { defineGraphExtension } from "../src/graph-extension";
import { lockIdentityGraph } from "../src/identity/service-read";
import { createSqlSchema } from "../src/query/compiler/schema";
import { renderPostgres, type SqlFragment } from "../src/query/sql-fragment";
import type {
  CompiledRowsSql,
  CompiledStatementSql,
} from "../src/query/sql-intent";
import { storeRuntime } from "../src/store/runtime-port";
import { requireDefined } from "../src/utils/presence";
import {
  createInitializedStore,
  enterTransactionOperation,
} from "./test-utils";

const IDENTITY_ADVISORY_LOCK = "typegraph:identity";
const RECORDED_GRAPH_WRITE_ADVISORY_LOCK = "typegraph:recorded-graph-write";
const GRAPH_ID = "identity_statement_source";

type Engine = "sqlite" | "pglite";
const ENGINES: readonly Engine[] = ["sqlite", "pglite"];

const openBackends: GraphBackend[] = [];
afterEach(async () => {
  await Promise.all(openBackends.splice(0).map((backend) => backend.close()));
});

async function openBackend(engine: Engine): Promise<GraphBackend> {
  const local =
    engine === "sqlite" ?
      createLocalSqliteBackend()
    : await createLocalPgliteBackend({ vector: false });
  openBackends.push(local.backend);
  return local.backend;
}

/** The plan kind each first-party engine resolves for a keyed identity lock. */
const EXPECTED_PLAN_KIND: Readonly<Record<Engine, string>> = {
  sqlite: "engine-serialized",
  pglite: "lock",
};

/**
 * A plan as its lock site consumes it. A `lock` / `row` plan's statement
 * builders are fresh closures per resolution, so two resolutions on one
 * backend are compared by the keyed statement they render.
 */
function planAsConsumed(plan: WriteFencePlan): unknown {
  if (plan.kind !== "lock" && plan.kind !== "row") return plan;
  const { sql: statements, ...decision } = plan;
  return {
    ...decision,
    keyed: renderPostgres(
      statements.acquireKeyed(IDENTITY_ADVISORY_LOCK, GRAPH_ID),
    ),
  };
}

function isIdentityAdvisoryLock(query: CompiledRowsSql): boolean {
  const rendered = renderPostgres(query);
  return (
    rendered.sql.includes("pg_advisory_xact_lock") &&
    (rendered.sql.includes(IDENTITY_ADVISORY_LOCK) ||
      rendered.params.some((parameter) =>
        String(parameter).includes(IDENTITY_ADVISORY_LOCK),
      ))
  );
}

describe("the identity locks read the plan of the handle their statements go through", () => {
  it.each(ENGINES)(
    "%s: a root, a transaction operation and a restating overlay each plan as their handle",
    async (engine) => {
      const backend = await openBackend(engine);
      const rootPlan = operationFacts(backend).writeFencePlan;
      expect(planAsConsumed(rootPlan)).toEqual(
        planAsConsumed(resolveWriteFencePlan(backend)),
      );
      expect(rootPlan.kind).toBe(EXPECTED_PLAN_KIND[engine]);

      await backend.transaction((transaction) => {
        const operation = enterTransactionOperation(transaction);
        const overlaid = withOverrides(operation, {}, "restate");
        expect({
          operation: planAsConsumed(operationFacts(operation).writeFencePlan),
          overlaid: planAsConsumed(operationFacts(overlaid).writeFencePlan),
        }).toEqual({
          operation: planAsConsumed(resolveWriteFencePlan(operation.backend)),
          overlaid: planAsConsumed(resolveWriteFencePlan(overlaid.backend)),
        });
        expect(operationFacts(operation).writeFencePlan.kind).toBe(
          EXPECTED_PLAN_KIND[engine],
        );
        return Promise.resolve();
      });
    },
  );

  it.each(ENGINES)(
    "%s: lockIdentityGraph issues its lock through the operation it is handed",
    async (engine) => {
      const backend = await openBackend(engine);
      const recorded: CompiledRowsSql[] = [];
      await backend.transaction(async (transaction) => {
        const recording = withOverrides(
          enterTransactionOperation(transaction),
          {
            execute: (next, query) => {
              recorded.push(query);
              return next(query);
            },
          },
          "restate",
        );
        await lockIdentityGraph(recording, GRAPH_ID);
      });
      const identityLocks = recorded.filter((query) =>
        isIdentityAdvisoryLock(query),
      );
      // SQLite's writer slot already serializes writers: no statement at all.
      expect({
        statements: recorded.length,
        identityLocks: identityLocks.length,
      }).toEqual(
        engine === "sqlite" ?
          { statements: 0, identityLocks: 0 }
        : { statements: 1, identityLocks: 1 },
      );
    },
  );
});

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});

const identityGraph = defineGraph({
  id: GRAPH_ID,
  nodes: { Person: { type: Person } },
  edges: {},
  identity: { sameIdAcrossKinds: "fold" },
});

/** Which recorded object a statement reached. */
type Receiver = "root" | "transaction" | "schema-transaction";

type RecordedStatement = Readonly<{ receiver: Receiver; text: string }>;

/** The rendered SQL plus its parameters, so a lock key bound as a parameter is visible. */
function statementText(query: SqlFragment): string {
  const rendered = renderPostgres(query);
  return [rendered.sql, ...rendered.params.map(String)].join(" ");
}

/** The two statement members of `base`, each recording `receiver` first. */
function statementRecorders(
  base: Pick<TransactionBackend, "execute" | "executeStatement">,
  receiver: Receiver,
  log: RecordedStatement[],
): Pick<TransactionBackend, "execute" | "executeStatement"> {
  const executeStatement = requireDefined(base.executeStatement);
  return {
    execute: <T>(query: CompiledRowsSql): Promise<readonly T[]> => {
      log.push({ receiver, text: statementText(query) });
      return base.execute<T>(query);
    },
    executeStatement: (query: CompiledStatementSql): Promise<void> => {
      log.push({ receiver, text: statementText(query) });
      return executeStatement(query);
    },
  };
}

/**
 * A recording backend for a Store to run on: the root's statements, each
 * transaction `transaction` hands out, and each schema-commit transaction
 * `commitSchemaVersionWithPreflight` hands its preflight, are recorded as
 * reaching that object. Derived, not proxied, so the serialized-resource audit
 * and the factory marks follow every recorded object.
 */
function recordingStoreBackend(base: GraphBackend): Readonly<{
  backend: GraphBackend;
  log: RecordedStatement[];
  transactionsOpened: () => number;
}> {
  const log: RecordedStatement[] = [];
  let opened = 0;
  const commitWithPreflight = requireDefined(
    base.commitSchemaVersionWithPreflight,
  );
  const backend = deriveBackend(base, {
    ...statementRecorders(base, "root", log),
    transaction: (fn, options) =>
      base.transaction((transaction) => {
        opened += 1;
        return fn(
          deriveBackend(
            transaction,
            statementRecorders(transaction, "transaction", log),
          ),
        );
      }, options),
    commitSchemaVersionWithPreflight: (params, preflight) =>
      commitWithPreflight(params, (target) =>
        preflight(
          deriveBackend(
            target,
            statementRecorders(target, "schema-transaction", log),
          ),
        ),
      ),
  });
  return { backend, log, transactionsOpened: () => opened };
}

describe("maintenance opens its own transaction and runs inside it", () => {
  it.each(ENGINES)(
    "%s: validateIdentity issues every identity statement on the transaction it opens",
    async (engine) => {
      const base = await openBackend(engine);
      const recorder = recordingStoreBackend(base);
      const store = await createInitializedStore(
        identityGraph,
        recorder.backend,
      );
      const first = await store.nodes.Person.create({ name: "Alice" });
      const second = await store.nodes.Person.create({ name: "Alicia" });
      await store.identity.assertSame(first, second);
      const tables = createSqlSchema(base.tableNames).tables;
      const opened = recorder.transactionsOpened();
      recorder.log.length = 0;

      await storeRuntime(store).validateIdentity();

      const identityStatementsOn = (receiver: Receiver): number =>
        recorder.log.filter(
          (statement) =>
            statement.receiver === receiver &&
            (statement.text.includes(tables.identityAssertions) ||
              statement.text.includes(tables.identityClosure) ||
              statement.text.includes(tables.identitySeparation)),
        ).length;
      expect({
        transactionsOpened: recorder.transactionsOpened() - opened,
        rootStatements: recorder.log.filter(
          (statement) => statement.receiver === "root",
        ).length,
        identityStatementsOnTheTransaction:
          identityStatementsOn("transaction") > 0,
      }).toEqual({
        transactionsOpened: 1,
        rootStatements: 0,
        identityStatementsOnTheTransaction: true,
      });
    },
  );
});

/** The preflight steps I-O4 orders, named from the statement that marks each. */
type PreflightStep =
  "recorded-write lock" | "identity lock" | "closure rebuild";

function preflightStep(
  text: string,
  closureTable: string,
): PreflightStep | undefined {
  if (text.includes("pg_advisory_xact_lock")) {
    if (text.includes(RECORDED_GRAPH_WRITE_ADVISORY_LOCK))
      return "recorded-write lock";
    if (
      text.includes(`${IDENTITY_ADVISORY_LOCK} `) ||
      text.endsWith(IDENTITY_ADVISORY_LOCK)
    )
      return "identity lock";
    return undefined;
  }
  return text.includes(closureTable) && /\b(DELETE|INSERT)\b/u.test(text) ?
      "closure rebuild"
    : undefined;
}

describe("the schema-commit preflight runs on its operation", () => {
  it("pglite: the recorded-write lock, the identity lock and the closure rebuild reach the schema transaction, in that order", async () => {
    const base = await openBackend("pglite");
    const recorder = recordingStoreBackend(base);
    const store = await createInitializedStore(identityGraph, recorder.backend);
    const first = await store.nodes.Person.create({ name: "Alice" });
    const second = await store.nodes.Person.create({ name: "Alicia" });
    await store.identity.assertSame(first, second);
    const closureTable = createSqlSchema(base.tableNames).tables
      .identityClosure;
    recorder.log.length = 0;

    await store.evolve(
      defineGraphExtension({
        nodes: { Publisher: { properties: { name: { type: "string" } } } },
      }),
    );

    const steps = recorder.log.flatMap((statement) => {
      const step = preflightStep(statement.text, closureTable);
      return step === undefined ? [] : [`${statement.receiver}: ${step}`];
    });
    const firstOccurrences = steps.filter(
      (step, index) => steps.indexOf(step) === index,
    );
    // Recorded on BASE (55052b9de) before the schema fences handed their
    // operation on: every step on the schema-commit transaction, in this order.
    expect(firstOccurrences).toEqual([
      "schema-transaction: recorded-write lock",
      "schema-transaction: identity lock",
      "schema-transaction: closure rebuild",
    ]);
  });
});
