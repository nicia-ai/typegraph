/**
 * Server-driver wiring of the commit-outcome check (node-postgres and
 * both postgres-js majors). The cases live in `commit-outcome-wiring.ts`.
 */
import { drizzle } from "drizzle-orm/postgres-js";
import { describe, expect, it } from "vitest";

import { TransactionRolledBackError } from "../../../src";
import { createPostgresBackend } from "../../../src/backend/postgres";
import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import {
  nodePostgresFixture,
  postgresJsFixture,
  registerCommitOutcomeWiringTests,
} from "./commit-outcome-wiring";
import { POSTGRES_JS_4, POSTGRES_JS_VERSIONS } from "./postgres-js-versions";

const TEST_DATABASE_URL = await provisionPostgresTestDatabase(import.meta.url);

describe.runIf(process.env["POSTGRES_URL"])("server drivers", () => {
  registerCommitOutcomeWiringTests(nodePostgresFixture(TEST_DATABASE_URL));
  for (const version of POSTGRES_JS_VERSIONS) {
    registerCommitOutcomeWiringTests(
      postgresJsFixture(TEST_DATABASE_URL, version),
    );
  }

  it("reports postgres-js 4's own rollback report as TypeGraph's rolled-back transaction", async () => {
    const client = POSTGRES_JS_4.connect(TEST_DATABASE_URL, { max: 1 });
    // The driver rejects `begin()` with this plain error when the server
    // answers its COMMIT with ROLLBACK (postgres@4.4.0 `src/index.js:332`).
    const driverReport = Object.assign(
      new Error("TRANSACTION_ROLLED_BACK: The server rolled back"),
      { code: "TRANSACTION_ROLLED_BACK" },
    );
    const reporting = new Proxy(client, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (property !== "begin" || typeof value !== "function") return value;
        return async (...args: unknown[]): Promise<never> => {
          await Reflect.apply(value, target, args);
          throw driverReport;
        };
      },
    });
    const backend = createPostgresBackend(drizzle(reporting), {
      vector: false,
      fulltext: false,
    });
    try {
      const failure = await backend
        .transaction(() => Promise.resolve("resolved"))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(TransactionRolledBackError);
      expect((failure as TransactionRolledBackError).details).toEqual({
        conflict: false,
        detectedBy: "commit-reply",
        causeObserved: false,
      });

      // The same error from the callback itself is the callback's own: it may
      // report another client's transaction.
      const thrown = await backend
        .transaction(() => Promise.reject(driverReport))
        .catch((error: unknown) => error);
      expect(thrown).toBe(driverReport);
    } finally {
      await client.end();
    }
  });
});
