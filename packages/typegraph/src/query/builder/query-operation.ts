/**
 * How a read built inside a transaction reaches that transaction's session
 * when it executes.
 *
 * A query's public configuration (`QueryBuilderConfig`, `PreparedQueryConfig`)
 * names one `backend`, and every builder step hands that same configuration
 * on, by reference or by spread. A Store building a query inside a
 * transaction also puts a {@link QueryOperationSource} on it, under a
 * module-private key no other module can spell: a `run` function, closed
 * over the transaction's session, that runs one read call on the session
 * through the backend its statements go through. The configuration
 * carries the source as a value; nothing is looked up from the object a query
 * holds. The Store's other transaction reads (`batchOnce`, `neighbors`,
 * `countNeighbors`, `subgraph`, `describe`, `validateStore`, and each read a
 * `batchOnce` callback's builder builds) carry a source the same way, on the
 * context object their statements are sent from. The Store's constructors of
 * those contexts take the session as a required argument, `undefined` only
 * for a root read, so no builder can omit it.
 *
 * Every terminal runs its execution with {@link runQueryExecution}, once per
 * execution: through the source's `run` (one operation of the session for a
 * read built in a transaction, counted as a running read call until its body
 * settles), on the configured backend otherwise. Building or preparing a
 * query enters nothing; a root read allocates nothing.
 *
 * The boundary of one execution:
 *
 * - **Refusals first.** A refusal that needs no statement (an unbound
 *   parameter, a bad argument, a target or capability the read cannot use)
 *   runs before the read is admitted, so a refused call enters nothing.
 *   Compiling the statement belongs to the execution.
 * - **A read is a call.** It is refused at admission while another call's
 *   savepoint unit is open on the session, and it is in flight from admission
 *   until its execution settles, so a unit another call tries to open
 *   meanwhile is refused.
 * - **One call, one admission.** Work one call composes (a selective attempt
 *   and its fallback, a subgraph's closure and fetches, an analysis bracketed
 *   by schema reads) runs under the one admission the call took.
 * - **A stream admits each page on its own.** Each page a `stream()` fetches
 *   is its own statement, issued when the consumer asks for it, and other
 *   calls on the same session may run between pages. A page is therefore its
 *   own execution: nothing is held in flight across the awaits between pages,
 *   so a unit may open between pages, and the next page is then refused.
 */
import { type GraphBackend } from "../../backend/types";
import { requireDefined } from "../../utils/presence";

const QUERY_OPERATION_SOURCE: unique symbol = Symbol(
  "typegraph.queryOperationSource",
);

/**
 * How one execution of a read built in a transaction runs on that
 * transaction's session: `run` admits it as a read call, runs `body` on the
 * backend its statements go through for that execution (the same kind of
 * backend as the `backend` the carrying object names), settles a rejection
 * on the read call's owner (a read is settled like a write: a rejection
 * after an untrusted member resolved dooms the transaction), and releases
 * the call once `body` has settled. `run` is the only way to execute
 * through a source: there is no admission a caller pairs by hand.
 */
export type QueryOperationSource<Backend = GraphBackend> = Readonly<{
  run: <T>(body: (backend: Backend) => Promise<T>) => Promise<T>;
}>;

type CarriesQueryOperationSource<Backend> = Readonly<{
  [QUERY_OPERATION_SOURCE]: QueryOperationSource<Backend>;
}>;

/**
 * Whether `value` carries a source. Only {@link withQueryOperationSource}
 * attaches one, and it types the source by `value`'s own `backend`.
 */
function carriesQueryOperationSource<Backend>(
  value: Readonly<{ backend?: Backend }>,
): value is Readonly<{ backend?: Backend }> &
  CarriesQueryOperationSource<NonNullable<Backend>> {
  return QUERY_OPERATION_SOURCE in value;
}

/**
 * `value` carrying `source`, or `value` itself when there is none. Spread
 * rather than mutated: a configuration is shared by every query built from
 * it. `value` is a configuration or a read context, never a backend; a
 * backend is decorated only through `deriveBackend`.
 */
export function withQueryOperationSource<
  T extends Readonly<{ backend?: unknown }>,
>(
  value: T,
  source: QueryOperationSource<NonNullable<T["backend"]>> | undefined,
): T {
  return source === undefined ? value : (
      { ...value, [QUERY_OPERATION_SOURCE]: source }
    );
}

/** The source `value` carries, so a derived configuration can carry it on. */
export function queryOperationSourceOf<Backend>(
  value: Readonly<{ backend?: Backend }>,
): QueryOperationSource<NonNullable<Backend>> | undefined {
  return carriesQueryOperationSource(value) ?
      value[QUERY_OPERATION_SOURCE]
    : undefined;
}

/**
 * THE lifecycle of one query execution (R1-SPEC "Call", S6): the source's
 * `run` when the read was built in a transaction (admitted inside this
 * promise, so a refusal rejects it before anything is counted; its
 * rejection settled and the call released once `body` has settled), or
 * `body` on the configured backend (`fallback` when there is none). Call it
 * once per public terminal call, after the call's refusals; a stream calls
 * it once per page, so nothing is held in flight between pages.
 */
export function runQueryExecution<Backend, T>(
  value: Readonly<{ backend: Backend }>,
  body: (target: NonNullable<Backend>) => Promise<T>,
): Promise<T>;
export function runQueryExecution<Backend, T>(
  value: Readonly<{ backend?: Backend | undefined }>,
  body: (target: NonNullable<Backend>) => Promise<T>,
  fallback: NonNullable<Backend>,
): Promise<T>;
export async function runQueryExecution<Backend, T>(
  value: Readonly<{ backend?: Backend | undefined }>,
  body: (target: NonNullable<Backend>) => Promise<T>,
  fallback?: NonNullable<Backend>,
): Promise<T> {
  if (carriesQueryOperationSource(value)) {
    return value[QUERY_OPERATION_SOURCE].run(body);
  }
  return body(requireDefined(value.backend ?? fallback));
}
