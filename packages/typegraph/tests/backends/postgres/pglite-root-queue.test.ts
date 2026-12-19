import { setImmediate } from "node:timers/promises";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it, vi } from "vitest";

import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { sql } from "../../../src/query/sql-fragment";
import { asCompiledSelectSql } from "../../../src/query/sql-intent";
import { createGate } from "../../concurrency-utils";

it("waits for PGlite startup once and probes live transaction state on every root dispatch", async () => {
  const startup = createGate();
  const extension = createGate();
  const client = new PGlite({
    extensions: {
      paused: {
        name: "paused",
        async setup() {
          extension.open();
          await startup.opened;
          return {};
        },
      },
    },
  });
  const probe = vi.spyOn(client, "isInTransaction");
  const ready = vi.spyOn(client, "ready", "get");
  const waitReady = vi.spyOn(client.waitReady, "then");
  try {
    await extension.opened;
    const backend = createPostgresBackend(drizzle(client), { vector: false });
    const select = asCompiledSelectSql(sql`SELECT 1 AS value`);
    const first = backend.execute<{ value: number }>(select).then(
      (rows) => ({ rows }),
      (error: unknown) => ({ error }),
    );
    try {
      await setImmediate();
      expect(probe).not.toHaveBeenCalled();
    } finally {
      startup.open();
      expect(await first).toEqual({ rows: [{ value: 1 }] });
    }
    expect(probe).toHaveBeenCalledTimes(1);

    await client.exec("BEGIN");
    try {
      await expect(backend.execute(select)).rejects.toMatchObject({
        details: { code: "CONNECTION_TRANSACTION_ACTIVE" },
      });
    } finally {
      await client.exec("ROLLBACK");
    }
    await expect(backend.execute(select)).resolves.toEqual([{ value: 1 }]);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(ready).not.toHaveBeenCalled();
    expect(waitReady).toHaveBeenCalledTimes(1);
  } finally {
    startup.open();
    await client.close();
  }
});
