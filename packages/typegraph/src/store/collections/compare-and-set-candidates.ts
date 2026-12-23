import { isFirstPartyFactory } from "../../backend/capabilities/write-fence";
import { isUnmutatedBundledLazyBackend } from "../../backend/lazy-backend";
import { type GraphDef } from "../../core/define-graph";
import { type ParameterRef } from "../../query/ast";
import {
  type CandidateQueryInputs,
  type QueryBuilder,
} from "../../query/builder";
import { buildCompileOptions } from "../../query/builder/compile-options";
import { type QueryBuilderConfig } from "../../query/builder/types";
import { compileNameCheckedQuery } from "../../query/compiler";
import {
  CURRENT_READ_INSTANT_PLACEHOLDER,
  currentReadInstantValue,
} from "../../query/compiler/temporal";
import { param as parameter } from "../../query/predicates";
import { bindSqlFragment } from "../../query/sql-fragment";
import {
  asCompiledSelectSql,
  type CompiledSelectSql,
} from "../../query/sql-intent";
import { type KindRegistry } from "../../registry/kind-registry";

const ROOT = "compare_and_set_candidate";
export const COMPARE_AND_SET_ID = `${ROOT}_id`;
const ID_SLOT = "candidate_id";

// Each Store builds its own registry. Retain syntax only, never the query
// builder, operation source, bindings, or the backend that compiled it.
type Candidate = Readonly<{
  graphId: string;
  dialect: QueryBuilderConfig["dialect"];
  schema: QueryBuilderConfig["schema"];
  template: CompiledSelectSql;
}>;
const candidates = new WeakMap<KindRegistry, Map<string, Candidate>>();

export function compareAndSetCandidates(
  createQuery: (candidate?: CandidateQueryInputs) => QueryBuilder<GraphDef>,
  kind: string,
  id: string,
): CompiledSelectSql {
  const inputs: CandidateQueryInputs = {};
  const query = createQuery(inputs);
  const source = query.fromDynamic(kind, ROOT, { expansion: "exact" });
  function select(value: string | ParameterRef) {
    return source
      .whereNode(ROOT, (accessor) => accessor.id.eq(value))
      .select((ctx: Record<string, { id: unknown }>) => ctx[ROOT]?.id);
  }

  const { config } = inputs;
  if (
    typeof id !== "string" ||
    config?.backend === undefined ||
    config.dialect === undefined ||
    (!isFirstPartyFactory(config.backend) &&
      !isUnmutatedBundledLazyBackend(inputs.recordedControl ?? config.backend))
  ) {
    return select(id).compile();
  }

  // Re-run backend option resolution, including any refusals on a
  // decorated factory. Of these inputs the current exact-kind id equality
  // depends only on live table names and dialect, never traversal or search.
  const options = buildCompileOptions(config);
  const { registry, schema, dialect, graphId } = config;
  let byKind = candidates.get(registry);
  if (byKind === undefined) {
    byKind = new Map();
    candidates.set(registry, byKind);
  }
  let candidate = byKind.get(kind);
  if (
    candidate?.dialect !== dialect ||
    candidate.schema !== schema ||
    candidate.graphId !== graphId
  ) {
    const template = compileNameCheckedQuery(
      select(parameter(ID_SLOT)).toAst(),
      graphId,
      { ...options, readInstant: "placeholder" },
      "decoded",
    );
    candidate = { template, graphId, dialect, schema };
    byKind.set(kind, candidate);
  }

  return asCompiledSelectSql(
    bindSqlFragment(
      candidate.template,
      {
        [ID_SLOT]: id,
        [CURRENT_READ_INSTANT_PLACEHOLDER]: currentReadInstantValue(),
      },
      dialect,
    ),
  );
}
