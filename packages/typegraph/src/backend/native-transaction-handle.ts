/**
 * The one owner of "which native transaction does this transaction backend
 * run on".
 *
 * THE RULE: state is shared only on proof, and proof is bound to the
 * resource. Two bindings resolve one native transaction only when the engine
 * can show they run on the same one:
 *
 * 1. **Engine savepoint** — a savepoint the engine opened itself on a handle
 *    it could identify is the enclosing transaction
 *    ({@link recordEngineSavepoint}).
 * 2. **Pinned transaction handle** — a driver that runs each transaction on a
 *    per-transaction handle of its own (libSQL's `client.transaction()`
 *    handle, PGlite's transaction client), kept by every Drizzle transaction
 *    object and caller savepoint of that transaction, is identified by that
 *    handle, never by the client it was opened from, and only while the
 *    handle reports its transaction open (a trigger's `RAISE(ROLLBACK)` ends
 *    a libSQL transaction mid-callback; both report a finished one closed).
 * 3. **Witnessed transaction object** — for drivers without liveness
 *    evidence on the handle, the adapter observes the actual transaction or
 *    savepoint callback. Its object can be adopted only during that scope.
 * 4. **Verified connection token** — a handle that is only a connection
 *    (better-sqlite3's database, or a Drizzle transaction object over it,
 *    which runs on whatever transaction the connection has; Durable Object
 *    storage) identifies no transaction. A transaction the engine opens on
 *    such a connection gets a token of its own
 *    ({@link createNativeTransactionToken}); the token is honoured only while
 *    the driver confirms, at the moment of the lookup, that the connection
 *    still has a transaction open AND no later engine transaction has been
 *    published on it. A token that fails either check has ended and is never
 *    honoured again. A driver that cannot report its transaction state
 *    (`@libsql/client` before 0.18, sql.js, Durable Object storage) never has
 *    its token honoured through the connection; only the opener's own bind
 *    records it ({@link recordOpenedNativeTransaction}), and only until its
 *    span ends. Which connection a handle runs on is the one answer
 *    `resolveConnectionIdentity` (`transaction-resource.ts`) also gives the
 *    serialized-resource audit; naming the same connection is never itself
 *    proof of the same transaction, only the live token on it is.
 *
 * 5. **Open detected connection** — a connection-level handle with no live
 *    token, bound while the driver reports a transaction open on the
 *    connection detected on its own client (a transaction the caller began
 *    itself on better-sqlite3), shares an identity across all binds in the
 *    observed open interval. Only an idle observation or an owned BEGIN
 *    retires that interval ({@link identifyUnprovenConnectionHandle}).
 *
 * Without proof a binding records nothing and the Store gives its sessions the
 * state of that binding alone: wrongly sharing across bindings is the worse
 * error, and splitting them is what every binding had before this record
 * existed.
 *
 * A savepoint a caller opens resolves the enclosing transaction only where
 * proof 2 or 4 covers it (libSQL and PGlite keep the pinned handle;
 * better-sqlite3 inside an engine-opened transaction keeps the connection).
 * node-postgres and postgres-js give raw caller savepoints a new object
 * with no opener evidence, so adoption refuses them.
 *
 * Residuals, where the driver exposes no signal that would close them:
 *
 * - better-sqlite3 reports THAT a transaction is open, not WHICH. If the
 *   engine's transaction ends implicitly (a trigger's `RAISE(ROLLBACK)`) and
 *   the caller opens another before any lookup or engine publish observes the
 *   end, a lookup inside that one still honours the ended token.
 * The dialect decides which proof a handle offers (`sqliteNativeHandle`,
 * `postgresNativeHandle`), with the one transaction-object classifier its
 * adoption boundaries use.
 */
import { ConfigurationError, TransactionClosedError } from "../errors";
import { backendDerivationChain } from "./derive-backend";
import { nativeTransactionRegistry } from "./native-transaction-registry";

const BUNDLED_TRANSACTION_BACKENDS = new WeakSet<object>();
const BUNDLED_BASE_SYMBOL: unique symbol = Symbol(
  "typegraph.bundledTransactionBase",
);
const PROVEN_ZERO_ROW_REJECTIONS = new WeakSet<object>();
const SAVEPOINT_RECOVERED_ERRORS = new WeakSet<object>();
const BUNDLED_GUARDED_EDGE_CLAIM_MARK: unique symbol = Symbol(
  "typegraph.bundledGuardedEdgeClaim",
);
const BUNDLED_COMMANDS_EXECUTE_MARK: unique symbol = Symbol(
  "typegraph.bundledCommandsExecute",
);
const INTERVAL_PROBES = new WeakMap<object, () => boolean>();

/** Marks a bundled `claimEdgeCardinalityGuarded` function as trusted no-change on refusal. */
export function markBundledGuardedEdgeClaim(member: object): void {
  (member as { [BUNDLED_GUARDED_EDGE_CLAIM_MARK]?: true })[
    BUNDLED_GUARDED_EDGE_CLAIM_MARK
  ] = true;
}

/** Whether `member` is a bundled, undecorated `claimEdgeCardinalityGuarded` implementation. */
export function isBundledGuardedEdgeClaim(member: object): boolean {
  return Object.hasOwn(member, BUNDLED_GUARDED_EDGE_CLAIM_MARK);
}

/** Marks a bundled `commands.execute` function as trusted no-change on claim conflict refusal. */
export function markBundledCommandsExecute(member: object): void {
  (member as { [BUNDLED_COMMANDS_EXECUTE_MARK]?: true })[
    BUNDLED_COMMANDS_EXECUTE_MARK
  ] = true;
}

/** Whether `member` is a bundled, undecorated `commands.execute` implementation. */
export function isBundledCommandsExecute(member: object): boolean {
  return Object.hasOwn(member, BUNDLED_COMMANDS_EXECUTE_MARK);
}

/**
 * Marks an error minted by TypeGraph's bundled `UPDATE ... RETURNING *`
 * implementation when zero rows matched (`!row`), proving no row changed and
 * the database transaction stayed live.
 */
export function markProvenZeroRowRejection<E extends object>(error: E): E {
  PROVEN_ZERO_ROW_REJECTIONS.add(error);
  return error;
}

/** Whether `error` carries the unforgeable zero-row `UPDATE ... RETURNING *` mark. */
export function isProvenZeroRowRejectionError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    PROVEN_ZERO_ROW_REJECTIONS.has(error)
  );
}

/**
 * Marks an error thrown after an engine-internal savepoint (`runSessionSavepoint`)
 * already rolled back cleanly, so the outer transaction stays live even when the
 * error carries a PostgreSQL SQLSTATE.
 */
export function markSavepointRecoveredError(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    SAVEPOINT_RECOVERED_ERRORS.add(error);
  }
}

/** Whether `error` was already recovered by an engine-internal savepoint rollback. */
export function isSavepointRecoveredError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    SAVEPOINT_RECOVERED_ERRORS.has(error)
  );
}

type BoundTransactionRecord = Readonly<{
  nativeTransaction: object;
  handle: object | undefined;
}>;

let activeAdoptionCapture:
  | {
      readonly expectedHandle: unknown;
      record: BoundTransactionRecord | undefined;
    }
  | undefined;

/**
 * Runs a synchronous `adoptTransaction(externalTx)` call and, if a wrapper or
 * Proxy around the adapter hid the returned backend from `boundTransactions`,
 * preserves the native transaction binding recorded for that exact `externalTx`
 * handle during the call. Does NOT mark the returned backend as bundled.
 */
export function captureAdoptedNativeTransaction<T extends object>(
  externalTx: unknown,
  adopt: () => T,
): T {
  const previous = activeAdoptionCapture;
  const capture: {
    readonly expectedHandle: unknown;
    record: BoundTransactionRecord | undefined;
  } = { expectedHandle: externalTx, record: undefined };
  activeAdoptionCapture = capture;
  let adopted: T;
  try {
    adopted = adopt();
  } finally {
    activeAdoptionCapture = previous;
  }
  if (
    capture.record !== undefined &&
    readBoundTransactionRecord(adopted) === undefined
  ) {
    nativeTransactionRegistry.boundTransactions.set(adopted, capture.record);
  }
  return adopted;
}

function readBoundTransactionRecord(
  backend: object,
): BoundTransactionRecord | undefined {
  const boundTransactions = nativeTransactionRegistry.boundTransactions;
  const direct = boundTransactions.get(backend);
  if (direct !== undefined) return direct;

  const derivationSources = nativeTransactionRegistry.derivationSources;
  let current = derivationSources.get(backend);
  if (current === undefined || current === backend) return undefined;
  const parentBound = boundTransactions.get(current);
  if (parentBound !== undefined) return parentBound;

  let next = derivationSources.get(current);
  if (next === undefined) return undefined;
  const visited = new Set<object>([backend, current]);
  while (next !== undefined && !visited.has(next)) {
    const found = boundTransactions.get(next);
    if (found !== undefined) return found;
    visited.add(next);
    current = next;
    next = derivationSources.get(current);
  }
  return undefined;
}

/**
 * Registers an undecorated bundled transaction backend created by TypeGraph's
 * own SQLite or PostgreSQL adapter. A Proxy or `deriveBackend` wrapper around
 * it is NOT in this set, so custom/decorated members fail closed.
 */
export function registerBundledTransactionBackend<T extends object>(
  backend: T,
): T {
  BUNDLED_TRANSACTION_BACKENDS.add(backend);
  if (
    !Object.hasOwn(backend, BUNDLED_BASE_SYMBOL) &&
    Object.isExtensible(backend)
  ) {
    try {
      Object.defineProperty(backend, BUNDLED_BASE_SYMBOL, {
        value: backend,
        configurable: true,
      });
    } catch {
      // Proxy-backed lazy objects resolve `BUNDLED_BASE_SYMBOL` in their own trap.
    }
  }
  return backend;
}

/** Whether `backend` is an undecorated bundled transaction backend. */
export function isBundledTransactionBackend(backend: object): boolean {
  return BUNDLED_TRANSACTION_BACKENDS.has(backend);
}

/**
 * Resolves the underlying bundled transaction backend behind a Proxy or
 * derived wrapper, verified against `BUNDLED_TRANSACTION_BACKENDS`.
 */
export function resolveBundledTransactionBaseViaSymbol(
  backend: object,
): object | undefined {
  if (BUNDLED_TRANSACTION_BACKENDS.has(backend)) return backend;
  try {
    const candidate: unknown = Reflect.get(
      backend,
      BUNDLED_BASE_SYMBOL,
      backend,
    );
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      BUNDLED_TRANSACTION_BACKENDS.has(candidate)
    ) {
      return candidate;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Private symbol key recognized by lazy backends to report their bundled base. */
export const BUNDLED_TRANSACTION_BASE_KEY: unique symbol = BUNDLED_BASE_SYMBOL;

/**
 * Whether the underlying driver explicitly reports that the native transaction
 * `backend` was bound to is no longer open (for example, after a SQLite
 * `RAISE(ROLLBACK)` trigger ended the transaction mid-callback).
 */
export function isNativeTransactionEndedByEngine(backend: object): boolean {
  const bound = readBoundTransactionRecord(backend);
  if (bound === undefined) return false;
  const identity = bound.nativeTransaction;
  const tokenProbe = nativeTransactionRegistry.tokenProbes.get(identity);
  if (tokenProbe !== undefined) {
    return observeConnectionTransaction(tokenProbe.isTransactionOpen) === false;
  }
  const pinnedProbe = nativeTransactionRegistry.pinnedProbes.get(identity);
  if (pinnedProbe !== undefined) {
    return observeConnectionTransaction(pinnedProbe) === false;
  }
  const intervalProbe = INTERVAL_PROBES.get(identity);
  if (intervalProbe !== undefined) {
    return observeConnectionTransaction(intervalProbe) === false;
  }
  return false;
}

/**
 * How the driver confirms, at a lookup, that the connection an engine
 * transaction was opened on still has a transaction open.
 */
export type ConnectionTransactionProbe = Readonly<{
  connection: object;
  isTransactionOpen: () => boolean;
}>;

/** A bound backend's native handle, as its dialect classifies its proof. */
export type NativeHandle =
  | Readonly<{
      /** Proof 3: `handle` is one per BEGIN or savepoint. */
      kind: "transaction";
      handle: object;
    }>
  | Readonly<{
      /**
       * Proof 2: `handle` runs on the per-transaction driver handle
       * `pinned`, whose transaction is open while `isOpen()` says so.
       */
      kind: "pinned";
      handle: object;
      pinned: object;
      isOpen: () => boolean;
    }>
  | Readonly<{
      /**
       * Proof 4, or 5 without a live token: `handle` runs on whatever
       * `connection` has open.
       */
      kind: "connection";
      handle: object;
      connection: object;
      /**
       * Whether `connection` was detected on the handle's own driver
       * client. Only such a connection can verify a token (proof 4): one a
       * backend declared is a claim, not a fact read off this session.
       */
      detected: boolean;
      /**
       * Whether the driver reports a transaction open on `connection` now;
       * absent when it reports none. Proof 5 holds only on a bind that finds
       * one open on a detected connection.
       */
      isTransactionOpen?: () => boolean;
    }>;

/** An unavailable reading does not establish either active or idle. */
function observeConnectionTransaction(
  isTransactionOpen: () => boolean,
): boolean | undefined {
  try {
    return isTransactionOpen();
  } catch {
    return undefined;
  }
}

/**
 * Whether `token` still identifies the transaction open on its connection:
 * not ended, and, where the driver can be asked, still the connection's
 * published transaction with a transaction open. Marks it ended otherwise.
 */
function isTokenLive(token: object): boolean {
  if (nativeTransactionRegistry.endedIdentities.has(token)) return false;
  const probe = nativeTransactionRegistry.tokenProbes.get(token);
  if (probe === undefined) return true;
  if (
    nativeTransactionRegistry.publishedTokens.get(probe.connection) === token
  ) {
    const open = observeConnectionTransaction(probe.isTransactionOpen);
    if (open === undefined) {
      throw new ConfigurationError(
        "The driver could not report the state of the current transaction.",
        { capability: "transactionState" },
      );
    }
    if (open) return true;
  }
  nativeTransactionRegistry.endedIdentities.add(token);
  if (
    nativeTransactionRegistry.publishedTokens.get(probe.connection) === token
  ) {
    nativeTransactionRegistry.publishedTokens.delete(probe.connection);
  }
  return false;
}

/**
 * The identity `identity` stands for now: a token or a pinned handle only
 * while its transaction is open, and never again once it was seen ended.
 */
function liveIdentity(identity: object): object | undefined {
  if (nativeTransactionRegistry.tokenProbes.has(identity)) {
    return isTokenLive(identity) ? identity : undefined;
  }
  if (nativeTransactionRegistry.endedIdentities.has(identity)) return undefined;
  const isOpen = nativeTransactionRegistry.pinnedProbes.get(identity);
  if (isOpen !== undefined && !isOpen()) {
    nativeTransactionRegistry.endedIdentities.add(identity);
    return undefined;
  }
  return identity;
}

/** The native transaction `handle` runs in, by the proof its kind offers. */
function identifyNativeTransaction(handle: NativeHandle): object | undefined {
  // A server driver wrapper has no evidence of its own. Its mapping to an
  // enclosing transaction is useful only during this exact callback.
  if (
    handle.kind === "transaction" &&
    (!nativeTransactionRegistry.witnessedTransactions.has(handle.handle) ||
      nativeTransactionRegistry.endedIdentities.has(handle.handle))
  )
    return undefined;
  // Proof 1: a savepoint the engine opened.
  const enclosing = nativeTransactionRegistry.engineSavepoints.get(
    handle.handle,
  );
  if (enclosing !== undefined) return liveIdentity(enclosing);
  switch (handle.kind) {
    case "pinned": {
      // Proof 2: the driver's per-transaction handle, whatever connection
      // or client the transaction object also names, while it is open.
      nativeTransactionRegistry.pinnedProbes.set(handle.pinned, handle.isOpen);
      return liveIdentity(handle.pinned);
    }
    case "transaction": {
      // Proof 3: this exact driver object is inside its witnessed callback.
      return handle.handle;
    }
    case "connection": {
      // Proof 4: the token the engine published on the connection, only
      // while the driver confirms it is still the open transaction, and
      // only through a connection detected on this handle's own client.
      if (!handle.detected) return undefined;
      const published = nativeTransactionRegistry.publishedTokens.get(
        handle.connection,
      );
      return published !== undefined && isTokenLive(published) ?
          published
        : undefined;
    }
  }
}

/**
 * The native transaction `handle` runs in, by the proof its kind offers (see
 * {@link identifyNativeTransaction}); `undefined` without proof. For an
 * engine built over a caller's transaction handle, which binds no transaction
 * backend of its own whose record could be resolved.
 */
export function resolveNativeTransactionOfHandle(
  handle: NativeHandle,
): object | undefined {
  return (
    identifyNativeTransaction(handle) ??
    identifyUnprovenConnectionHandle(handle)
  );
}

/** The adapter observes both ends of this exact driver callback. */
export async function withWitnessedTransaction<T>(
  handle: object,
  run: () => Promise<T>,
): Promise<T> {
  const witnessed = nativeTransactionRegistry.witnessedTransactions;
  // A reused driver wrapper could let a retained reference address its next
  // transaction. A wrapper can therefore earn this proof only once.
  if (witnessed.has(handle)) throw new TransactionClosedError();
  witnessed.add(handle);
  try {
    return await run();
  } finally {
    nativeTransactionRegistry.endedIdentities.add(handle);
  }
}

/** A released savepoint handle closes even while its enclosing transaction lives. */
export function hasWitnessedTransactionEnded(handle: object): boolean {
  return (
    nativeTransactionRegistry.endedIdentities.has(handle) &&
    nativeTransactionRegistry.witnessedTransactions.has(handle)
  );
}

/**
 * Refuse a pinned native handle whose own driver says the transaction ended.
 * A connection-level flag alone cannot identify which transaction ended.
 */
export function assertNativeAdoptionLive(handle: NativeHandle): void {
  if (
    handle.kind === "connection" ||
    identifyNativeTransaction(handle) !== undefined
  )
    return;
  if (
    handle.kind === "transaction" &&
    !nativeTransactionRegistry.witnessedTransactions.has(handle.handle)
  ) {
    throw new ConfigurationError(
      "TypeGraph cannot verify the lifetime of this PostgreSQL transaction handle.",
      { code: "UNWITNESSED_POSTGRES_TRANSACTION" },
      {
        suggestion:
          "Open the transaction with store.transaction and use tx.sql for application SQL, or use the bundled backend’s transactionWithNative callback.",
      },
    );
  }
  throw new TransactionClosedError();
}

/** Registers the adapter's statement-free classifier on its root. */
export function registerNativeAdoptionClassifier<T extends object>(
  backend: T,
  classify: (handle: object) => NativeHandle,
): T {
  nativeTransactionRegistry.adoptionClassifiers.set(backend, classify);
  return backend;
}

/**
 * Resolves the adoption guard's key before any bind or SQL. Without a
 * dialect proof, preserve exclusion on the literal handle only.
 */
export function nativeAdoptionKey(backend: object, handle: object): object {
  const native = classifyNativeAdoption(backend, handle);
  return native === undefined ? handle : (
      (resolveNativeTransactionOfHandle(native) ?? handle)
    );
}

function classifyNativeAdoption(
  backend: object,
  handle: object,
): NativeHandle | undefined {
  for (const source of backendDerivationChain(backend)) {
    const classify = nativeTransactionRegistry.adoptionClassifiers.get(source);
    if (classify !== undefined) return classify(handle);
  }
  return undefined;
}

/** Whether the binding uses the detected raw connection interval. */
export function usesObservedAdoptionInterval(
  backend: object,
  transaction: object,
  handle: unknown,
): boolean {
  if (typeof handle !== "object" || handle === null) return false;
  const native = classifyNativeAdoption(backend, handle);
  if (native?.kind !== "connection" || !native.detected) return false;
  const interval = nativeTransactionRegistry.observedConnectionIntervals.get(
    native.connection,
  );
  return (
    interval !== undefined &&
    resolveNativeTransactionHandle(transaction) === interval
  );
}

/**
 * Records, once per bind, the native transaction `backend` runs on (see
 * {@link identifyNativeTransaction}). A connection-level handle without a
 * live engine token joins the detected connection’s observed open interval
 * while the driver reports a transaction open on it (see
 * {@link identifyUnprovenConnectionHandle}). Records nothing otherwise
 * without proof.
 */
export function recordNativeTransactionHandle(
  backend: object,
  handle: NativeHandle,
): void {
  const nativeTransaction = resolveNativeTransactionOfHandle(handle);
  if (nativeTransaction !== undefined) {
    const record: BoundTransactionRecord = {
      nativeTransaction,
      handle: handle.handle,
    };
    nativeTransactionRegistry.boundTransactions.set(backend, record);
    if (activeAdoptionCapture?.expectedHandle === handle.handle) {
      activeAdoptionCapture.record = record;
    }
  }
}

/**
 * Proof 5 is the observed open interval on a detected SQLite connection.
 * A new wrapper or active flag alone cannot rule out a missed boundary, so
 * the interval (and any doom) survives until an idle observation or an
 * owned BEGIN proves the prior interval ended.
 */
function identifyUnprovenConnectionHandle(
  handle: NativeHandle,
): object | undefined {
  if (
    handle.kind !== "connection" ||
    !handle.detected ||
    handle.isTransactionOpen === undefined
  ) {
    return undefined;
  }
  const intervals = nativeTransactionRegistry.observedConnectionIntervals;
  const open = observeConnectionTransaction(handle.isTransactionOpen);
  if (open === false) {
    intervals.delete(handle.connection);
    return undefined;
  }
  const existing = intervals.get(handle.connection);
  if (existing !== undefined || open !== true) return existing;
  const identity = Object.freeze({});
  intervals.set(handle.connection, identity);
  INTERVAL_PROBES.set(identity, handle.isTransactionOpen);
  return identity;
}

/**
 * Records that `backend` is the opener's own bind of the engine transaction
 * `token` identifies. Resolves only while the token is live.
 */
export function recordOpenedNativeTransaction(
  backend: object,
  token: object,
): void {
  const record: BoundTransactionRecord = {
    nativeTransaction: token,
    handle: undefined,
  };
  nativeTransactionRegistry.boundTransactions.set(backend, record);
}

/**
 * Records that the engine opened the savepoint `savepoint` on `enclosing`, so
 * a bind on the savepoint's handle records the native transaction
 * `enclosing` runs in. Call it as Drizzle hands the engine the savepoint's
 * handle, before anything is bound on it.
 */
export function recordEngineSavepoint(
  savepoint: object,
  enclosing: NativeHandle,
): void {
  const nativeTransaction = identifyNativeTransaction(enclosing);
  if (nativeTransaction !== undefined) {
    nativeTransactionRegistry.engineSavepoints.set(
      savepoint,
      nativeTransaction,
    );
  }
}

/**
 * A new identity for one transaction the engine is about to open on a
 * connection-level handle. `probe` is how the driver confirms the transaction
 * is still open; `undefined` when it cannot, and the token is then never
 * honoured through the connection.
 */
export function createNativeTransactionToken(
  probe: ConnectionTransactionProbe | undefined,
): object {
  const token = Object.freeze({});
  nativeTransactionRegistry.tokenProbes.set(token, probe);
  return token;
}

/**
 * Runs `run` with `token` published on its connection. Call it once the
 * transaction `token` identifies has begun, around the work that runs inside
 * it AND the COMMIT or ROLLBACK that ends it.
 *
 * The connection's BEGIN succeeding proves that any transaction published on
 * it before has ended (a SQLite connection runs one transaction at a time),
 * so publishing ends it. When `run` settles the token has ended too.
 */
export async function publishConnectionNativeTransaction<T>(
  token: object,
  run: () => Promise<T>,
): Promise<T> {
  const probe = nativeTransactionRegistry.tokenProbes.get(token);
  if (probe !== undefined) {
    nativeTransactionRegistry.observedConnectionIntervals.delete(
      probe.connection,
    );
    nativeTransactionRegistry.publishedTokens.set(probe.connection, token);
  }
  try {
    return await run();
  } finally {
    nativeTransactionRegistry.endedIdentities.add(token);
    if (
      probe !== undefined &&
      nativeTransactionRegistry.publishedTokens.get(probe.connection) === token
    ) {
      nativeTransactionRegistry.publishedTokens.delete(probe.connection);
    }
  }
}

/**
 * The native transaction `backend` runs on: the record of the nearest link of
 * its derivation chain that has one, or `undefined` when no link does or the
 * nearest record is a token that is no longer live.
 */
export function resolveNativeTransactionHandle(
  backend: object,
): object | undefined {
  const bound = readBoundTransactionRecord(backend);
  if (bound === undefined) return undefined;
  if (
    bound.handle !== undefined &&
    hasWitnessedTransactionEnded(bound.handle)
  ) {
    return undefined;
  }
  return liveIdentity(bound.nativeTransaction);
}

/** Whether the backend is bound over a driver's savepoint, rather than its transaction. */
export function isEngineSavepointBinding(backend: object): boolean {
  const handle = resolveBoundTransactionHandle(backend);
  return (
    handle !== undefined &&
    nativeTransactionRegistry.engineSavepoints.has(handle)
  );
}

/**
 * The exact driver handle `backend`'s bind ran over (a caller's transaction
 * object, or a savepoint handle of it), read from the same record as
 * {@link resolveNativeTransactionHandle}, and only while that record's native
 * transaction is live: what an engine built over a handle keys its savepoint
 * units by (`root-savepoint-units.ts`). A closed witnessed handle is returned
 * as the refusal address even after its live native identity has retired.
 * Otherwise returns `undefined` without a live record,
 * or for an opener's own bind, which runs on no caller's handle.
 */
export function resolveBoundTransactionHandle(
  backend: object,
): object | undefined {
  const bound = readBoundTransactionRecord(backend);
  if (bound === undefined) return undefined;
  if (
    bound.handle !== undefined &&
    hasWitnessedTransactionEnded(bound.handle)
  ) {
    return bound.handle;
  }
  return liveIdentity(bound.nativeTransaction) === undefined ? undefined : (
      bound.handle
    );
}
