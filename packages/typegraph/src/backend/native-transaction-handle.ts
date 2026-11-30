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
 * 3. **Transaction object** — a Drizzle transaction object that is one per
 *    BEGIN or savepoint and executes only inside it (PostgreSQL's
 *    node-postgres and postgres-js) is identified by itself. Neither driver
 *    reports the transaction's end on the object, so a handle retained after
 *    its transaction resolves that ended transaction, never another.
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
 *    itself on better-sqlite3), is identified by that connection, whichever
 *    Drizzle wrapper of it the bind was handed: a SQLite connection runs one
 *    transaction at a time, so every such bind runs on the same transaction
 *    at any one moment ({@link identifyUnprovenConnectionHandle}).
 *
 * Without proof a binding records nothing and the Store gives its sessions the
 * state of that binding alone: wrongly sharing across bindings is the worse
 * error, and splitting them is what every binding had before this record
 * existed.
 *
 * A savepoint a caller opens resolves the enclosing transaction only where
 * proof 2 or 4 covers it (libSQL and PGlite keep the pinned handle;
 * better-sqlite3 inside an engine-opened transaction keeps the connection).
 * node-postgres and postgres-js hand a caller savepoint a new transaction
 * object with no link to the enclosing one, so its sessions share a state of
 * their own.
 *
 * Residuals, where the driver exposes no signal that would close them:
 *
 * - better-sqlite3 reports THAT a transaction is open, not WHICH. If the
 *   engine's transaction ends implicitly (a trigger's `RAISE(ROLLBACK)`) and
 *   the caller opens another before any lookup or engine publish observes the
 *   end, a lookup inside that one still honours the ended token.
 * - node-postgres keeps the pooled client on a Drizzle transaction object
 *   after its transaction ends and the client returns to the pool. A caller
 *   who keeps using that object past its callback runs statements on
 *   whatever the client does next, a later transaction included, while the
 *   object still resolves the transaction it was opened for.
 *
 * The dialect decides which proof a handle offers (`sqliteNativeHandle`,
 * `postgresNativeHandle`), with the one transaction-object classifier its
 * adoption boundaries use.
 */
import { backendDerivationChain } from "./derive-backend";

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

/**
 * What one bind records: the native transaction (or token) it runs on, and
 * the exact driver handle it was bound over, when the bind had one.
 */
type BoundNativeTransaction = Readonly<{
  nativeTransaction: object;
  handle: object | undefined;
}>;

/** Bound transaction backend → what its bind recorded. */
const BOUND_NATIVE_TRANSACTIONS = new WeakMap<object, BoundNativeTransaction>();

/** Savepoint handle the engine opened → the native transaction it is in. */
const ENGINE_SAVEPOINTS = new WeakMap<object, object>();

/**
 * Every engine token → the probe that verifies it, or `undefined` when the
 * driver has none. Membership is what makes an identity a token.
 */
const TOKEN_PROBES = new WeakMap<
  object,
  ConnectionTransactionProbe | undefined
>();

/** Pinned driver handle → whether its transaction is still open. */
const PINNED_PROBES = new WeakMap<object, () => boolean>();

/** Identities (tokens, pinned handles) whose transaction is known to have ended. */
const ENDED_TOKENS = new WeakSet<object>();

/** Connection → the token of the engine transaction last published on it. */
const PUBLISHED_TOKENS = new WeakMap<object, object>();

/**
 * Whether `token` still identifies the transaction open on its connection:
 * not ended, and, where the driver can be asked, still the connection's
 * published transaction with a transaction open. Marks it ended otherwise.
 */
function isTokenLive(token: object): boolean {
  if (ENDED_TOKENS.has(token)) return false;
  const probe = TOKEN_PROBES.get(token);
  if (probe === undefined) return true;
  if (
    PUBLISHED_TOKENS.get(probe.connection) === token &&
    probe.isTransactionOpen()
  ) {
    return true;
  }
  ENDED_TOKENS.add(token);
  if (PUBLISHED_TOKENS.get(probe.connection) === token) {
    PUBLISHED_TOKENS.delete(probe.connection);
  }
  return false;
}

/**
 * The identity `identity` stands for now: a token or a pinned handle only
 * while its transaction is open, and never again once it was seen ended.
 */
function liveIdentity(identity: object): object | undefined {
  if (TOKEN_PROBES.has(identity)) {
    return isTokenLive(identity) ? identity : undefined;
  }
  if (ENDED_TOKENS.has(identity)) return undefined;
  const isOpen = PINNED_PROBES.get(identity);
  if (isOpen !== undefined && !isOpen()) {
    ENDED_TOKENS.add(identity);
    return undefined;
  }
  return identity;
}

/**
 * The native transaction `handle` runs in, by the proof its kind offers;
 * `undefined` without proof. A bind identifies its transaction once, with
 * this, and records what it found ({@link recordBoundNativeTransaction}).
 */
export function identifyNativeTransaction(
  handle: NativeHandle,
): object | undefined {
  // Proof 1: a savepoint the engine opened.
  const enclosing = ENGINE_SAVEPOINTS.get(handle.handle);
  if (enclosing !== undefined) return liveIdentity(enclosing);
  switch (handle.kind) {
    case "pinned": {
      // Proof 2: the driver's per-transaction handle, whatever connection
      // or client the transaction object also names, while it is open.
      PINNED_PROBES.set(handle.pinned, handle.isOpen);
      return liveIdentity(handle.pinned);
    }
    case "transaction": {
      // Proof 3: the per-BEGIN transaction object itself.
      return handle.handle;
    }
    case "connection": {
      // Proof 4: the token the engine published on the connection, only
      // while the driver confirms it is still the open transaction, and
      // only through a connection detected on this handle's own client.
      if (!handle.detected) return undefined;
      const published = PUBLISHED_TOKENS.get(handle.connection);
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
  return identifyNativeTransaction(handle);
}

/**
 * Records, once per bind, the native transaction `backend` runs on (see
 * {@link identifyNativeTransaction}). A connection-level handle without a
 * live engine token proves no transaction, and is recorded as its detected
 * connection while the driver reports a transaction open on it (see
 * {@link identifyUnprovenConnectionHandle}). Records nothing otherwise
 * without proof.
 */
export function recordNativeTransactionHandle(
  backend: object,
  handle: NativeHandle,
): void {
  recordBoundNativeTransaction(
    backend,
    identifyNativeTransaction(handle) ??
      identifyUnprovenConnectionHandle(handle),
    handle.handle,
  );
}

/**
 * Records that `backend` runs on `nativeTransaction`, the identity its bind
 * found ({@link recordNativeTransactionHandle}) or the token its opener is
 * opening, bound over the exact driver handle `handle` (`undefined` for an
 * opener's own bind). Records nothing for `undefined`.
 */
export function recordBoundNativeTransaction(
  backend: object,
  nativeTransaction: object | undefined,
  handle: object | undefined,
): void {
  if (nativeTransaction !== undefined) {
    BOUND_NATIVE_TRANSACTIONS.set(backend, { nativeTransaction, handle });
  }
}

/**
 * Proof 5, the weakest: a connection-level handle (better-sqlite3's Drizzle
 * database) runs on whatever transaction its connection has open, and a
 * SQLite connection has at most one open at a time. Every bind on that
 * connection while the driver reports a transaction open on it therefore
 * runs, at any one moment, on the same transaction, whichever Drizzle
 * wrapper of the connection it was handed: two adoptions of one
 * caller-begun transaction, through one wrapper or two, are one transaction,
 * and are checked against each other. The connection is the one
 * `resolveConnectionIdentity` (`transaction-resource.ts`) detects on the
 * handle's own client, the identity the serialized-resource audit uses; a
 * connection a backend only declared is a claim, not a fact read off this
 * session, and proves nothing. The identity outlives each transaction run on
 * the connection: what a Store keeps under it is balanced when each adoption
 * ends (`native-transaction-state.ts`). Two connections to one database file
 * run two transactions and are never identified with each other.
 */
function identifyUnprovenConnectionHandle(
  handle: NativeHandle,
): object | undefined {
  if (
    handle.kind !== "connection" ||
    !handle.detected ||
    handle.isTransactionOpen?.() !== true
  ) {
    return undefined;
  }
  CONNECTION_IDENTITIES.add(handle.connection);
  return handle.connection;
}

/** The detected connections proof 5 has identified a transaction by. */
const CONNECTION_IDENTITIES = new WeakSet<object>();

/**
 * Whether `identity`, an identity {@link resolveNativeTransactionHandle}
 * returned, is a connection (proof 5) rather than the engine's identity of
 * one transaction: it outlives the transaction it identifies, so one
 * transaction after another on that connection resolves it.
 */
export function isConnectionTransactionIdentity(identity: object): boolean {
  return CONNECTION_IDENTITIES.has(identity);
}

/**
 * Whether `handle` is a savepoint the engine opened: a bind on it runs in the
 * transaction it encloses, which another bind opened.
 */
export function isEngineSavepoint(handle: object): boolean {
  return ENGINE_SAVEPOINTS.has(handle);
}

/**
 * Records that `backend` is the opener's own bind of the engine transaction
 * `token` identifies. Resolves only while the token is live.
 */
export function recordOpenedNativeTransaction(
  backend: object,
  token: object,
): void {
  recordBoundNativeTransaction(backend, token, undefined);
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
    ENGINE_SAVEPOINTS.set(savepoint, nativeTransaction);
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
  TOKEN_PROBES.set(token, probe);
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
  const probe = TOKEN_PROBES.get(token);
  if (probe !== undefined) {
    PUBLISHED_TOKENS.set(probe.connection, token);
  }
  try {
    return await run();
  } finally {
    ENDED_TOKENS.add(token);
    if (
      probe !== undefined &&
      PUBLISHED_TOKENS.get(probe.connection) === token
    ) {
      PUBLISHED_TOKENS.delete(probe.connection);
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
  for (const link of backendDerivationChain(backend)) {
    const bound = BOUND_NATIVE_TRANSACTIONS.get(link);
    if (bound !== undefined) return liveIdentity(bound.nativeTransaction);
  }
  return undefined;
}

/**
 * Whether `backend`'s bind, the nearest record of its derivation chain, ran
 * over a savepoint the engine opened ({@link recordEngineSavepoint}): a
 * transaction it was handed by its opener is then a savepoint inside a
 * transaction another bind owns, not a native transaction of its own.
 */
export function isEngineSavepointBinding(backend: object): boolean {
  for (const link of backendDerivationChain(backend)) {
    const bound = BOUND_NATIVE_TRANSACTIONS.get(link);
    if (bound !== undefined) {
      return bound.handle !== undefined && ENGINE_SAVEPOINTS.has(bound.handle);
    }
  }
  return false;
}

/**
 * The exact driver handle `backend`'s bind ran over (a caller's transaction
 * object, or a savepoint handle of it), read from the same record as
 * {@link resolveNativeTransactionHandle}, and only while that record's native
 * transaction is live: what an engine built over a handle keys its savepoint
 * units by (`root-savepoint-units.ts`). `undefined` without a live record,
 * or for an opener's own bind, which runs on no caller's handle.
 */
export function resolveBoundTransactionHandle(
  backend: object,
): object | undefined {
  for (const link of backendDerivationChain(backend)) {
    const bound = BOUND_NATIVE_TRANSACTIONS.get(link);
    if (bound !== undefined) {
      return liveIdentity(bound.nativeTransaction) === undefined ? undefined : (
          bound.handle
        );
    }
  }
  return undefined;
}
