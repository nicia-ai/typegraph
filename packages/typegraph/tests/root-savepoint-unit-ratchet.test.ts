/**
 * THE RATCHET for transactions and savepoints the backend layer opens.
 *
 * On an engine built over a caller's transaction every transaction it opens
 * is a savepoint of the caller's transaction, a unit of it, and must be
 * opened through the one unit owner (`runRootSavepointUnit`,
 * `src/store/root-savepoint-units.ts`): otherwise a call that opened one
 * beside another call's unit nests inside it, reports success, and loses its
 * effect when the other call rolls back.
 *
 * The invariant: every `X.transaction(...)` / `X.transactionSync(...)` call
 * and every savepoint-control SQL literal under `src/backend` is listed in
 * {@link SAVEPOINT_SITES} with how many there are and why each is routed
 * through the owner or exempt from it. The match is multiset EQUALITY, both
 * directions: a new opener fails until it is listed (and routed, or exempted
 * with its reason), and a removed one must be delisted.
 *
 * The scan parses each file's syntax tree, so a comment or an error message
 * naming `store.transaction()` is not a site.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const BACKEND_ROOT = path.resolve(import.meta.dirname, "../src/backend");

type Site = Readonly<{ count: number; reason: string }>;

const OWNER =
  "the unit owner's own opener: a BEGIN on a database, and on a transaction handle inside runRootSavepointUnit";
const MEMBER =
  "a backend member: on an engine built over a caller's transaction the member is admitted as a call (root-call-admission.ts) and opens its savepoint through the unit owner";
const SESSION_SAVEPOINT =
  "runSessionSavepoint: a savepoint a transaction session opens on its own handle, under the session's savepoint bookkeeping (operation-scope.ts); the schema-adoption probe runs it inside runRootSavepointUnit";

/** Every site, by `file#receiver.member` or `file#SQL <statement>`. */
const SAVEPOINT_SITES: Readonly<Record<string, Site>> = {
  "drizzle/postgres.ts#db.transaction": {
    count: 2,
    reason: `openPostgresEngineTransaction, ${OWNER}`,
  },
  "drizzle/sqlite.ts#db.transaction": {
    count: 2,
    reason:
      "the Drizzle-framed transaction openers, each inside runSqliteEngineTransaction(db, ...), which opens it through runRootSavepointUnit on a transaction object",
  },
  "drizzle/sqlite.ts#storage.transaction": {
    count: 1,
    reason:
      "Durable Object storage's own transaction: never built over a caller's transaction handle",
  },
  "drizzle/sqlite.ts#ctx.self().transaction": { count: 1, reason: MEMBER },
  "drizzle/execution/postgres-execution.ts#db.transaction": {
    count: 1,
    reason:
      "the interactive atomic batch, opened only on a recognized database (isRecognizedInteractivePostgresDatabase): a BEGIN of its own, never a savepoint",
  },
  "drizzle/execution/postgres-execution.ts#neonHttpClient.transaction": {
    count: 1,
    reason: "neon-http's one-request batch: no session and no savepoint",
  },
  "drizzle/execution/postgres-transaction-session.ts#current().db.transaction":
    {
      count: 1,
      reason:
        "the postgres-js driver savepoint scope of a transaction session, entered only from runSessionSavepoint on that session's own handle",
    },
  "session-savepoint.ts#SQL SAVEPOINT": { count: 1, reason: SESSION_SAVEPOINT },
  "session-savepoint.ts#SQL RELEASE SAVEPOINT": {
    count: 2,
    reason: SESSION_SAVEPOINT,
  },
  "session-savepoint.ts#SQL ROLLBACK TO SAVEPOINT": {
    count: 1,
    reason: SESSION_SAVEPOINT,
  },
  "conformance/exact-root-provenance.ts#backend.transaction": {
    count: 1,
    reason: MEMBER,
  },
  "drizzle/postgres-working-copy-operations.ts#allocation.transaction": {
    count: 1,
    reason: MEMBER,
  },
  "drizzle/postgres-working-copy-operations.ts#store.transaction": {
    count: 1,
    reason: "a Store's transaction: opens through its backend's member",
  },
  "drizzle/postgres-working-copy.ts#backend.transaction": {
    count: 1,
    reason: MEMBER,
  },
  "drizzle/postgres-working-copy.ts#control.transaction": {
    count: 3,
    reason: MEMBER,
  },
  "migrate-recorded-time.ts#options.backend.transaction": {
    count: 2,
    reason: MEMBER,
  },
  "types.ts#backend.transaction": { count: 1, reason: MEMBER },
};

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    if (statSync(entry).isDirectory()) return sourceFiles(entry);
    return entry.endsWith(".ts") ? [entry] : [];
  });
}

const SAVEPOINT_CONTROL =
  /^\s*(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)\s/iu;

function isTextLiteral(node: ts.Node): node is ts.LiteralLikeNode {
  return (
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateHead(node)
  );
}

/** Every site under `src/backend`, counted by its {@link SAVEPOINT_SITES} key. */
function scanSites(): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const file of sourceFiles(BACKEND_ROOT)) {
    const relative = path
      .relative(BACKEND_ROOT, file)
      .split(path.sep)
      .join("/");
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === "transaction" ||
          node.expression.name.text === "transactionSync")
      ) {
        const key = `${relative}#${node.expression.expression.getText(source)}.${node.expression.name.text}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      if (isTextLiteral(node)) {
        const control = SAVEPOINT_CONTROL.exec(node.text);
        if (control !== null) {
          const key = `${relative}#SQL ${requireMatch(control[1]).toUpperCase()}`;
          counts[key] = (counts[key] ?? 0) + 1;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return counts;
}

function requireMatch(group: string | undefined): string {
  if (group === undefined) throw new Error("the pattern has one group");
  return group;
}

describe("transactions and savepoints the backend layer opens", () => {
  it("lists every opener under src/backend with its reason, and only those", () => {
    expect(scanSites()).toEqual(
      Object.fromEntries(
        Object.entries(SAVEPOINT_SITES).map(([key, site]) => [key, site.count]),
      ),
    );
  });
});
