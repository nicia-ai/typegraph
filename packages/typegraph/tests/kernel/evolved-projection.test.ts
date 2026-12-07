import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createAdapterStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../src";
import { backendDerivationChain } from "../../src/backend/derive-backend";
import { createLocalPgliteBackend } from "../../src/backend/postgres/pglite";
import {
  createSqliteBackend,
  generateSqliteDDL,
} from "../../src/backend/sqlite";
import type { AdapterBackend } from "../../src/backend/types";
import { ConfigurationError } from "../../src/errors";
import { defineGraphExtension } from "../../src/graph-extension";
import * as operationScope from "../../src/store/operation-scope";
import { requireDefined } from "../../src/utils/presence";

const Person = defineNode("EvolvedProjectionPerson", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "kernel_evolved_projection",
  nodes: { EvolvedProjectionPerson: { type: Person } },
  edges: {},
});
const extension = defineGraphExtension({
  nodes: {
    EvolvedProjectionTag: {
      properties: { label: { type: "string", optional: true } },
    },
  },
});

async function expectSessionProjection<TNative>(
  backend: AdapterBackend<TNative>,
): Promise<void> {
  const [store] = await createAdapterStoreWithSchema(graph, backend, {
    history: true,
  });
  const plan = await store.planEvolution(extension);
  if (plan.status !== "change") throw new Error("Expected a change plan.");

  const sourceSpy = vi.spyOn(operationScope, "sessionBackendForNarrowing");
  const narrowSpy = vi.spyOn(operationScope, "narrowSessionSurface");
  try {
    await backend.transactionWithNative(async (_target, nativeTx) => {
      let escapedRead: (() => Promise<unknown>) | undefined;
      await store.withEvolvedTransaction(nativeTx, plan, async (tx) => {
        escapedRead = () => tx.nodes.EvolvedProjectionPerson.find();
        await Promise.resolve();
      });
      const lateRead = Promise.resolve().then(() =>
        requireDefined(escapedRead)(),
      );
      await expect(lateRead).rejects.toMatchObject({
        name: ConfigurationError.name,
        code: "CONFIGURATION_ERROR",
        message:
          "Recorded-time capture session is sealed: it cannot admit more graph work.",
      });
    });
    const sessionBackend: unknown = sourceSpy.mock.results[0]?.value;
    const projected = narrowSpy.mock.calls[0]?.[1];
    if (sessionBackend === undefined || projected === undefined) {
      throw new Error("The evolved binder did not narrow its session.");
    }
    expect(
      backendDerivationChain(projected).find((link) => link === sessionBackend),
    ).toBe(sessionBackend);
  } finally {
    sourceSpy.mockRestore();
    narrowSpy.mockRestore();
  }
}

describe("evolved session projection", () => {
  it("derives from the stored session backend on SQLite", async () => {
    const sqlite = new Database(":memory:");
    for (const statement of generateSqliteDDL()) sqlite.exec(statement);
    try {
      await expectSessionProjection(createSqliteBackend(drizzle(sqlite)));
    } finally {
      sqlite.close();
    }
  });

  it("derives from the stored session backend on PGlite", async () => {
    const { backend } = await createLocalPgliteBackend({ vector: false });
    try {
      await expectSessionProjection(backend);
    } finally {
      await backend.close();
    }
  });
});
