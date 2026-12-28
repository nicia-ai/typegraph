/**
 * The bound parameters of TypeGraph's set-update statement (`updateNodeSet`,
 * `compareAndSetNode`): the one owner of the fragments that bind values in
 * it, shared by the statement builder (`drizzle/operations/nodes.ts`'s
 * `buildUpdateNodeSet`) and by the Store, which refuses a set update whose
 * statement cannot fit the executing port's `maxBindParameters` before the
 * update's rollback unit opens.
 *
 * The patch and each expectation predicate are built here, once, and the
 * builder embeds exactly these fragments, so the count reads the bindings the
 * statement carries rather than estimating them: a `compareAndSet()`
 * expectation of `null` or of absence binds no value, and a patch binds one
 * parameter per property on SQLite and one document on PostgreSQL. What the
 * statement binds besides them is fixed
 * ({@link NODE_SET_UPDATE_FIXED_BIND_COUNT}); a test compiles the statement
 * on both dialects and holds the count to its parameters.
 *
 * The module issues no statement and depends on no driver, so Store code may
 * call it. It describes TypeGraph's own statement: a custom port that
 * implements the members itself compiles a statement of its own.
 */
import { getDialect } from "../query/dialect";
import type { DialectAdapter } from "../query/dialect/types";
import { jsonPointer } from "../query/json-pointer";
import {
  countSqlParameters,
  sql as portableSql,
  type SqlFragment,
} from "../query/sql-fragment";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";
import type {
  CompareAndSetNodeParams,
  NodePropertyExpectation,
  SqlDialect,
  UpdateNodeSetParams,
} from "./types";

/**
 * The parameters the set-update statement binds besides its candidate query,
 * its patch and its expectations: the graph id and the kind of its key
 * relation, and the update timestamp.
 */
const NODE_SET_UPDATE_FIXED_BIND_COUNT = 3;

/** What decides the set-update statement's bindings. */
export type NodeSetUpdateBindingParams = Pick<
  UpdateNodeSetParams,
  "patch" | "unsetProperties" | "candidateIds"
> &
  Partial<Pick<CompareAndSetNodeParams, "expected">>;

/**
 * What the statement embeds of one request: its candidate query, the patched
 * props document, and the expectations it re-checks, joined by `AND`
 * (`undefined` when there are none).
 */
export type NodeSetUpdateFragments = Readonly<{
  candidateIds: SqlFragment;
  patchedProps: SqlFragment;
  expectations: SqlFragment | undefined;
}>;

export function nodeSetUpdateFragments(
  adapter: DialectAdapter,
  propsColumn: SqlFragment,
  params: NodeSetUpdateBindingParams,
): NodeSetUpdateFragments {
  const expectations = Object.entries(params.expected ?? {}).map(
    ([property, expectation]) =>
      nodeSetUpdateExpectationPredicate(
        adapter,
        propsColumn,
        property,
        expectation,
      ),
  );
  return {
    candidateIds: params.candidateIds,
    patchedProps: nodeSetUpdatePatch(adapter, propsColumn, params),
    expectations:
      expectations.length === 0 ?
        undefined
      : portableSql.join(expectations, portableSql` AND `),
  };
}

/** The patched props document the statement writes. */
function nodeSetUpdatePatch(
  adapter: DialectAdapter,
  propsColumn: SqlFragment,
  params: Pick<UpdateNodeSetParams, "patch" | "unsetProperties">,
): SqlFragment {
  return adapter.jsonSetProperties(
    propsColumn,
    params.patch,
    params.unsetProperties ?? [],
  );
}

/** One expectation of a `compareAndSet()`, as the statement re-checks it. */
function nodeSetUpdateExpectationPredicate(
  adapter: DialectAdapter,
  propsColumn: SqlFragment,
  property: string,
  expectation: NodePropertyExpectation,
): SqlFragment {
  const pointer = jsonPointer([property]);
  if (expectation.kind === "absent") {
    return portableSql`NOT ${adapter.jsonHasPath(propsColumn, pointer)}`;
  }
  return adapter.jsonScalarPathEquals(propsColumn, pointer, expectation.value);
}

/**
 * The number of parameters TypeGraph's set-update statement binds on
 * `dialect` for `params`: its candidate query's, its patch's, its
 * expectations' and its fixed ones.
 */
export function nodeSetUpdateBindParameterCount(
  dialect: SqlDialect,
  params: NodeSetUpdateBindingParams,
): number {
  // The column name binds nothing; any identifier yields the same count.
  const { candidateIds, patchedProps, expectations } = nodeSetUpdateFragments(
    getDialect(dialect),
    portableSql.identifier("props"),
    params,
  );
  return (
    countSqlParameters(candidateIds) +
    countSqlParameters(patchedProps) +
    (expectations === undefined ? 0 : countSqlParameters(expectations)) +
    NODE_SET_UPDATE_FIXED_BIND_COUNT
  );
}

// Mark the executing member, not its backend: a custom replacement may
// compile a different statement, even on a derived bundled backend.
const BUNDLED_NODE_SET_UPDATE = typeGraphGlobalSymbol(
  "bundled-node-set-update-v1",
);

export function markBundledNodeSetUpdateMember(member: object): void {
  Object.defineProperty(member, BUNDLED_NODE_SET_UPDATE, { value: true });
}

export function isBundledNodeSetUpdateMember(member: object): boolean {
  return Object.hasOwn(member, BUNDLED_NODE_SET_UPDATE);
}
