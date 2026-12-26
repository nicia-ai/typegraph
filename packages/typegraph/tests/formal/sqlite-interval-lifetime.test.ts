import type Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { expect, it } from "vitest";

import { createSqliteBackend } from "../../src/backend/drizzle/sqlite";
import { createLocalSqliteBackend } from "../../src/backend/sqlite/local";
import type { TransactionBackend } from "../../src/backend/types";
import { TransactionClosedError } from "../../src/errors";
import { sqliteTap } from "./session-taps";
import {
  SURFACE_LIFETIME_DESIGNS,
  SurfaceLifetimeTrace,
} from "./surface-lifetime-trace";

it.each(["COMMIT", "ROLLBACK"] as const)(
  "retires a raw binding at the next witnessed BEGIN after %s",
  async (ending) => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    const trace = new SurfaceLifetimeTrace(sqliteTap(client));
    const node = { graphId: "g", kind: "Note", id: "late", props: {} };
    trace.attach();
    try {
      const captured = await trace.transaction(
        async (run) => {
          client.exec("BEGIN");
          const result = await run(backend.adoptTransaction(drizzle(client)));
          client.exec(ending);
          return result;
        },
        async (adopted: TransactionBackend) => {
          const view = trace.capture();
          const stale = () => adopted.insertNode(node);
          await trace.call(view, "object", () =>
            adopted.getNode("g", "Note", node.id),
          );
          return { view, stale };
        },
      );
      await trace.transaction(
        (run) => backend.transaction(run),
        async () => {
          const attempt = trace.call(captured.view, "object", captured.stale);
          await expect
            .soft(attempt)
            .rejects.toBeInstanceOf(TransactionClosedError);
        },
      );
      expect(trace.faults).toEqual([]);
      for (const design of SURFACE_LIFETIME_DESIGNS) {
        expect(trace.check(design).status).toBe("conforms");
      }
    } finally {
      trace.detach();
      if (client.inTransaction) client.exec("ROLLBACK");
      await backend.close();
    }
  },
);

it("a root read observing idle retires the binding before a later raw BEGIN", async () => {
  const { backend, db } = createLocalSqliteBackend();
  const client = (db as unknown as { $client: Database.Database }).$client;
  try {
    client.exec("BEGIN");
    const stale = backend.adoptTransaction(db);
    client.exec("ROLLBACK");
    await backend.getNode("g", "Note", "idle");
    client.exec("BEGIN");
    const sent: string[] = [];
    const detach = sqliteTap(client).attach((statement, execute) => {
      sent.push(statement);
      return execute();
    });
    try {
      await expect(stale.getNode("g", "Note", "idle")).rejects.toBeInstanceOf(
        TransactionClosedError,
      );
      expect(sent).toEqual([]);
    } finally {
      detach();
    }
  } finally {
    if (client.inTransaction) client.exec("ROLLBACK");
    await backend.close();
  }
});

it.each(["idle binding", "backend built on a caller transaction"] as const)(
  "refuses a later managed frame through a stale handle (%s)",
  async (path) => {
    const { backend, db } = createLocalSqliteBackend();
    const client = (db as unknown as { $client: Database.Database }).$client;
    const handle = drizzle(client);
    const built =
      path === "idle binding" ? undefined : (
        handle.transaction((tx) => createSqliteBackend(tx))
      );
    try {
      const stale = built ?? backend.adoptTransaction(handle);
      await backend.transaction(async () => {
        const sent: string[] = [];
        const detach = sqliteTap(client).attach((statement, execute) => {
          sent.push(statement);
          return execute();
        });
        try {
          await expect(
            stale.insertNode({
              graphId: "g",
              kind: "Note",
              id: "late",
              props: {},
            }),
          ).rejects.toMatchObject({ code: "TRANSACTION_DOOMED" });
          expect(sent).toEqual([]);
        } finally {
          detach();
        }
      });
      expect(await backend.getNode("g", "Note", "late")).toBeUndefined();
    } finally {
      await built?.close();
      await backend.close();
    }
  },
);
