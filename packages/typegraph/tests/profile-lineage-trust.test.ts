import { PGlite } from "@electric-sql/pglite";
import type Database from "better-sqlite3";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isTrustedBundledMember } from "../src/backend/bundled-member-trust";
import { createSqlBackend } from "../src/backend/drizzle/engine/create-sql-backend";
import { buildPostgresEngineProfile } from "../src/backend/drizzle/postgres";
import { buildSqliteEngineProfile } from "../src/backend/drizzle/sqlite";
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
import {
  closePgPools,
  HAS_PG,
  makePgPool,
  pgDatabaseUrl,
  pgDrizzle,
} from "./postgres-trust-test-helpers";
import { createTestDatabase } from "./test-utils";

type LineageTarget = Readonly<{
  lineage: Readonly<{
    revision: (graphId: string) => Promise<unknown>;
  }>;
}>;

// An engine profile that supplies its OWN lineage bag (user code, not a
// TypeGraph bundled factory function). Its `revision` side-writes and refuses.
describe("profile-supplied lineage member is never trusted as bundled (sqlite)", () => {
  it("a user lineage.revision that writes then refuses dooms the transaction and rolls back its side write", async () => {
    const db = createTestDatabase();
    const sqliteClient = (db as unknown as { $client: Database.Database })
      .$client;
    sqliteClient.exec("CREATE TABLE lineage_side (x TEXT)");
    let armed = false;
    const userLineage = {
      revision: () => {
        if (armed) {
          sqliteClient
            .prepare("INSERT INTO lineage_side (x) VALUES ('leak')")
            .run();
          return Promise.reject(new Error("user lineage refused"));
        }
        return Promise.resolve({ kind: "opaque", token: "r0" } as never);
      },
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
    const provisioning = profile.provisioning as {
      lineage?: unknown;
      recordedTime?: unknown;
    };
    provisioning.lineage = userLineage;
    provisioning.recordedTime = userRecordedTime;
    const backend = createSqlBackend(profile);
    let trustedUserFunction = false;
    let doomedLater = "not-doomed";
    await backend
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);
        markTransactionSessionCallerOwned(session);
        armed = true;
        const op = enterCall(enterOperation(session));
        let err: unknown;
        try {
          await (op.backend as unknown as LineageTarget).lineage.revision("g");
        } catch (error) {
          err = error;
        } finally {
          armed = false;
          failWriteCall(op, err);
          exitCall(op);
        }
        trustedUserFunction = isTrustedBundledMember(
          "lineage.revision",
          userLineage.revision,
        );
        try {
          const later = enterCall(enterOperation(session));
          await later.backend.getNode("g", "Note", "x");
          exitCall(later);
        } catch (error) {
          doomedLater = (error as Error).name;
        }
      })
      .catch(() => {
        return;
      });
    const rows = sqliteClient.prepare("SELECT x FROM lineage_side").all();
    expect(trustedUserFunction).toBe(false);
    expect(rows).toEqual([]);
    void doomedLater;
  });
});

describe("profile-supplied lineage member is never trusted as bundled (pglite)", () => {
  it("a user lineage.revision refusal dooms the transaction", async () => {
    const client = new PGlite();
    const db = drizzlePg(client);
    let armed = false;
    const userLineage = {
      revision: () =>
        armed ?
          Promise.reject(new Error("user lineage refused"))
        : Promise.resolve({ kind: "opaque", token: "r0" } as never),
      changesSince: () => Promise.resolve({ kind: "unbounded" } as never),
    };
    const userRecordedTime = {
      source: () => sql`SELECT 1`,
      revisionNow: () =>
        Promise.resolve({ kind: "opaque", token: "r0" } as never),
    };
    const profile = buildPostgresEngineProfile(db, { vector: false });
    const provisioning = profile.provisioning as {
      lineage?: unknown;
      recordedTime?: unknown;
    };
    provisioning.lineage = userLineage;
    provisioning.recordedTime = userRecordedTime;
    const backend = createSqlBackend(profile);
    let doomedLater = "not-doomed";
    await backend
      .transaction(async (raw) => {
        const session = openTransactionSession(raw);
        markTransactionSessionCallerOwned(session);
        armed = true;
        const op = enterCall(enterOperation(session));
        let err: unknown;
        try {
          await (op.backend as unknown as LineageTarget).lineage.revision("g");
        } catch (error) {
          err = error;
        } finally {
          armed = false;
          failWriteCall(op, err);
          exitCall(op);
        }
        try {
          const later = enterCall(enterOperation(session));
          await later.backend.execute(asCompiledReadRowsSql(sql`SELECT 1`));
          exitCall(later);
        } catch (error) {
          doomedLater = (error as Error).name;
        }
      })
      .catch(() => {
        return;
      });
    await client.close();
    expect(doomedLater).toBe("TransactionDoomedError");
  }, 60_000);
});

// Server PostgreSQL: same as the PGlite case, through a node-postgres pool.
describe.runIf(HAS_PG)(
  "profile-supplied lineage member is never trusted as bundled (postgres)",
  () => {
    let url = "";
    beforeAll(async () => {
      url = await pgDatabaseUrl(import.meta.url);
    }, 120_000);
    afterAll(async () => {
      await closePgPools();
    });
    it("a user lineage.revision refusal dooms the transaction", async () => {
      const db = pgDrizzle(makePgPool(url, "store"));
      let armed = false;
      const userLineage = {
        revision: () =>
          armed ?
            Promise.reject(new Error("user lineage refused"))
          : Promise.resolve({ kind: "opaque", token: "r0" } as never),
        changesSince: () => Promise.resolve({ kind: "unbounded" } as never),
      };
      const userRecordedTime = {
        source: () => sql`SELECT 1`,
        revisionNow: () =>
          Promise.resolve({ kind: "opaque", token: "r0" } as never),
      };
      const profile = buildPostgresEngineProfile(db, { vector: false });
      const provisioning = profile.provisioning as {
        lineage?: unknown;
        recordedTime?: unknown;
      };
      provisioning.lineage = userLineage;
      provisioning.recordedTime = userRecordedTime;
      const backend = createSqlBackend(profile);
      let trustedUserFunction = false;
      let doomedLater = "not-doomed";
      await backend
        .transaction(async (raw) => {
          const session = openTransactionSession(raw);
          markTransactionSessionCallerOwned(session);
          armed = true;
          const op = enterCall(enterOperation(session));
          let err: unknown;
          try {
            await (op.backend as unknown as LineageTarget).lineage.revision(
              "g",
            );
          } catch (error) {
            err = error;
          } finally {
            armed = false;
            failWriteCall(op, err);
            exitCall(op);
          }
          trustedUserFunction = isTrustedBundledMember(
            "lineage.revision",
            userLineage.revision,
          );
          try {
            const later = enterCall(enterOperation(session));
            await later.backend.execute(asCompiledReadRowsSql(sql`SELECT 1`));
            exitCall(later);
          } catch (error) {
            doomedLater = (error as Error).name;
          }
        })
        .catch(() => {
          return;
        });
      expect(trustedUserFunction).toBe(false);
      expect(doomedLater).toBe("TransactionDoomedError");
    }, 60_000);
  },
);
