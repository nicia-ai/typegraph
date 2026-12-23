/**
 * Selective Result Mapping for Smart Select Optimization.
 *
 * Converts rows returned from a selective projection query into the
 * SelectContext expected by the select callback, while guarding against
 * missing fields and unsupported "return whole node/edge" selections.
 */
import {
  normalizeRequiredRowTimestamp,
  normalizeRowTimestamp,
} from "../../backend/row-mappers";
import type { KindEntity } from "../../core/types";
import { compareStrings, hasOwnKey } from "../../utils";
import { isInteropProbeKey, setOwnEntry } from "../../utils/object";
import { mergeEdgeKinds, type SelectiveField, type Traversal } from "../ast";
import type {
  AliasMap,
  EdgeAliasMap,
  QueryBuilderState,
  SelectContext,
} from "../builder/types";
import {
  type FieldTypeInfo,
  type SchemaIntrospector,
} from "../schema-introspector";
import {
  containsSelectableAliasObject,
  SELECTABLE_ALIAS_MARKER,
  type SelectableAliasMarker,
} from "./selectable-alias";
import { decodeSelectedValue, nullToUndefined } from "./value-decoder";

// ============================================================
// Errors
// ============================================================

export class MissingSelectiveFieldError extends Error {
  readonly alias: string;
  readonly field: string;

  constructor(alias: string, field: string) {
    super(`Smart select missing field: ${alias}.${field}`);
    this.alias = alias;
    this.field = field;
  }
}

// ============================================================
// Internal Types
// ============================================================

type AliasKind = KindEntity;

type SystemFieldPlan = Readonly<{
  field: string;
  outputName: string;
}>;

type MetaFieldPlan = Readonly<{
  metaKey: string;
  outputName: string;
}>;

type PropsFieldPlan = Readonly<{
  field: string;
  outputName: string;
  typeInfo: FieldTypeInfo | undefined;
}>;

type AliasPlan = Readonly<{
  alias: string;
  kind: AliasKind;
  optional: boolean;
  systemFields: readonly SystemFieldPlan[];
  metaFields: readonly MetaFieldPlan[];
  propsFields: readonly PropsFieldPlan[];
  idOutputName: string | undefined;
  marker: SelectableAliasMarker;
  guard: ProxyHandler<Record<string, unknown>>;
  metaGuard: ProxyHandler<Record<string, unknown>>;
}>;

function normalizeMetaValue(
  value: unknown,
  metaKey: string,
  alias: string,
): unknown {
  if (metaKey === "version") return nullToUndefined(value);
  const field = `${alias}_${metaKey}`;
  if (metaKey === "createdAt" || metaKey === "updatedAt") {
    return normalizeRequiredRowTimestamp(value, field);
  }
  return normalizeRowTimestamp(value, field);
}

// ============================================================
// Marker for "whole alias object" detection
// ============================================================

// ============================================================
// Public API
// ============================================================

export function mapSelectiveResults<
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
  R,
>(
  rows: readonly Record<string, unknown>[],
  state: QueryBuilderState,
  selectiveFields: readonly SelectiveField[],
  schemaIntrospector: SchemaIntrospector,
  selectFunction: (context: SelectContext<Aliases, EdgeAliases>) => R,
): readonly R[] {
  const plans = buildAliasPlans(state, selectiveFields, schemaIntrospector);

  return rows.map((row) => {
    const context = buildSelectiveContext<Aliases, EdgeAliases>(
      row,
      plans,
      state.traversals,
    );
    const result = selectFunction(context);

    // Returning whole alias objects is not supported by selective projection.
    // If it happens, fall back to the full fetch path.
    if (containsSelectableAliasObject(result)) {
      throw new MissingSelectiveFieldError(
        state.startAlias,
        "whole node/edge selection",
      );
    }

    return result;
  });
}

// ============================================================
// Plan Construction
// ============================================================

function buildAliasPlans(
  state: QueryBuilderState,
  selectiveFields: readonly SelectiveField[],
  schemaIntrospector: SchemaIntrospector,
): readonly AliasPlan[] {
  const aliasInfo = new Map<
    string,
    Readonly<{
      kind: AliasKind;
      optional: boolean;
      kindNames: readonly string[];
    }>
  >([
    [
      state.startAlias,
      {
        kind: "node",
        optional: false,
        kindNames: state.startKinds,
      },
    ],
  ]);

  for (const traversal of state.traversals) {
    const edgeKindNames = mergeEdgeKinds(traversal);

    aliasInfo.set(traversal.nodeAlias, {
      kind: "node",
      optional: traversal.optional,
      kindNames: traversal.nodeKinds,
    });
    aliasInfo.set(traversal.edgeAlias, {
      kind: "edge",
      optional: traversal.optional,
      kindNames: edgeKindNames,
    });
  }

  const fieldsByAlias = new Map<string, SelectiveField[]>();
  for (const field of selectiveFields) {
    const existing = fieldsByAlias.get(field.alias) ?? [];
    existing.push(field);
    fieldsByAlias.set(field.alias, existing);
  }

  const plans: AliasPlan[] = [];

  for (const [alias, info] of aliasInfo.entries()) {
    const fields = fieldsByAlias.get(alias) ?? [];

    const systemFields: SystemFieldPlan[] = [];
    const metaFields: MetaFieldPlan[] = [];
    const propsFields: PropsFieldPlan[] = [];

    for (const field of fields) {
      if (field.isSystemField) {
        if (field.field.startsWith("meta.")) {
          metaFields.push({
            metaKey: field.field.slice(5),
            outputName: field.outputName,
          });
        } else {
          systemFields.push({
            field: field.field,
            outputName: field.outputName,
          });
        }
      } else {
        const typeInfo =
          info.kind === "node" ?
            schemaIntrospector.getSharedFieldTypeInfo(
              info.kindNames,
              field.field,
            )
          : schemaIntrospector.getSharedEdgeFieldTypeInfo(
              info.kindNames,
              field.field,
            );

        propsFields.push({
          field: field.field,
          outputName: field.outputName,
          typeInfo,
        });
      }
    }

    const idOutputName =
      systemFields.find((f) => f.field === "id")?.outputName ?? undefined;

    plans.push({
      alias,
      kind: info.kind,
      optional: info.optional,
      systemFields,
      metaFields,
      propsFields,
      idOutputName,
      marker: { alias, kind: info.kind },
      guard: createMissingFieldGuard(alias),
      metaGuard: createMissingFieldGuard(`${alias}.meta`),
    });
  }

  // Keep plan iteration stable.
  return plans.toSorted((a, b) => compareStrings(a.alias, b.alias));
}

// ============================================================
// Context Building
// ============================================================

function buildSelectiveContext<
  Aliases extends AliasMap,
  EdgeAliases extends EdgeAliasMap,
>(
  row: Record<string, unknown>,
  plans: readonly AliasPlan[],
  traversals: readonly Traversal[],
): SelectContext<Aliases, EdgeAliases> {
  // Data-keyed: alias names chosen by the caller's query. An ordinary object,
  // because this context reaches the caller's `select` callback.
  const context: Record<string, unknown> = {};

  for (const plan of plans) {
    const value =
      plan.optional && plan.idOutputName !== undefined ?
        buildOptionalAliasValue(row, plan)
      : buildRequiredAliasValue(row, plan);
    setOwnEntry(context, plan.alias, value);
  }

  // Extract recursive depth/path values from the row
  for (const traversal of traversals) {
    const vl = traversal.variableLength;
    if (vl !== undefined) {
      if (vl.depthAlias !== undefined) {
        const depth = row[vl.depthAlias];
        setOwnEntry(
          context,
          vl.depthAlias,
          traversal.optional && depth === null ? undefined : depth,
        );
      }
      if (vl.pathAlias !== undefined) {
        setOwnEntry(context, vl.pathAlias, row[vl.pathAlias]);
      }
    }
  }

  return context as SelectContext<Aliases, EdgeAliases>;
}

function buildOptionalAliasValue(
  row: Record<string, unknown>,
  plan: AliasPlan,
): unknown {
  if (plan.idOutputName === undefined) {
    return undefined;
  }
  const idValue = row[plan.idOutputName];

  if (idValue === null || idValue === undefined) {
    return undefined;
  }
  return buildRequiredAliasValue(row, plan);
}

function buildRequiredAliasValue(
  row: Record<string, unknown>,
  plan: AliasPlan,
): unknown {
  // Data-keyed: the projected field names are schema property names. The target
  // is an ordinary object because a proxy's target is caller-observable: the
  // guard re-supplies `Object.prototype`'s members, but `instanceof` and
  // `Object.getPrototypeOf` fall through to the target, and the full mapper
  // hands back ordinary objects (see `buildSelectableNode`).
  const base: Record<string, unknown> = {};
  // The marker is keyed by SYMBOL, not by data; the cast only reaches the
  // symbol slot of a string-keyed record.
  (base as Record<symbol, unknown>)[SELECTABLE_ALIAS_MARKER] = plan.marker;

  for (const field of plan.systemFields) {
    setOwnEntry(base, field.field, nullToUndefined(row[field.outputName]));
  }

  if (plan.metaFields.length > 0) {
    const meta: Record<string, unknown> = {};
    for (const field of plan.metaFields) {
      const value = normalizeMetaValue(
        row[field.outputName],
        field.metaKey,
        plan.alias,
      );
      setOwnEntry(meta, field.metaKey, value);
    }
    base["meta"] = new Proxy(meta, plan.metaGuard);
  }

  for (const field of plan.propsFields) {
    const decoded = decodeSelectedValue(row[field.outputName], field.typeInfo);
    setOwnEntry(base, field.field, decoded);
  }

  return new Proxy(base, plan.guard);
}

/**
 * The missing-field guard of a projected alias (or its `meta`), named
 * `debugPath`. It holds nothing of a row, so one guard serves every row of
 * the statement.
 */
function createMissingFieldGuard(
  debugPath: string,
): ProxyHandler<Record<string, unknown>> {
  return {
    get: (object, property: string | symbol, receiver) => {
      if (typeof property === "symbol") {
        return Reflect.get(object, property, receiver) as unknown;
      }

      // Own keys FIRST — before any protocol-name exemption. The projected
      // row's keys are data, so `in` here would answer for `Object.prototype`
      // members the row does not carry, and a name-identity short-circuit
      // ahead of this branch would answer for a field the row DOES carry.
      // Smart selection must be indistinguishable from the full mapper, whose
      // plain objects hand back an own `then` / `toJSON` like any other
      // property; a schema may declare either name, and such a field survives
      // validation and the JSON round-trip as ordinary data. `setOwnEntry`
      // makes every projected field, `__proto__` included, an own key of the
      // target this branch reads.
      if (hasOwnKey(object, property)) {
        return Reflect.get(object, property, receiver);
      }

      // Reached only once the row is known NOT to carry the key: resolve the
      // language's own probes to `undefined` so a partially projected row is
      // not mistaken for a thenable by `await` and `JSON.stringify` still
      // works on it. Returning stored data above is safe for `then` because
      // props decode from JSON and can never be callable — the thenable check
      // ignores a non-callable `then`, exactly as it does on the full path.
      if (isInteropProbeKey(property)) {
        return;
      }

      // Deliberately `in`, NOT hasOwnKey: this branch's whole purpose is to
      // reach inherited `Object.prototype` members (`toString`, `valueOf`, …) so
      // a projected row still behaves like an object. Leave it alone.
      if (property in Object.prototype) {
        return Reflect.get(Object.prototype, property, receiver) as unknown;
      }

      throw new MissingSelectiveFieldError(debugPath, property);
    },
  };
}
