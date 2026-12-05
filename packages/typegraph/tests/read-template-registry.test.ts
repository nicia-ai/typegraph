/**
 * The read-template registry's lifetime: a read template's text is a read for
 * exactly as long as an execution of the template is in flight, with no
 * reliance on garbage collection (runtimes such as workerd have no
 * `FinalizationRegistry`).
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { defineGraph, defineNode } from "../src";
import { sql } from "../src/query/sql-fragment";
import {
  asCompiledRowsSql,
  asCompiledSelectSql,
  executeReadTemplate,
  isReadTemplateText,
  observeStatementBrands,
  registerReadTemplate,
} from "../src/query/sql-intent";
import { requireDefined } from "../src/utils/presence";
import { createInitializedStore, createTestBackend } from "./test-utils";

function readTemplate(text: string): Readonly<{ sql: string }> {
  const template = { sql: text };
  registerReadTemplate(asCompiledSelectSql(sql.raw(text)), template);
  return template;
}

function deferred(): Readonly<{ promise: Promise<void>; resolve: () => void }> {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve: requireDefined(resolve) };
}

const Person = defineNode("Person", {
  schema: z.object({ name: z.string() }),
});
const graph = defineGraph({
  id: "read_template_registry",
  nodes: { Person: { type: Person } },
  edges: {},
});

describe("read-template registry", () => {
  it("registers a read template's text only while its execution is in flight", async () => {
    const template = readTemplate("SELECT 'in flight' AS id");
    const execution = deferred();

    expect(isReadTemplateText(template.sql)).toBe(false);
    const executing = executeReadTemplate(template, () => execution.promise);
    expect(isReadTemplateText(template.sql)).toBe(true);
    execution.resolve();
    await executing;

    expect(isReadTemplateText(template.sql)).toBe(false);
  });

  it("unregisters a read template's text when its execution rejects", async () => {
    const template = readTemplate("SELECT 'rejected' AS id");
    const failure = new Error("statement failed");

    await expect(
      executeReadTemplate(template, () => Promise.reject(failure)),
    ).rejects.toBe(failure);
    await expect(
      executeReadTemplate(template, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(isReadTemplateText(template.sql)).toBe(false);
  });

  it("keeps a text shared by overlapping executions registered until the last one settles", async () => {
    const text = "SELECT 'overlapping' AS id";
    const first = readTemplate(text);
    const second = readTemplate(text);
    const firstExecution = deferred();
    const secondExecution = deferred();

    const firstExecuting = executeReadTemplate(
      first,
      () => firstExecution.promise,
    );
    const secondExecuting = executeReadTemplate(
      second,
      () => secondExecution.promise,
    );
    firstExecution.resolve();
    await firstExecuting;
    expect(isReadTemplateText(text)).toBe(true);
    secondExecution.resolve();
    await secondExecuting;

    expect(isReadTemplateText(text)).toBe(false);
  });

  it("never registers the text of a template without the read brand", async () => {
    const template = { sql: "SELECT 'unbranded' AS id" };
    registerReadTemplate(asCompiledRowsSql(sql.raw(template.sql)), template);

    const observed = await executeReadTemplate(template, () =>
      Promise.resolve(isReadTemplateText(template.sql)),
    );

    expect(observed).toBe(false);
    expect(isReadTemplateText(template.sql)).toBe(false);
  });

  it("holds no query template's text once the store's query executions settle", async () => {
    const store = await createInitializedStore(graph, createTestBackend());
    await store.nodes.Person.create({ name: "Alice" });
    const minted: string[] = [];
    const restore = observeStatementBrands(({ brand, statement }) => {
      if (brand === "read" && typeof statement === "string")
        minted.push(statement);
    });

    try {
      const query = store
        .query()
        .from("Person", "p")
        .select((ctx) => ({ name: ctx.p.name }));
      expect(await query.execute()).toEqual([{ name: "Alice" }]);
      expect(await query.execute()).toEqual([{ name: "Alice" }]);
    } finally {
      restore();
    }

    expect(minted).toHaveLength(1);
    expect(minted.filter((text) => isReadTemplateText(text))).toEqual([]);
  });
});
