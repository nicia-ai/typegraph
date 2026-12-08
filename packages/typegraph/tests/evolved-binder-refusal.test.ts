/**
 * A refusal while a Store binds its session over a transaction it joins
 * rejects the caller's call; it never leaves the binder's call entered.
 *
 * `withEvolvedTransaction` narrows its recorded session to the evolved
 * callback's execution-lifetime guard. The narrowing runs inside the
 * binder, so a refusal from it reaches the binder's cleanup: the binder's
 * call is settled and its capture released, and the caller's transaction
 * rolls back. The refusal is forced here by handing the binder a session
 * surface built over one root call's write-gateway layer, which
 * `narrowSessionSurface` refuses. O1 projects from the stored session backend,
 * so the injection replaces that source while preserving the refusal.
 */
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createAdapterStoreWithSchema, defineGraph, defineNode } from "../src";
import { deriveBackend } from "../src/backend/derive-backend";
import { createSqliteBackend, generateSqliteDDL } from "../src/backend/sqlite";
import { CompilerInvariantError } from "../src/errors";
import { defineGraphExtension } from "../src/graph-extension";
import * as operationScope from "../src/store/operation-scope";
import { raceTimeout, TIMEOUT_SENTINEL } from "./concurrency-utils";

const REFUSAL_BUDGET_MS = 5000;

const Person = defineNode("BinderRefusalPerson", {
  schema: z.object({ name: z.string() }),
});

const graph = defineGraph({
  id: "evolved_binder_refusal",
  nodes: { BinderRefusalPerson: { type: Person } },
  edges: {},
});

const extension = defineGraphExtension({
  nodes: {
    BinderRefusalTag: {
      properties: { label: { type: "string", optional: true } },
    },
  },
});

describe("a refusal while withEvolvedTransaction binds its session", () => {
  it("rejects the caller's call and rolls the evolution back, instead of hanging", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    const backend = createSqliteBackend(drizzle(sqlite));
    try {
      expect(backend.adoptSchemaWriteTransaction).toBeDefined();
      const [store] = await createAdapterStoreWithSchema(graph, backend, {
        history: true,
      });
      const plan = await store.planEvolution(extension);
      if (plan.status !== "change") throw new Error("Expected a change plan.");

      const sessionBackend = vi
        .spyOn(operationScope, "sessionBackendForNarrowing")
        .mockImplementation((session) =>
          deriveBackend(operationScope.enterOperation(session).backend, {}),
        );
      const callback = vi.fn(() => Promise.resolve("unreached"));
      let forcedSurfaces = 0;
      const settled = await (async () => {
        try {
          return await raceTimeout(
            backend
              .transactionWithNative((_target, nativeTx) =>
                store.withEvolvedTransaction(nativeTx, plan, callback),
              )
              .then(
                () => "resolved" as const,
                (error: unknown) => error,
              ),
            REFUSAL_BUDGET_MS,
          );
        } finally {
          forcedSurfaces = sessionBackend.mock.calls.length;
          sessionBackend.mockRestore();
        }
      })();

      expect(settled).not.toBe(TIMEOUT_SENTINEL);
      expect(settled).toBeInstanceOf(CompilerInvariantError);
      expect((settled as CompilerInvariantError).message).toBe(
        "A session's statement surface cannot be narrowed to a derivation of one root call's write-gateway layer.",
      );
      expect(forcedSurfaces).toBe(1);
      expect(callback).not.toHaveBeenCalled();
      // The caller's transaction rolled back with the schema write, and the
      // store takes a write afterwards: nothing of the refused binder holds on.
      expect(await backend.getActiveSchema(graph.id)).toMatchObject({
        version: plan.baseline.version,
      });
      await expect(
        store.nodes.BinderRefusalPerson.create({ name: "after" }),
      ).resolves.toMatchObject({ name: "after" });
    } finally {
      sqlite.close();
    }
  });
});
