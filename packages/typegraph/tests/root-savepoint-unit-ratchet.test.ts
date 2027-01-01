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

/** The one unit owner every routed opener must reach. */
const UNIT_OWNER = "runRootSavepointUnit";

type Site = Readonly<{
  count: number;
  reason: string;
  /**
   * The call every occurrence must sit inside: {@link UNIT_OWNER} itself, or
   * a wrapper declared in the same file whose body calls it. Unset for a site
   * that is exempt rather than routed.
   */
  routedBy?: string;
  /**
   * A transaction-handle classifier: an occurrence in the branch an
   * `if (!classifier(...))` guards runs on a database (a BEGIN of its own,
   * never a savepoint), and needs no routing.
   */
  databaseGuard?: string;
}>;

const OWNER =
  "the unit owner's own opener: a BEGIN on a database, and on a transaction handle inside runRootSavepointUnit";
const MEMBER =
  "a backend member: on an engine built over a caller's transaction the member is admitted as a call (root-call-admission.ts) and opens its savepoint through the unit owner";
const SESSION_SAVEPOINT =
  "runSessionSavepoint: a savepoint a transaction session opens on its own handle, under the session's savepoint bookkeeping (operation-scope.ts); the schema-adoption probe runs it inside runRootSavepointUnit";

/** Every site, by `file#receiver.member` or `file#SQL <statement>`. */
const SAVEPOINT_SITES: Readonly<Record<string, Site>> = {
  "drizzle/postgres.ts#openOn.transaction": {
    count: 1,
    reason: `openPostgresEngineTransaction on a database, or the view of it whose BEGIN also plants the marker (openDatabaseTransaction refuses a transaction handle), ${OWNER}`,
    routedBy: UNIT_OWNER,
    databaseGuard: "isPostgresTransactionHandle",
  },
  "drizzle/postgres.ts#adoptedHandleDispatch(handle).openTransaction": {
    count: 1,
    reason: `openPostgresEngineTransaction on a transaction handle, ${OWNER}`,
    routedBy: UNIT_OWNER,
  },
  "drizzle/execution/sqlite-execution.ts#frameDispatch().openTransaction": {
    count: 1,
    reason:
      "The Drizzle frame opener uses the adapter's resting execution. Both callers acquire connection ownership before opening.",
  },
  "drizzle/sqlite.ts#executionAdapter.openFrameTransaction": {
    count: 2,
    reason:
      "the Drizzle-framed transaction openers, each inside runSqliteEngineTransaction(db, ...), which opens it through runRootSavepointUnit on a transaction object",
    routedBy: "runSqliteEngineTransaction",
  },
  "drizzle/sqlite.ts#storage.transaction": {
    count: 1,
    reason:
      "Durable Object storage's own transaction: never built over a caller's transaction handle",
  },
  "drizzle/sqlite.ts#ctx.self().transaction": { count: 1, reason: MEMBER },
  "drizzle/execution/transaction-execution.ts#storage.transaction": {
    count: 1,
    reason:
      "openStorageTransaction's own call of the storage runner it is handed; each caller is listed by its handle",
  },
  "drizzle/execution/postgres-execution.ts#db.transaction": {
    count: 2,
    reason:
      "the interactive atomic batch, opened only on a recognized database (isRecognizedInteractivePostgresDatabase): a BEGIN of its own, never a savepoint; and openDatabaseTransaction, which refuses a transaction handle",
  },
  "drizzle/execution/handle-dispatch.ts#db.transaction": {
    count: 2,
    reason:
      "a handle dispatcher's openTransaction (SQLite and PostgreSQL) on the handle it was minted for; each caller is listed by its dispatcher",
  },
  "drizzle/execution/postgres-execution.ts#neonHttpClient.transaction": {
    count: 1,
    reason: "neon-http's one-request batch: no session and no savepoint",
  },
  "drizzle/execution/postgres-transaction-session.ts#scopeDb.transaction": {
    count: 1,
    reason:
      "the postgres-js driver savepoint scope of a transaction session, entered only from runSessionSavepoint on that session's own handle; its opener and the driver's closing rollback are admitted on the session's execution",
  },
  "drizzle/doltlite-connection.ts#SQL SAVEPOINT": {
    count: 1,
    reason:
      "the driver's own transaction(), which better-sqlite3 ships and DoltLite lacks: called inside an open transaction it nests, as better-sqlite3's does; the backend itself opens its units through the unit owner",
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
    count: 1,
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

/** Whether `node` is a call of the function named `name`. */
function isCallOf(node: ts.Node, name: string): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === name
  );
}

/** Whether `node` sits inside a call to `owner` (an argument of it). */
function isInsideCall(node: ts.Node, owner: string): boolean {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current)) {
    current = current.parent;
    if (isCallOf(current, owner)) return true;
  }
  return false;
}

/** Whether `node` sits in the branch an `if (!guard(...))` guards. */
function isInsideNegatedGuard(node: ts.Node, guard: string): boolean {
  let current: ts.Node = node;
  while (!ts.isSourceFile(current)) {
    const child = current;
    current = current.parent;
    if (
      ts.isIfStatement(current) &&
      current.thenStatement === child &&
      ts.isPrefixUnaryExpression(current.expression) &&
      current.expression.operator === ts.SyntaxKind.ExclamationToken &&
      isCallOf(current.expression.operand, guard)
    ) {
      return true;
    }
  }
  return false;
}

/** Whether `source` declares a function `name` whose body calls {@link UNIT_OWNER}. */
function declaresRoutingWrapper(source: ts.SourceFile, name: string): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      const inBody = (inner: ts.Node): void => {
        if (isCallOf(inner, UNIT_OWNER)) found = true;
        ts.forEachChild(inner, inBody);
      };
      if (node.body !== undefined) inBody(node.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/**
 * The execution module's transaction openers (`handle-dispatch.ts`,
 * `postgres-execution.ts`, `transaction-execution.ts`): each opens a
 * transaction on the handle it is handed, at that argument position, so a
 * call of one is an opener of that handle exactly as a direct
 * `handle.transaction(...)` call is. A handle dispatcher's `openTransaction`
 * opens one on the handle it was minted for, and is listed by its receiver.
 */
const OPENER_FUNCTIONS: Readonly<Record<string, number>> = {
  openTransactionOn: 1,
  openDatabaseTransaction: 0,
  openStorageTransaction: 0,
};

/**
 * `receiver.member` for a call that opens a transaction: a
 * `X.transaction(...)` / `X.transactionSync(...)` call, or an execution-module
 * opener called with handle `X` (`X.transaction`).
 */
function openerOf(node: ts.Node, source: ts.SourceFile): string | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    (node.expression.name.text === "transaction" ||
      node.expression.name.text === "transactionSync")
  ) {
    return `${node.expression.expression.getText(source)}.${node.expression.name.text}`;
  }
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    (node.expression.name.text === "openTransaction" ||
      node.expression.name.text === "openFrameTransaction")
  ) {
    return `${node.expression.expression.getText(source)}.${node.expression.name.text}`;
  }
  if (!ts.isIdentifier(node.expression)) return undefined;
  const handleIndex = OPENER_FUNCTIONS[node.expression.text];
  const handle =
    handleIndex === undefined ? undefined : node.arguments[handleIndex];
  return handle === undefined ? undefined : (
      `${handle.getText(source)}.transaction`
    );
}

/**
 * Every site under `src/backend`, counted by its {@link SAVEPOINT_SITES} key,
 * and each occurrence of a routed site that is not inside its owner.
 */
function scanSites(): Readonly<{
  counts: Readonly<Record<string, number>>;
  unrouted: readonly string[];
}> {
  const counts: Record<string, number> = {};
  const unrouted: string[] = [];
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
      const opened = openerOf(node, source);
      if (opened !== undefined) {
        const key = `${relative}#${opened}`;
        counts[key] = (counts[key] ?? 0) + 1;
        const site = SAVEPOINT_SITES[key];
        const owner = site?.routedBy;
        if (
          owner !== undefined &&
          !isInsideCall(node, owner) &&
          (site?.databaseGuard === undefined ||
            !isInsideNegatedGuard(node, site.databaseGuard))
        ) {
          const { line } = source.getLineAndCharacterOfPosition(
            node.getStart(),
          );
          unrouted.push(`${relative}:${String(line + 1)} outside ${owner}`);
        }
        if (
          owner !== undefined &&
          owner !== UNIT_OWNER &&
          !declaresRoutingWrapper(source, owner)
        ) {
          unrouted.push(`${relative}: ${owner} does not call ${UNIT_OWNER}`);
        }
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
  return { counts, unrouted };
}

function requireMatch(group: string | undefined): string {
  if (group === undefined) throw new Error("the pattern has one group");
  return group;
}

describe("transactions and savepoints the backend layer opens", () => {
  it("lists every opener under src/backend with its reason, and only those", () => {
    expect(scanSites().counts).toEqual(
      Object.fromEntries(
        Object.entries(SAVEPOINT_SITES).map(([key, site]) => [key, site.count]),
      ),
    );
  });

  it("opens every routed site inside its owner", () => {
    expect(scanSites().unrouted).toEqual([]);
  });
});
