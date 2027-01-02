/**
 * The one owner of "did the PostgreSQL transaction TypeGraph opened commit,
 * and may it be retried?" for every transaction a bundled PostgreSQL backend
 * opens and commits itself (`capabilities.execution.commitOutcome:
 * "commit-reply"`).
 *
 * **The `COMMIT`'s own reply decides.** A statement that fails inside a
 * PostgreSQL transaction aborts the whole transaction, whether or not the
 * code that issued it caught the error, and whether or not the client ever
 * saw the failure: a node-postgres `query_timeout` rejects on the client
 * while the server is still running the statement, which can then fail there
 * with nobody listening. The server answers the closing `COMMIT` of an
 * aborted transaction with the command tag `ROLLBACK` instead of `COMMIT`,
 * which node-postgres, neon-serverless and PGlite 0.5 resolve as a success.
 * PGlite 0.6 rejects its transaction after reading that same tag.
 * TypeGraph reads the tag of the `COMMIT` that ends the transaction it
 * opened, and adds no statement to do so:
 *
 * - node-postgres and neon-serverless: Drizzle sends `commit` through the
 *   transaction's pinned client, which this module observes for the whole
 *   attempt. The first statement handed to that client once the attempt's
 *   own work is done is that `commit`; its result carries the tag
 *   (`command`).
 * - PGlite: `PGlite.transaction()` sends `COMMIT` through the instance's
 *   `execProtocolStream`, observed from the moment the attempt's work is done
 *   until that `COMMIT` has replied. The instance runs nothing else while the
 *   transaction holds it; the `COMMIT`'s `CommandComplete` message carries
 *   the tag.
 * - postgres-js: the `COMMIT` that `sql.begin()` sends goes through a query
 *   function private to `begin`, so its tag is not reachable. The driver
 *   itself tracks every statement of the transaction and, when one failed,
 *   rolls back and rejects with that failure instead of sending `COMMIT`.
 *   postgres-js 4 also reads the tag itself and rejects when it is not
 *   `COMMIT`; postgres-js 3 resolves. Those rejections are the evidence on
 *   postgres-js ({@link attemptFailure}).
 *
 * Tag `COMMIT`: committed. Tag `ROLLBACK`: {@link TransactionRolledBackError}
 * (`detectedBy: "commit-reply"`), whose `cause` is the first engine error the
 * attempt observed; there may be none, when the failure never reached the
 * client (`causeObserved: false`). A reply that should be readable and was
 * not is an unknown outcome, never a commit. Errors the engine raises at
 * `COMMIT` itself (a deferred constraint, a serialization failure at commit)
 * reject the `COMMIT` and propagate as they are.
 *
 * Work TypeGraph does on the transaction after the callback returned (a
 * revision-clock advance, a capture flush, a pre-commit hook) can meet an
 * aborted session nobody reported. Its statement is refused with `25P02`,
 * and {@link attemptFailure} reports that refusal as the same rolled-back
 * outcome (`detectedBy: "refused-statement"`): no raw `25P02` escapes.
 *
 * Statement failures are observed for two things only: the `cause` of a
 * rolled-back transaction, and whether the failure that ended it is a conflict
 * (a serialization failure or deadlock), which `retry: { attempts }` re-runs. A
 * failure the transaction recovered from, by rolling back to a savepoint, did
 * not end it: the `COMMIT` after it can succeed and lose its reply, so taking
 * its word would repeat committed writes.
 *
 * **Once the `COMMIT`'s reply is lost, nothing after it decides the outcome.**
 * Drizzle sends a `ROLLBACK` then, and rejects with that statement's failure
 * instead of the lost reply when it fails too. The attempt therefore remembers
 * that its `COMMIT` went unanswered ({@link CommitReplyWatch.lost}), whichever
 * error arrives.
 *
 * **Transaction control through a raw-SQL port is unsupported.** A caller
 * holding a port that forwards its SQL text (`tx.sql`, a
 * `transactionWithNative` callback's handle, a schema write's
 * `executeSchemaDdl`) can end or replace the transaction, which cannot be
 * fully detected. As a defence for those known routes, the moment such a
 * port is handed out (`releaseNativeTransaction`) the attempt plants a
 * marker, reads it back right before the `COMMIT`, and is never retried
 * automatically: a failed attempt then reports
 * {@link TransactionOutcomeUnknownError}, since nothing proves the
 * transaction that failed is the one TypeGraph opened. A caller that
 * deliberately carries the marker into a transaction of its own defeats it;
 * that is outside the supported contract.
 *
 * The marker is a transaction-local setting
 * (`SET LOCAL typegraph.transaction_marker = '<value>'`) whose value TypeGraph
 * generates for the attempt from a fixed alphabet. It is ordered on the
 * pinned driver client ahead of every statement handed to it afterwards, so
 * the session receives it before anything the caller sends through the port,
 * in the same tick included: postgres-js takes it at once; on node-postgres,
 * neon-serverless and PGlite it waits for the statements already executing
 * and holds the later ones behind it, so it never overlaps another statement
 * on the client. The read goes through the connection's statement queue so it
 * never overlaps a statement still running. A savepoint of TypeGraph's own
 * that was open when the marker was planted would undo it on rollback, so the
 * marker is planted again right after TypeGraph rolls back to such a
 * savepoint (see {@link NativeTransactionReleasePort.guardSavepoint}). It is
 * planted with `SET LOCAL`, not `SELECT set_config(...)`: a `SET` takes no
 * snapshot, so a `REPEATABLE READ` or `SERIALIZABLE` transaction still takes
 * its snapshot at the callback's first statement. `SET` binds no parameters,
 * so the value is inlined, and its shape is asserted before it is.
 *
 * **The read shares the `COMMIT`'s submission where the client allows it**
 * (`./postgres-control-fusion`): the pinned client is handed
 * `<guard>; commit`, whose guard raises unless the session still carries this
 * attempt's marker. The server abandons the rest of the text at that error, so
 * a transaction that is not the one TypeGraph opened never reaches the
 * `commit`; the check still precedes the commit, and nothing the caller sends
 * can land between the two. The guard's own error becomes the same
 * {@link TransactionOutcomeUnknownError} the separate read reports, and an
 * aborted session refuses the guard with `25P02` as it refuses the read.
 *
 * **The plant shares the `BEGIN`'s submission** on a pool of those clients
 * when the caller is handed the raw handle unconditionally
 * (`transactionWithNative`). There it is known at the `BEGIN` that the marker
 * is needed. `tx.sql` of a `store.transaction()` is only read by some
 * callbacks, so its plant waits for that read and the others pay nothing.
 */
import {
  CompilerInvariantError,
  TransactionOutcomeUnknownError,
  TransactionRolledBackError,
  type TransactionRolledBackErrorDetails,
} from "../../../errors";
import { sql } from "../../../query/sql-fragment";
import {
  carriesEngineSqlState,
  errorChain,
  isDriverRollbackReport,
  isPostgresFailedTransactionError,
  leavesStatementOutcomeOpen,
} from "../../../utils/sql-errors";
import {
  type NativeTransactionReleasePort,
  registerNativeTransactionRelease,
} from "../../native-transaction-release";
import { isEngineAbortRefusal } from "../../transaction-decision";
import {
  rewriteSimpleQuery,
  sendsSimpleQueries,
  withStatementInBegin,
} from "./postgres-control-fusion";
import {
  type AnyPgDatabase,
  type AnyPgTransaction,
  createPostgresExecutionAdapterOn,
  getPgliteClient,
  getPinnedPostgresTransactionClient,
  getPinnedPostgresTransactionConnection,
  hasFunctionProperty,
  isPgliteTransaction,
  isPostgresJsClient,
  replacePinnedPostgresTransactionClient,
} from "./postgres-execution";
import { createSerialExecutionAdapter } from "./statement-queue";
import { ROOT_EXECUTION } from "./transaction-execution";

/**
 * The transaction-local setting that carries the marker. Namespaced so it
 * cannot collide with an application's own custom setting. Both marker
 * statements name it in their text and bind no parameters.
 */
const TRANSACTION_MARKER_SETTING = "typegraph.transaction_marker";

/**
 * The shape of a marker value: 32 lowercase hexadecimal digits. Asserted
 * before a value is inlined into the plant, which `SET` cannot bind.
 */
const MARKER_VALUE_SHAPE = /^[\da-f]{32}$/;

/** A marker value no other attempt and no session-level setting carries. */
function newMarkerValue(): string {
  return globalThis.crypto.randomUUID().replaceAll("-", "");
}

/** The plant of `value`, which must have the marker's shape. */
function plantStatement(value: string): string {
  if (!MARKER_VALUE_SHAPE.test(value)) {
    throw new CompilerInvariantError(
      "A transaction marker value does not have the shape it is inlined with.",
      { value },
    );
  }
  return `SET LOCAL ${TRANSACTION_MARKER_SETTING} = '${value}'`;
}

const READ_MARKER_STATEMENT = sql.raw(
  `SELECT current_setting('${TRANSACTION_MARKER_SETTING}', true) AS marker`,
);

/** Names the guard's refusal in the engine error it raises. */
const MARKER_MISSING_TOKEN = "typegraph-transaction-marker-missing";

/**
 * The statement that raises unless the session carries `value`. The failing
 * branch casts text the engine cannot parse as an integer, and that text reads
 * the setting, so no planner can evaluate it ahead of the comparison.
 */
function guardStatement(value: string): string {
  const setting = `current_setting('${TRANSACTION_MARKER_SETTING}', true)`;
  return `SELECT CASE WHEN ${setting} = '${value}' THEN 0 ELSE CAST('${MARKER_MISSING_TOKEN}' || left(coalesce(${setting}, ''), 0) AS integer) END`;
}

/**
 * Driver-client members that send a statement and return its pending result:
 * node-postgres and PGlite `query`, PGlite `exec` and `sql`, postgres-js
 * `unsafe`. A postgres-js client is also callable as a tagged template.
 */
const STATEMENT_MEMBERS: ReadonlySet<PropertyKey> = new Set([
  "query",
  "exec",
  "sql",
  "unsafe",
]);

/**
 * The driver-client member that opens a nested scope and hands its callback a
 * client of its own: postgres-js `savepoint`, behind Drizzle's nested
 * transactions and TypeGraph's driver savepoint scopes. That client sends its
 * statements on the same session, so it is observed too.
 */
const SCOPED_CLIENT_MEMBER = "savepoint";

/** The normalized text of the statement that ends a committed transaction. */
const COMMIT_STATEMENT = "commit";

/** The command tag PostgreSQL answers a `COMMIT` with when it committed. */
const COMMITTED_TAG = "COMMIT";

/** The command tag PostgreSQL answers a `COMMIT` of an aborted transaction with. */
const ROLLED_BACK_TAG = "ROLLBACK";

/**
 * Where the reply to the `COMMIT` that ends an attempt can be read:
 *
 * - `"client-result"`: from the result the pinned client returns for
 *   Drizzle's `commit` (node-postgres, neon-serverless);
 * - `"pglite-protocol"`: from the PGlite instance's protocol stream;
 * - `"driver-refusal"`: nowhere; the driver refuses to commit a transaction
 *   in which a statement failed (postgres-js);
 * - `"unobserved"`: the transaction's client could not be observed at all;
 * - `"unreadable"`: a PGlite client that does not expose the protocol
 *   stream its `COMMIT` goes through (a wrapper that forwards only
 *   `query` and `transaction`).
 *
 * For the last two the reply cannot be read, so the marker is planted before
 * the callback runs and always read back right before `COMMIT`: an aborted
 * session refuses that read with `25P02`, reported as the rollback it is.
 * That costs two statements, on these clients only.
 */
type CommitReplySource =
  | "client-result"
  | "pglite-protocol"
  | "driver-refusal"
  | "unobserved"
  | "unreadable";

/** Whether the marker must stand in for an unreadable `COMMIT` reply. */
function plantsUpFront(source: CommitReplySource): boolean {
  return source === "unobserved" || source === "unreadable";
}

/** The reply to the first statement sent once an attempt's work was done. */
type CommitReply = Readonly<{
  /** That statement's normalized text; `undefined` when unreadable. */
  statement: string | undefined;
  /** Its command tag; `undefined` when it carried none or failed. */
  tag: string | undefined;
}>;

/** The watch on the statement that ends an attempt. */
interface CommitReplyWatch {
  /** Set once the attempt's own work is done and it is handed to its driver. */
  armed: boolean;
  /** Set once the first statement after arming was handed to the driver. */
  claimed: boolean;
  /** That statement's reply, once it settled. */
  reply: CommitReply | undefined;
  /**
   * The failure that left the `COMMIT` unanswered: it may have succeeded.
   * Where the `COMMIT` is out of sight, any answer lost after arming stands
   * for its own. What the driver does next says nothing about the attempt.
   */
  lost: Readonly<{ error: unknown }> | undefined;
}

/** What one transaction attempt observed on its session. */
interface AttemptEvidence {
  /** Statements sent through the observed client; `undefined` when unobserved. */
  statements: number | undefined;
  /**
   * The first failure that reached the engine, other than a refusal of a
   * statement sent to an already aborted transaction (`25P02`), which is the
   * abort's consequence rather than its cause.
   */
  firstEngineError: unknown;
  /**
   * The failure the replies say the transaction is aborted by: the latest one,
   * other than a refusal because it was already aborted (`25P02`).
   * One submission can hold several statements and gets a single reply, so a
   * failure after another may follow a rollback to a savepoint that succeeded.
   * A failure an aborted transaction gives for a statement's own text takes the
   * place of the real one here, which can hide a conflict but never invent one:
   * the engine raises a conflict only by executing, which an aborted
   * transaction does not. `undefined` once the transaction recovered, and once
   * the answer to a statement was lost: that statement may have been the
   * rollback to a savepoint, or the `COMMIT`.
   */
  abortedBy: Readonly<{ conflict: boolean }> | undefined;
  /**
   * Whether the body rejected and what ended the attempt is settled: the
   * driver's own `ROLLBACK` and its outcome say nothing about it.
   */
  concluded: boolean;
  /** Every failure a statement settled with, by identity. */
  readonly failures: WeakSet<object>;
  /**
   * The reports this attempt made of its own outcome. The type of such an error
   * does not say whose it is: a callback can reject with the report of another
   * transaction, which decides nothing here.
   */
  readonly reports: WeakSet<object>;
  /** Whether the transaction's client is observed, so `failures` is complete. */
  observed: boolean;
  /** Whether the attempt's work was done and it was handed back to its driver to commit. */
  handedToDriver: boolean;
  /**
   * Whether a port that forwards the caller's SQL was handed out: from then
   * on the attempt either commits with its marker read back, or its outcome
   * is unknown and it is never retried.
   */
  released: boolean;
  /**
   * The marker value the `COMMIT` must be guarded with, once the attempt left
   * its verification to the `COMMIT`'s own submission.
   */
  guardedBy: string | undefined;
  /** Whether that guard refused the transaction it was sent to. */
  markerRefused: boolean;
  readonly commitReply: CommitReplyWatch;
}

type StatementObserver = Readonly<{
  sent: () => void;
  succeeded: () => void;
  failed: (error: unknown) => void;
  /**
   * A nested scope of the driver was opened and returned `result`. `entered`
   * tells whether the scope's callback has been called.
   */
  scope: (result: unknown, entered: () => boolean) => void;
  /** A statement was handed to the driver client and returned `result`. */
  handed: (statement: unknown, result: unknown) => void;
  /** The arguments a statement member is called with, in place of `args`. */
  outgoing: (args: readonly unknown[]) => readonly unknown[];
}>;

/**
 * The command tag a node-postgres-style result carries: of a text holding
 * several statements, the last one's.
 */
function commandTagOf(results: unknown): string | undefined {
  const result: unknown = Array.isArray(results) ? results.at(-1) : results;
  if (typeof result !== "object" || result === null) return undefined;
  const command: unknown = Reflect.get(result, "command");
  return typeof command === "string" ? command : undefined;
}

/** Records that the `COMMIT` went unanswered, if that is what `error` says. */
function recordLostCommit(watch: CommitReplyWatch, error: unknown): void {
  if (leavesStatementOutcomeOpen(error)) watch.lost ??= { error };
}

function createStatementObserver(
  evidence: AttemptEvidence,
  isConflict: (error: unknown) => boolean,
  replySource: () => CommitReplySource,
): StatementObserver {
  // Whether a lost answer after the hand-off is known not to be the `COMMIT`'s:
  // `handed` sees that one on a readable client, and PGlite rejects with its
  // failure and sends nothing after it.
  let commitIsWatched = (): boolean =>
    replySource() === "client-result" || replySource() === "pglite-protocol";
  return {
    sent() {
      evidence.statements = (evidence.statements ?? 0) + 1;
    },
    failed(error) {
      if (evidence.concluded) return;
      const answerLost = leavesStatementOutcomeOpen(error);
      if (answerLost) evidence.abortedBy = undefined;
      if (evidence.commitReply.armed && !commitIsWatched()) {
        recordLostCommit(evidence.commitReply, error);
      }
      if (typeof error === "object" && error !== null) {
        evidence.failures.add(error);
      }
      if (!carriesEngineSqlState(error)) return;
      if (isMarkerRefusal(evidence, error)) {
        // TypeGraph's own check, never the failure that led to it.
        evidence.markerRefused = true;
        return;
      }
      if (
        evidence.firstEngineError === undefined &&
        !isPostgresFailedTransactionError(error)
      ) {
        evidence.firstEngineError = error;
      }
      if (!answerLost && !isPostgresFailedTransactionError(error)) {
        evidence.abortedBy = { conflict: isConflict(error) };
      }
    },
    succeeded() {
      // The `COMMIT` of an aborted transaction succeeds too, as a rollback, and
      // so does the `ROLLBACK` a driver sends once the body rejected.
      if (evidence.commitReply.armed || evidence.concluded) return;
      evidence.abortedBy = undefined;
    },
    scope(result, entered) {
      if (!(result instanceof Promise)) return;
      // The driver sends the scope's savepoint statements itself, out of
      // sight. Once the scope ends, the transaction is as it was before it.
      const before = evidence.abortedBy;
      const restore = (): void => {
        if (!evidence.concluded) evidence.abortedBy = before;
      };
      result.then(restore, (error: unknown) => {
        restore();
        // An aborted transaction refuses the savepoint itself. The driver calls
        // the callback only once the savepoint is open: from then on, this
        // transaction's refusals are seen on the scope's own client, and any
        // other one is an error the callback brought from elsewhere.
        if (
          !entered() &&
          typeof error === "object" &&
          error !== null &&
          isPostgresFailedTransactionError(error)
        ) {
          evidence.failures.add(error);
        }
      });
    },
    outgoing(args) {
      const marker = evidence.guardedBy;
      if (
        marker === undefined ||
        !evidence.commitReply.armed ||
        normalizedStatementText(args[0]) !== COMMIT_STATEMENT
      ) {
        return args;
      }
      const guarded = rewriteSimpleQuery(
        args,
        (text) => `${guardStatement(marker)}; ${text}`,
      );
      if (guarded === undefined) {
        // Unguarded, this would commit a transaction nothing has verified.
        throw new CompilerInvariantError(
          "The driver's COMMIT cannot carry the transaction marker's check.",
        );
      }
      return guarded;
    },
    handed(statement, result) {
      const watch = evidence.commitReply;
      if (!watch.armed || watch.claimed) return;
      if (replySource() !== "client-result") return;
      watch.claimed = true;
      const text = normalizedStatementText(statement);
      if (!(result instanceof Promise)) {
        commitIsWatched = () => false;
        watch.reply = { statement: text, tag: undefined };
        return;
      }
      // Attached as the statement is handed over, so this reaction runs
      // before the driver's own continuation sees the result.
      result.then(
        (value: unknown) => {
          watch.reply = { statement: text, tag: commandTagOf(value) };
        },
        (error: unknown) => {
          watch.reply = { statement: text, tag: undefined };
          recordLostCommit(watch, error);
        },
      );
    },
  };
}

/** Whether `error` is the refusal of the guard this attempt's `COMMIT` carried. */
function isMarkerRefusal(evidence: AttemptEvidence, error: unknown): boolean {
  if (evidence.guardedBy === undefined) return false;
  return [...errorChain(error)].some(
    (link) =>
      link instanceof Error && link.message.includes(MARKER_MISSING_TOKEN),
  );
}

/** A statement's text, normalized for comparison; `undefined` when it has none. */
function normalizedStatementText(statement: unknown): string | undefined {
  const text: unknown =
    typeof statement === "string" ? statement
    : typeof statement === "object" && statement !== null ?
      Reflect.get(statement, "text")
    : undefined;
  return typeof text === "string" ?
      text.trim().replaceAll(/\s+/g, " ").toLowerCase()
    : undefined;
}

/**
 * Where each statement stands in the order the session executes them. Every
 * bundled driver executes the statements of one connection in the order they
 * are handed to it: node-postgres, neon-serverless and PGlite as they are
 * called, postgres-js as their lazy query's `then` is first called.
 */
interface HandOffLedger {
  /** Statements handed to the driver client so far. */
  handed: number;
  /** TypeGraph savepoints whose `SAVEPOINT` has not been handed yet. */
  readonly pendingSavepoints: Set<SavepointWatch>;
}

/** One TypeGraph savepoint, and where its `SAVEPOINT` was handed. */
interface SavepointWatch {
  readonly statement: string;
  handedAt: number | undefined;
}

function recordHandOff(ledger: HandOffLedger, statement: unknown): number {
  ledger.handed += 1;
  if (ledger.pendingSavepoints.size > 0) {
    const text = normalizedStatementText(statement);
    for (const watch of ledger.pendingSavepoints) {
      if (watch.statement !== text) continue;
      watch.handedAt = ledger.handed;
      ledger.pendingSavepoints.delete(watch);
      break;
    }
  }
  return ledger.handed;
}

/**
 * Observes a statement's pending result without consuming it or changing its
 * outcome. A native promise gets a side branch whose own rejection is
 * handled. A driver's lazy query object (postgres-js, which only executes once
 * something calls its `then`) instead gets an own `then` that records the
 * outcome on the way through, and calls `onStart` the first time it is
 * called: every consumer — `await`, `catch`, `finally`, the driver's own scope
 * tracking — reaches the outcome through `then`, and nothing here triggers
 * execution early.
 */
function observeOutcome(
  result: unknown,
  observer: StatementObserver,
  onStart: () => void,
): unknown {
  if (result instanceof Promise && result.constructor === Promise) {
    onStart();
    result.then(
      () => {
        observer.succeeded();
      },
      (error: unknown) => {
        observer.failed(error);
      },
    );
    return result;
  }
  if (
    (typeof result === "object" || typeof result === "function") &&
    result !== null &&
    hasFunctionProperty(result, "then")
  ) {
    const inheritedThen = result.then;
    let started = false;
    // A lazy query can be awaited again long after it settled.
    let settled = false;
    const settle = (report: () => void): void => {
      if (settled) return;
      settled = true;
      report();
    };
    // eslint-disable-next-line unicorn/no-thenable -- observes, never replaces, the driver's own lazy `then`
    Object.defineProperty(result, "then", {
      configurable: true,
      writable: true,
      value: function observedThen(
        this: unknown,
        onFulfilled?: unknown,
        onRejected?: unknown,
      ): unknown {
        if (!started) {
          started = true;
          onStart();
        }
        return Reflect.apply(inheritedThen, this, [
          (value: unknown) => {
            settle(() => {
              observer.succeeded();
            });
            if (typeof onFulfilled !== "function") return value;
            const handled: unknown = Reflect.apply(onFulfilled, undefined, [
              value,
            ]);
            return handled;
          },
          (error: unknown) => {
            settle(() => {
              observer.failed(error);
            });
            if (typeof onRejected !== "function") throw error;
            const handled: unknown = Reflect.apply(onRejected, undefined, [
              error,
            ]);
            return handled;
          },
        ]);
      },
    });
    return result;
  }
  onStart();
  return result;
}

/** A proxy must report a non-configurable, read-only property unchanged. */
function isFixedProperty(target: object, property: PropertyKey): boolean {
  const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
  return descriptor?.configurable === false && descriptor.writable === false;
}

/**
 * Holds statements on a client that queues them itself (node-postgres,
 * neon-serverless, PGlite) behind a marker plant still on its way, so the
 * plant is never sent while another statement is executing on the client —
 * node-postgres deprecates that overlap and `pg@9` removes it — and still
 * reaches the session ahead of every statement handed to the client after
 * it. postgres-js queues and pipelines statements on its connection itself,
 * so its plant is sent at once and nothing is ever held.
 */
interface SendGate {
  /** Statements handed to the driver that have not settled, by result. */
  readonly inFlight: Set<Promise<unknown>>;
  /** The plant, while it waits for {@link inFlight} or runs. */
  blocker: Promise<unknown> | undefined;
  readonly ledger: HandOffLedger;
}

/** Tracks a driver's native promise; a lazy query object is never touched. */
function trackInFlight(gate: SendGate, result: unknown): void {
  if (!(result instanceof Promise) || result.constructor !== Promise) return;
  const pending: Promise<unknown> = result;
  gate.inFlight.add(pending);
  const settle = (): void => {
    gate.inFlight.delete(pending);
  };
  pending.then(settle, settle);
}

function observeClient(
  client: object,
  observer: StatementObserver,
  gate: SendGate,
): object {
  function send(statement: () => unknown, text: unknown): unknown {
    observer.sent();
    const blocker = gate.blocker;
    if (blocker === undefined) {
      const result = statement();
      observer.handed(text, result);
      trackInFlight(gate, result);
      return observeOutcome(result, observer, () => {
        recordHandOff(gate.ledger, text);
      });
    }
    // Held behind the plant: its place in the session's order is taken when
    // it is actually handed to the driver, after the plant.
    const handOff = (): unknown => {
      recordHandOff(gate.ledger, text);
      const result = statement();
      observer.handed(text, result);
      return result;
    };
    const held = blocker.then(handOff, handOff);
    trackInFlight(gate, held);
    return observeOutcome(held, observer, ignoreSettlement);
  }
  return new Proxy(client, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || isFixedProperty(target, property)) {
        return value;
      }
      if (property === SCOPED_CLIENT_MEMBER) {
        // The scope's statements run on the client handed to its callback.
        return (...args: unknown[]): unknown => {
          let entered = false;
          const result: unknown = Reflect.apply(
            value,
            target,
            args.map((argument) =>
              typeof argument === "function" ?
                (scoped: unknown, ...rest: unknown[]): unknown => {
                  entered = true;
                  return Reflect.apply(argument, undefined, [
                    (
                      (typeof scoped === "object" && scoped !== null) ||
                      typeof scoped === "function"
                    ) ?
                      observeClient(scoped, observer, gate)
                    : scoped,
                    ...rest,
                  ]);
                }
              : argument,
            ),
          );
          observer.scope(result, () => entered);
          return result;
        };
      }
      if (!STATEMENT_MEMBERS.has(property)) {
        return (...args: unknown[]): unknown =>
          Reflect.apply(value, target, args);
      }
      return (...args: unknown[]): unknown =>
        send(
          () => Reflect.apply(value, target, observer.outgoing(args)),
          args[0],
        );
    },
    apply(target, thisArgument, args: unknown[]) {
      return send(
        () =>
          Reflect.apply(
            target as (...a: unknown[]) => unknown,
            thisArgument,
            args,
          ),
        undefined,
      );
    },
  });
}

/** The PostgreSQL frontend message type byte of a simple query (`'Q'`). */
const SIMPLE_QUERY_MESSAGE = 0x51;

/** The SQL text of a simple-query protocol message; `undefined` for any other. */
function simpleQueryText(message: unknown): string | undefined {
  if (!(message instanceof Uint8Array) || message[0] !== SIMPLE_QUERY_MESSAGE) {
    return undefined;
  }
  // Type byte, 4-byte length, then the NUL-terminated query text.
  return new TextDecoder().decode(message.subarray(5, -1));
}

/** The tag of the last `CommandComplete` among PGlite's parsed replies. */
function commandCompleteTag(replies: unknown): string | undefined {
  if (!Array.isArray(replies)) return undefined;
  let tag: string | undefined;
  for (const reply of replies as readonly unknown[]) {
    if (typeof reply !== "object" || reply === null) continue;
    if (Reflect.get(reply, "name") !== "commandComplete") continue;
    const text: unknown = Reflect.get(reply, "text");
    if (typeof text === "string") tag = text;
  }
  return tag;
}

const PGLITE_PROTOCOL_MEMBER = "execProtocolStream";

/**
 * Reads the reply to the first protocol message the PGlite `instance` is
 * handed from now on — the `COMMIT` its `transaction()` sends once the
 * callback resolved — into `watch`. The instance's own member is shadowed
 * until that message has replied, then put back exactly as it was. Returns
 * the function that puts it back if no message came.
 */
function watchPgliteCommitReply(
  instance: object,
  watch: CommitReplyWatch,
): () => void {
  const inherited: unknown = Reflect.get(instance, PGLITE_PROTOCOL_MEMBER);
  if (typeof inherited !== "function") return ignoreSettlement;
  const previous = Reflect.getOwnPropertyDescriptor(
    instance,
    PGLITE_PROTOCOL_MEMBER,
  );
  function restore(): void {
    if (
      Reflect.getOwnPropertyDescriptor(instance, PGLITE_PROTOCOL_MEMBER)
        ?.value !== observed
    ) {
      return;
    }
    if (previous === undefined) {
      Reflect.deleteProperty(instance, PGLITE_PROTOCOL_MEMBER);
    } else {
      Reflect.defineProperty(instance, PGLITE_PROTOCOL_MEMBER, previous);
    }
  }
  async function observed(this: unknown, ...args: unknown[]): Promise<unknown> {
    if (watch.claimed) return Reflect.apply(inherited as never, this, args);
    watch.claimed = true;
    const statement = normalizedStatementText(simpleQueryText(args[0]));
    try {
      const replies: unknown = await Reflect.apply(
        inherited as never,
        this,
        args,
      );
      watch.reply = { statement, tag: commandCompleteTag(replies) };
      return replies;
    } catch (error) {
      watch.reply = { statement, tag: undefined };
      throw error;
    } finally {
      restore();
    }
  }
  Reflect.defineProperty(instance, PGLITE_PROTOCOL_MEMBER, {
    configurable: true,
    enumerable: false,
    writable: true,
    value: observed,
  });
  return restore;
}

/** Where the reply to `observed`'s `COMMIT` can be read. */
function commitReplySourceOf(
  observed: ObservedClient | undefined,
  onPglite: boolean,
  pglite: object | undefined,
): CommitReplySource {
  if (observed === undefined) return "unobserved";
  if (onPglite) {
    return (
        pglite !== undefined &&
          typeof Reflect.get(pglite, PGLITE_PROTOCOL_MEMBER) === "function"
      ) ?
        "pglite-protocol"
      : "unreadable";
  }
  if (isPostgresJsClient(observed.raw)) return "driver-refusal";
  return "client-result";
}

type RolledBackDetection = TransactionRolledBackErrorDetails["detectedBy"];

function rolledBack(
  evidence: AttemptEvidence,
  detectedBy: RolledBackDetection,
  conflict = evidence.abortedBy?.conflict === true,
): TransactionRolledBackError {
  const report = new TransactionRolledBackError(
    {
      // An attempt that handed out a raw-SQL port is never retried.
      conflict: conflict && !evidence.released,
      detectedBy,
      causeObserved: evidence.firstEngineError !== undefined,
    },
    { cause: evidence.firstEngineError },
  );
  evidence.reports.add(report);
  return report;
}

/**
 * PostgreSQL can answer COMMIT with a ROLLBACK tag. A driver may resolve or
 * reject its transaction promise after receiving that same command reply.
 */
function rollbackFromCommitReply(
  evidence: AttemptEvidence,
): TransactionRolledBackError | undefined {
  const reply = evidence.commitReply.reply;
  if (reply?.statement !== COMMIT_STATEMENT || reply.tag !== ROLLED_BACK_TAG) {
    return undefined;
  }
  return rolledBack(evidence, "commit-reply");
}

/**
 * The outcome of an attempt that failed after a raw-SQL port was handed out:
 * unknown, and never retried. `cause` is the failure; `conflict` tells a
 * caller who knows that the callback sent no transaction control that the
 * attempt is one to run again.
 */
function releasedAttemptFailed(
  evidence: AttemptEvidence,
  cause: unknown,
  conflict: boolean,
): TransactionOutcomeUnknownError {
  const report = new TransactionOutcomeUnknownError(
    { reason: "native-handle-released", conflict },
    { cause },
  );
  evidence.reports.add(report);
  return report;
}

/** The outcome of an attempt whose session no longer carries its marker. */
function transactionEnded(
  evidence: AttemptEvidence,
): TransactionOutcomeUnknownError {
  const report = new TransactionOutcomeUnknownError(
    { reason: "transaction-ended", conflict: false },
    { cause: evidence.firstEngineError },
  );
  evidence.reports.add(report);
  return report;
}

function ignoreSettlement(): void {
  // The observer records the plant's failure; nothing awaits the plant.
}

/**
 * Plants `statement` on the transaction's driver client, and returns where
 * it was handed to the driver (resolving once it is). `rawClient` is the
 * driver client itself, `observedClient` the observing wrapper the
 * transaction's statements go through, which also holds them behind the plant
 * (see {@link SendGate}). Returns `undefined` when the client cannot take it.
 *
 * - postgres-js (`unsafe`) builds a lazy query that executes once its `then`
 *   is called, so `then` is called here, in this tick; the driver sends its
 *   queries in the order they started executing.
 * - node-postgres, neon-serverless and PGlite (`query`): the plant is sent
 *   once every statement already handed to the client has settled, and every
 *   statement handed to the client meanwhile waits for the plant first.
 *
 * Its two driver sends are named exceptions to the admit-then-dispatch
 * primitive (`RAW_SEND_EXCEPTIONS` in
 * tests/transaction-execution-boundary.test.ts): the plant is the opener's
 * own evidence statement, never a dispatch of the transaction it witnesses,
 * is sent at most once per release, is ordered by {@link SendGate} rather
 * than by the primitive, and its outcome is read from `COMMIT`'s reply, so it
 * must not record a doom on the transaction.
 */
function sendPlant(
  statement: string,
  rawClient: object,
  observedClient: object,
  observer: StatementObserver,
  gate: SendGate,
): Promise<number> | undefined {
  if (hasFunctionProperty(observedClient, "unsafe")) {
    const pending: unknown = observedClient.unsafe(statement);
    if (
      (typeof pending === "object" || typeof pending === "function") &&
      pending !== null &&
      hasFunctionProperty(pending, "then")
    ) {
      pending.then(ignoreSettlement, ignoreSettlement);
    }
    return Promise.resolve(gate.ledger.handed);
  }
  if (!hasFunctionProperty(rawClient, "query")) return undefined;
  let handedAt = 0;
  // eslint-disable-next-line no-restricted-properties -- Waits on statements the gate already tracks; it starts none.
  const planted = Promise.allSettled(gate.inFlight).then(() => {
    observer.sent();
    handedAt = recordHandOff(gate.ledger, statement);
    const result = rawClient.query(statement);
    trackInFlight(gate, result);
    return observeOutcome(result, observer, ignoreSettlement);
  });
  gate.blocker = planted;
  const release = (): void => {
    if (gate.blocker === planted) gate.blocker = undefined;
  };
  planted.then(release, release);
  return planted.then(
    () => handedAt,
    () => handedAt,
  );
}

/** The pinned client of an observed transaction attempt. */
type ObservedClient = Readonly<{
  raw: object;
  observer: StatementObserver;
  gate: SendGate;
}>;

type TransactionEvidenceSession = Readonly<{
  /**
   * Resolves when nothing a raw-SQL port could have done stands in the way
   * of the `COMMIT`. Sends nothing unless a port was handed out (or the
   * client is unobserved): then reads this attempt's marker back on the same
   * session, and rejects with {@link TransactionOutcomeUnknownError} unless
   * it is there. Waits for every statement queued on the connection first.
   */
  assertCommittable: () => Promise<void>;
  /** What the opening backend registers for the transaction's native handle. */
  releasePort: NativeTransactionReleasePort;
  /**
   * Waits until nothing this attempt handed to the driver (the plant
   * included) is still running, so the driver's `ROLLBACK` never overlaps
   * it. Never rejects.
   */
  settle: () => Promise<void>;
  /** Ends the evidence: a later release sends nothing. */
  close: () => void;
}>;

/**
 * The marker evidence of one transaction. `observed` is its observed pinned
 * client. With `plantUpFront` (no observed client, or a `COMMIT` reply that
 * cannot be read) the marker is planted at once, through the queue, before
 * the callback runs, and always read. With `guardsCommit` a planted marker is
 * checked by the `COMMIT`'s own submission instead of a read before it.
 * `begunWithMarker` is the marker the transaction's `BEGIN` planted, if any.
 */
async function createTransactionEvidence(
  transaction: AnyPgTransaction,
  evidence: AttemptEvidence,
  observed: ObservedClient | undefined,
  plantUpFront: boolean,
  guardsCommit: boolean,
  begunWithMarker: string | undefined,
): Promise<TransactionEvidenceSession> {
  // The evidence statements are the opener's own, never dispatches of the
  // transaction they witness (bootstrap; pinned by
  // tests/root-execution-boundary.test.ts).
  const session = createSerialExecutionAdapter(
    createPostgresExecutionAdapterOn(ROOT_EXECUTION, transaction),
    getPinnedPostgresTransactionConnection(transaction) ?? transaction,
  );
  // This attempt's marker value, once something planted it: at the latest when
  // the first raw-SQL port is handed out.
  let markerValue = begunWithMarker;
  let closed = false;
  // Where the latest plant was handed to the driver; `undefined` until it is.
  // One the `BEGIN` carried precedes every statement, so no savepoint's
  // rollback undoes it and it is never sent again.
  let plantHandedAt = begunWithMarker === undefined ? undefined : 0;
  // The statement count at the last read that found the marker; a check
  // with nothing sent since has nothing new to learn from the session.
  let verifiedAtStatement: number | undefined;

  if (plantUpFront) {
    markerValue = newMarkerValue();
    await session.execute(sql.raw(plantStatement(markerValue)));
  }

  /** Sends the plant through the observed client; whether it could. */
  function sendObservedPlant(value: string): boolean {
    const client = getPinnedPostgresTransactionClient(transaction);
    if (observed === undefined || client === undefined) return false;
    const handed = sendPlant(
      plantStatement(value),
      observed.raw,
      client,
      observed.observer,
      observed.gate,
    );
    if (handed === undefined) return false;
    plantHandedAt = undefined;
    void handed.then((position) => {
      plantHandedAt = position;
    });
    return true;
  }

  function release(): void {
    if (closed) return;
    evidence.released = true;
    if (markerValue !== undefined) return;
    const value = newMarkerValue();
    if (sendObservedPlant(value)) markerValue = value;
  }

  function guardSavepoint(savepointStatement: string): () => void {
    const ledger = observed?.gate.ledger;
    const statement = normalizedStatementText(savepointStatement);
    if (ledger === undefined || statement === undefined) {
      // Unobserved: the marker was planted before anything else.
      return ignoreSettlement;
    }
    const watch: SavepointWatch = { statement, handedAt: undefined };
    ledger.pendingSavepoints.add(watch);
    return () => {
      ledger.pendingSavepoints.delete(watch);
      // Plant again only when the plant this rollback undid was handed after
      // the savepoint's own `SAVEPOINT`: that savepoint was then opened
      // before anything the caller sent through the handle, so it is a
      // savepoint of the transaction TypeGraph opened. Anything else (the
      // savepoint not identified, the plant still on its way) leaves the
      // attempt to report an unknown outcome rather than mark a transaction
      // it cannot vouch for.
      if (
        closed ||
        markerValue === undefined ||
        watch.handedAt === undefined ||
        plantHandedAt === undefined ||
        plantHandedAt <= watch.handedAt
      ) {
        return;
      }
      sendObservedPlant(markerValue);
    };
  }

  async function readMarker(): Promise<void> {
    if (
      verifiedAtStatement !== undefined &&
      verifiedAtStatement === evidence.statements
    ) {
      return;
    }
    let rows: readonly Readonly<{ marker?: unknown }>[];
    try {
      rows = await session.execute<Readonly<{ marker?: unknown }>>(
        READ_MARKER_STATEMENT,
      );
    } catch (error) {
      // An unobserved transaction is planted before the callback runs; until
      // a raw-SQL port is handed out, nothing can have ended or replaced it.
      if (!evidence.released && isPostgresFailedTransactionError(error)) {
        throw rolledBack(evidence, "refused-statement");
      }
      throw releasedAttemptFailed(
        evidence,
        evidence.firstEngineError ?? error,
        evidence.abortedBy?.conflict === true,
      );
    }
    if (markerValue === undefined || rows[0]?.marker !== markerValue) {
      throw transactionEnded(evidence);
    }
    verifiedAtStatement = evidence.statements;
  }

  return {
    releasePort: { release, guardSavepoint },
    async settle(): Promise<void> {
      const gate = observed?.gate;
      if (gate !== undefined) {
        // eslint-disable-next-line no-restricted-properties -- Waits on statements the gate already tracks; it starts none.
        await Promise.allSettled([gate.blocker, ...gate.inFlight]);
      }
      await session
        .runExclusive(() => Promise.resolve())
        .catch(() => {
          // Settling only waits; the queue's own failures belong to its callers.
        });
    },
    close() {
      closed = true;
    },
    async assertCommittable(): Promise<void> {
      // Every statement queued on the connection settles first, so its
      // failure, if any, has been observed before anything is decided.
      await session.runExclusive(() => Promise.resolve());
      if (
        guardsCommit &&
        observed !== undefined &&
        sendsSimpleQueries(observed.raw)
      ) {
        // Until a raw-SQL port is handed out nothing can have ended or
        // replaced the transaction, and its own `COMMIT` decides.
        if (!evidence.released) return;
        if (markerValue !== undefined) {
          evidence.guardedBy = markerValue;
          return;
        }
      }
      if (evidence.released || markerValue !== undefined) {
        return readMarker();
      }
    },
  };
}

/**
 * What a failed attempt reports, and so whether the retry loop above it may
 * re-run it: the one decision for every way an attempt fails before its
 * `COMMIT` replied — the callback or TypeGraph's own pre-commit work
 * rejecting, the marker refusing, the driver refusing to commit.
 *
 * Without a raw-SQL port handed out:
 *
 * - a statement refused because the transaction was already aborted
 *   (`25P02`, or TypeGraph's own refusal of it before the driver when the
 *   abort is this attempt's own, {@link carriesOwnFailure}), wherever
 *   it surfaced, is the rolled-back transaction it reveals
 *   (`detectedBy: "refused-statement"`);
 * - the driver rolling back and rethrowing a failure the transaction's own
 *   statements met, rather than committing (postgres-js), is the rolled-back
 *   transaction it reports (`detectedBy: "driver"`);
 * - the driver reporting, once the attempt was handed to it, that the server
 *   answered its `COMMIT` with `ROLLBACK` (postgres-js 4) is that rolled-back
 *   transaction (`detectedBy: "commit-reply"`);
 * - anything else propagates unchanged.
 *
 * Once the answer to the `COMMIT` itself was lost, the transaction may have
 * committed, and no error proves otherwise ({@link unansweredCommit}).
 *
 * After a port was handed out, no failure may reach a retry loop as
 * retryable: a refusal of an aborted transaction, the driver's substitution or
 * rollback report, or a failure the backend's conflict classifier accepts is
 * an unknown outcome with that failure as its `cause`. That includes what
 * another transaction reported, which the callback rejected with: a rollback
 * that a conflict caused, or a request for a fresh transaction. Only this
 * attempt's own reports (`evidence.reports`) pass unexamined. Any other
 * rejection is the callback's own error, which no retry loop re-runs, and
 * propagates unchanged.
 */
function attemptFailure(
  evidence: AttemptEvidence,
  error: unknown,
  isConflict: (error: unknown) => boolean,
): unknown {
  if (
    typeof error === "object" &&
    error !== null &&
    evidence.reports.has(error)
  ) {
    return error;
  }
  const rollback = rollbackFromCommitReply(evidence);
  if (rollback !== undefined) return rollback;
  if (evidence.markerRefused) return transactionEnded(evidence);
  const { lost } = evidence.commitReply;
  if (lost !== undefined) return unansweredCommit(evidence, lost.error, error);
  const substitutedByDriver =
    evidence.handedToDriver &&
    typeof error === "object" &&
    error !== null &&
    evidence.failures.has(error);
  const reportedByDriver =
    evidence.handedToDriver && isDriverRollbackReport(error);
  const refusedAsAborted =
    (isPostgresFailedTransactionError(error) &&
      (!evidence.observed || carriesOwnFailure(evidence, error))) ||
    (isEngineAbortRefusal(error) && carriesOwnFailure(evidence, error));
  // What ended the attempt: the failure its transaction is still aborted by, or
  // the rejection itself. A conflict it recovered from is neither, and neither is
  // one from before a lost answer: nothing says that the transaction stayed
  // aborted.
  const conflict = evidence.abortedBy?.conflict === true || isConflict(error);
  if (evidence.released) {
    if (refusedAsAborted) {
      return releasedAttemptFailed(
        evidence,
        evidence.firstEngineError ?? error,
        conflict,
      );
    }
    return substitutedByDriver || reportedByDriver || isConflict(error) ?
        releasedAttemptFailed(evidence, error, conflict)
      : error;
  }
  if (substitutedByDriver) return rolledBack(evidence, "driver", conflict);
  if (reportedByDriver) return rolledBack(evidence, "commit-reply", conflict);
  if (refusedAsAborted)
    return rolledBack(evidence, "refused-statement", conflict);
  return error;
}

/**
 * What an attempt whose `COMMIT` went unanswered reports when its driver
 * rejects with `error`. The `lost` answer itself, or an error that carries it,
 * says so and propagates. Any other error, such as the failure of the
 * `ROLLBACK` the driver sent next, would claim a cause that a caller, or the
 * retry loop, could take for a transaction that saved nothing.
 */
function unansweredCommit(
  evidence: AttemptEvidence,
  lost: unknown,
  error: unknown,
): unknown {
  if (error === lost && evidence.released) {
    return releasedAttemptFailed(evidence, lost, false);
  }
  if ([...errorChain(error)].includes(lost)) return error;
  return new TransactionOutcomeUnknownError(
    { reason: "commit-reply-unread", conflict: false },
    { cause: lost },
  );
}

/**
 * Whether `error` is, or carries as a cause, a failure this attempt's own
 * client returned (`evidence.failures`, recorded by the attempt's statement
 * observer). A `25P02`, or TypeGraph's refusal before the driver
 * ({@link isEngineAbortRefusal}), says that a transaction was aborted, not
 * which one. One that another transaction earned, rethrown from this attempt's
 * callback, is not evidence about this attempt and propagates as the callback's
 * own error.
 */
function carriesOwnFailure(evidence: AttemptEvidence, error: unknown): boolean {
  for (const link of errorChain(error)) {
    if (
      typeof link === "object" &&
      link !== null &&
      evidence.failures.has(link)
    )
      return true;
  }
  return false;
}

/**
 * The outcome of an attempt whose `COMMIT` resolved, from that `COMMIT`'s
 * reply. Returns when it committed; throws otherwise.
 */
function assertCommitReplied(
  evidence: AttemptEvidence,
  source: CommitReplySource,
): void {
  if (source !== "client-result" && source !== "pglite-protocol") return;
  const reply = evidence.commitReply.reply;
  if (reply?.statement === COMMIT_STATEMENT && reply.tag === COMMITTED_TAG)
    return;
  const rollback = rollbackFromCommitReply(evidence);
  if (rollback !== undefined) throw rollback;
  throw new TransactionOutcomeUnknownError(
    { reason: "commit-reply-unread", conflict: false },
    { cause: evidence.firstEngineError },
  );
}

type MarkedTransactionOptions = Readonly<{
  /** The retry owner's own classification of a failure. */
  isConflict: (error: unknown) => boolean;
  /**
   * Whether the engine is one TypeGraph has audited to abandon a simple
   * query's remaining statements at the first error. Without it the marker is
   * always planted and checked by statements of its own.
   */
  fusesControl: boolean;
  /**
   * Whether the body hands a raw-SQL port out in every run, so the marker is
   * needed from the start and its plant can share the `BEGIN`'s submission.
   */
  releasesHandle: boolean;
}>;

/**
 * Runs one transaction TypeGraph opens on `driver` and will commit, with its
 * outcome decided by the reply to its `COMMIT` (see the module comment).
 *
 * `open` opens the transaction and runs the body it is given inside it —
 * `(body) => db.transaction(body, config)`. The body installs the observer
 * and registers the marker's plant as the transaction's native-handle
 * release, both before anything else binds to the transaction, then runs
 * `body`, then reads the marker if a raw-SQL port was handed out; only a body
 * that resolves and passes that check reaches the driver's `COMMIT`, whose
 * reply is then read. A `body` that rejects waits for whatever the attempt
 * still has running and then lets the driver roll back. Every failure before
 * the reply is reported through {@link attemptFailure}.
 *
 * `open` is handed the database to open the transaction on: `driver`, or a
 * view of it whose `BEGIN` also plants the marker.
 */
export async function runMarkedPostgresTransaction<T>(
  driver: AnyPgDatabase,
  open: (
    database: AnyPgDatabase,
    body: (transaction: AnyPgTransaction) => Promise<T>,
  ) => Promise<T>,
  body: (transaction: AnyPgTransaction) => Promise<T>,
  options: MarkedTransactionOptions,
): Promise<T> {
  const { isConflict, fusesControl, releasesHandle } = options;
  const evidence: AttemptEvidence = {
    statements: undefined,
    firstEngineError: undefined,
    abortedBy: undefined,
    concluded: false,
    failures: new WeakSet(),
    reports: new WeakSet(),
    observed: false,
    handedToDriver: false,
    released: false,
    guardedBy: undefined,
    markerRefused: false,
    commitReply: {
      armed: false,
      claimed: false,
      reply: undefined,
      lost: undefined,
    },
  };
  const pglite = getPgliteClient(driver);
  let source: CommitReplySource = "unobserved";
  const observer = createStatementObserver(evidence, isConflict, () => source);
  let restoreClient: (() => void) | undefined;
  let stopPgliteWatch: (() => void) | undefined;
  let begunWithMarker: string | undefined;
  let database = driver;
  if (fusesControl && releasesHandle) {
    const value = newMarkerValue();
    database = withStatementInBegin(driver, plantStatement(value), () => {
      begunWithMarker = value;
    });
  }
  let result: T;
  try {
    result = await open(database, async (transaction) => {
      const gate: SendGate = {
        inFlight: new Set(),
        blocker: undefined,
        ledger: { handed: 0, pendingSavepoints: new Set() },
      };
      let observed: ObservedClient | undefined;
      // Installed for the whole attempt, `COMMIT` included: the reply to the
      // driver's `commit` is read through it.
      restoreClient = replacePinnedPostgresTransactionClient(
        transaction,
        (client) => {
          observed = { raw: client, observer, gate };
          evidence.observed = true;
          return observeClient(client, observer, gate);
        },
      );
      source = commitReplySourceOf(
        observed,
        isPgliteTransaction(transaction),
        pglite,
      );
      let attempt: TransactionEvidenceSession | undefined;
      try {
        attempt = await createTransactionEvidence(
          transaction,
          evidence,
          observed,
          plantsUpFront(source),
          fusesControl && source === "client-result",
          begunWithMarker,
        );
        if (
          !registerNativeTransactionRelease(transaction, attempt.releasePort)
        ) {
          // Nothing would say when the handle escapes: treat it as escaped.
          attempt.releasePort.release();
        }
        const value = await body(transaction);
        await attempt.assertCommittable();
        evidence.handedToDriver = true;
        // The next statement the driver sends is the `COMMIT`.
        evidence.commitReply.armed = true;
        if (source === "pglite-protocol" && pglite !== undefined) {
          stopPgliteWatch = watchPgliteCommitReply(
            pglite,
            evidence.commitReply,
          );
        }
        return value;
      } catch (error) {
        await attempt?.settle();
        evidence.concluded = true;
        throw error;
      } finally {
        attempt?.close();
        // Only a reply read from the client's results needs the observer
        // through the driver's `COMMIT`.
        if (source !== "client-result") {
          restoreClient?.();
          restoreClient = undefined;
        }
      }
    });
  } catch (error) {
    throw attemptFailure(evidence, error, isConflict);
  } finally {
    stopPgliteWatch?.();
    restoreClient?.();
  }
  assertCommitReplied(evidence, source);
  return result;
}
