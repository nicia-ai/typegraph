import Database from "better-sqlite3";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import fc from "fast-check";
import { expect, it } from "vitest";

import {
  createSqliteExecutionAdapter,
  lendSqliteAdapter,
  type SqliteDispatchAdapter,
} from "../../../src/backend/drizzle/execution/sqlite-execution";
import { createLazyBackendFactory } from "../../../src/backend/lazy-backend";
import {
  CompilerInvariantError,
  TransactionClosedError,
  TransactionDoomedError,
} from "../../../src/errors";
import { requireDefined } from "../../../src/utils/presence";
import { countedDatabase, insertText } from "./lent-adapter-fixture";

const createBinding = createLazyBackendFactory<undefined, object>([]);
const insert = "INSERT INTO items(value) VALUES (?) RETURNING value";

it("shares statement methods while keeping a private loan's authority on the original client", async () => {
  const first = countedDatabase();
  const second = countedDatabase();
  try {
    const left = lendSqliteAdapter(first.db, { isSync: true }, undefined);
    const right = lendSqliteAdapter(second.db, { isSync: true }, undefined);
    expect(left.adapter).not.toBe(right.adapter);
    expect(Reflect.getPrototypeOf(left.adapter)).toBe(
      Reflect.getPrototypeOf(right.adapter),
    );
    expect(left.adapter).not.toHaveProperty("runFrame");
    expect(left.adapter).not.toHaveProperty("openFrameTransaction");
    expect(Object.hasOwn(left.adapter, "handle")).toBe(false);
    const handle = left.adapter.handle;
    expect(handle).toBe(left.adapter.handle);
    const pending = requireDefined(
      left.adapter.prepare?.(insertText("carried") + " RETURNING id"),
    );
    await expect(async () => pending.execute([])).rejects.toThrow(
      CompilerInvariantError,
    );
    expect(first.sent).toEqual([]);
    first.sqlite.exec("BEGIN");
    second.sqlite.exec("BEGIN");
    left.bind(createBinding(undefined), () => first.sqlite.inTransaction);
    right.bind(createBinding(undefined), () => second.sqlite.inTransaction);
    await pending.execute([]);
    const direct = sql.raw(insertText("left-execute") + " RETURNING id");
    await expect(left.adapter.execute(direct)).resolves.toEqual([
      { id: "left-execute" },
    ]);
    const compiled = left.adapter.compile(
      sql.raw(insertText("left-compiled") + " RETURNING id"),
    );
    await expect(
      requireDefined(left.adapter.executeCompiled?.(compiled)),
    ).resolves.toEqual([{ id: "left-compiled" }]);
    await right.adapter.handle.run(sql.raw(insertText("right")));
    left.close();
    left.release();
    first.sqlite.exec("COMMIT");
    first.sqlite.exec("BEGIN");
    const next = lendSqliteAdapter(first.db, { isSync: true }, undefined);
    next.bind(createBinding(undefined), () => first.sqlite.inTransaction);
    await expect(async () => pending.execute([])).rejects.toThrow(
      TransactionClosedError,
    );
    await expect(handle.run(sql.raw(insertText("expired")))).rejects.toThrow(
      TransactionClosedError,
    );
    await next.adapter.handle.run(sql.raw(insertText("new")));
    next.release();
    right.release();
    first.sqlite.exec("COMMIT");
    second.sqlite.exec("COMMIT");
    expect(first.sent).toEqual([
      insertText("carried") + " RETURNING id",
      insertText("left-execute") + " RETURNING id",
      insertText("left-compiled") + " RETURNING id",
      insertText("new"),
    ]);
    expect(second.sent).toEqual([insertText("right")]);
    expect(first.durableIds()).toEqual([
      "carried",
      "left-compiled",
      "left-execute",
      "new",
    ]);
    expect(second.durableIds()).toEqual(["right"]);
  } finally {
    first.sqlite.close();
    second.sqlite.close();
  }
});

it.each(["execute", "compiled", "prepared", "run"] as const)(
  "refuses a private loan's %s send if preparation ends the transaction",
  async (route) => {
    const { sqlite, db, sent, durableIds } = countedDatabase();
    const text =
      insertText("must-not-autocommit") +
      (route === "run" ? "" : " RETURNING id");
    const query = sql.raw(text);
    const prepare = sqlite.prepare.bind(sqlite);
    let prepares = 0;
    Object.defineProperty(sqlite, "prepare", {
      configurable: true,
      value: (sqlText: string) => {
        const statement = prepare(sqlText);
        if (sqlText === text) {
          prepares += 1;
          sqlite.exec("ROLLBACK");
        }
        return statement;
      },
    });
    const loan = lendSqliteAdapter(db, { isSync: true }, undefined);
    try {
      sqlite.exec("BEGIN");
      loan.bind(createBinding(undefined), () => sqlite.inTransaction);
      const dispatch = async () => {
        switch (route) {
          case "execute": {
            return loan.adapter.execute(query);
          }
          case "compiled": {
            return requireDefined(
              loan.adapter.executeCompiled?.(loan.adapter.compile(query)),
            );
          }
          case "prepared": {
            return requireDefined(loan.adapter.prepare?.(text)).execute([]);
          }
          case "run": {
            return requireDefined(
              loan.adapter.executeCompiledRun?.(loan.adapter.compile(query)),
            );
          }
        }
      };
      const outcome = await dispatch().then(
        () => "fulfilled",
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(TransactionDoomedError);
      expect({
        prepares,
        inTransaction: sqlite.inTransaction,
        sent: [...sent],
        durable: durableIds(),
      }).toEqual({
        prepares: 1,
        inTransaction: false,
        sent: [],
        durable: [],
      });
    } finally {
      loan.release();
      sqlite.close();
    }
  },
);

it("keeps a shared adapter on its own connection regardless of extension properties", async () => {
  const left = countedDatabase();
  const right = countedDatabase();
  try {
    const adapter = createSqliteExecutionAdapter(left.db, { skipProbes: true });
    Object.defineProperty(adapter, "opening", { value: right.db });
    const loan = lendSqliteAdapter(adapter);
    left.sqlite.exec("BEGIN");
    loan.bind(createBinding(undefined), () => left.sqlite.inTransaction);
    await loan.adapter.handle.run(sql.raw(insertText("owned")));
    loan.release();
    left.sqlite.exec("COMMIT");
    expect(left.durableIds()).toEqual(["owned"]);
    expect(right.durableIds()).toEqual([]);
  } finally {
    left.sqlite.close();
    right.sqlite.close();
  }
});

type Step = Readonly<{
  value: string;
  route: "handle" | "execute" | "compiled" | "prepared";
}>;

async function send(
  adapter: SqliteDispatchAdapter,
  step: Step,
): Promise<unknown> {
  const query = sql`INSERT INTO items(value) VALUES (${step.value}) RETURNING value`;
  switch (step.route) {
    case "execute": {
      return adapter.execute(query);
    }
    case "handle": {
      return adapter.handle.all(query);
    }
    case "compiled": {
      return requireDefined(adapter.executeCompiled?.(adapter.compile(query)));
    }
    case "prepared": {
      return requireDefined(adapter.prepare?.(insert)).execute([step.value]);
    }
  }
}

async function run(
  mode: "private" | "adapter" | "wrong-binding",
  steps: readonly Step[],
  commit: boolean,
) {
  const statements: string[] = [];
  const sqlite = new Database(":memory:", {
    verbose: (text) => {
      statements.push(String(text));
    },
  });
  try {
    sqlite.exec("CREATE TABLE items(value TEXT)");
    const db = drizzle(sqlite);
    sqlite.exec("BEGIN");
    const loan =
      mode === "adapter" ?
        lendSqliteAdapter(
          createSqliteExecutionAdapter(db, {
            scope: { kind: "opening-transaction" },
            profileHints: { isSync: true },
            skipProbes: true,
          }),
        )
      : lendSqliteAdapter(db, { isSync: true }, undefined);
    loan.bind(createBinding(undefined), () => sqlite.inTransaction);
    const responses: unknown[] = [];
    for (const step of steps) {
      responses.push(
        await send(
          loan.adapter,
          mode === "wrong-binding" ?
            { ...step, value: step.value + "!" }
          : step,
        ),
      );
    }
    loan.release();
    sqlite.exec(commit ? "COMMIT" : "ROLLBACK");
    const rows = sqlite.prepare("SELECT value FROM items ORDER BY rowid").all();
    return { statements, responses, rows };
  } finally {
    sqlite.close();
  }
}

it("sends the same bound SQL and returns the same rows as a full opening adapter", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.record({
          value: fc.string(),
          route: fc.constantFrom(
            "handle" as const,
            "execute" as const,
            "compiled" as const,
            "prepared" as const,
          ),
        }),
        { minLength: 1, maxLength: 10 },
      ),
      fc.boolean(),
      async (steps, commit) => {
        const reference = await run("adapter", steps, commit);
        expect(await run("private", steps, commit)).toEqual(reference);
        expect(reference.rows).toHaveLength(commit ? steps.length : 0);
      },
    ),
    { numRuns: 32 },
  );
});

it("detects a changed binding before a rollback erases the durable difference", async () => {
  const steps = [{ value: "original", route: "prepared" }] as const;
  const expected = await run("adapter", steps, false);
  const mutant = await run("wrong-binding", steps, false);
  expect(mutant.rows).toEqual(expected.rows);
  expect(mutant.statements).not.toEqual(expected.statements);
  expect(mutant.responses).not.toEqual(expected.responses);
});
