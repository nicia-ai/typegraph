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

import { type GraphBackend } from "../src";
import {
  resolveWriteFencePlan,
  type WriteFencePlan,
} from "../src/backend/capabilities/write-fence";
import { createLocalPgliteBackend } from "../src/backend/postgres/pglite";
import { createLocalSqliteBackend } from "../src/backend/sqlite/local";
import { operationFacts, withOverrides } from "../src/backend/statements";
import { lockIdentityGraph } from "../src/identity/service-read";
import { renderPostgres } from "../src/query/sql-fragment";
import type { CompiledRowsSql } from "../src/query/sql-intent";
import { enterTransactionOperation } from "./test-utils";

const IDENTITY_ADVISORY_LOCK = "typegraph:identity";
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
