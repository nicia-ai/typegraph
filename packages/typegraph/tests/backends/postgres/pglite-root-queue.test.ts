import { setImmediate } from "node:timers/promises";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { expect, it, vi } from "vitest";

import { createPostgresBackend } from "../../../src/backend/drizzle/postgres";
import { createLocalPgliteBackend } from "../../../src/backend/postgres/pglite";
import { BackendDisposedError } from "../../../src/errors";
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

it("orders managed PGlite shutdown after an active transaction even when its body also asks to close", async () => {
  const { backend, db, client } = await createLocalPgliteBackend({
    vector: false,
  });
  const peer = createPostgresBackend(db, { vector: false });
  const select = asCompiledSelectSql(sql`SELECT 1 AS value`);
  const entered = createGate();
  const release = createGate();
  const teardown = vi.spyOn(client, "close");
  const running = backend.transaction(async (transaction) => {
    entered.open();
    await release.opened;
    await expect(backend.close()).rejects.toMatchObject({
      details: { code: "SERIALIZED_QUEUE_REENTRANT_SUBMISSION" },
    });
    expect(teardown).not.toHaveBeenCalled();
    return transaction.execute(select);
  });
  await entered.opened;
  const closing = backend.close();
  release.open();
  const [rows] = await Promise.all([running, closing]);
  expect(rows).toEqual([{ value: 1 }]);
  expect(teardown).toHaveBeenCalledTimes(1);
  await expect(peer.execute(select)).rejects.toThrow(BackendDisposedError);
  await backend.close();
  expect(teardown).toHaveBeenCalledTimes(1);
});
