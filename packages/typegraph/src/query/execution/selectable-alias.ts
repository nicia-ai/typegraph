export const SELECTABLE_ALIAS_MARKER = Symbol("selectable_alias_marker");

export type SelectableAliasMarker = Readonly<{
  alias: string;
  kind: "node" | "edge";
}>;

function isSelectableAliasObject(
  value: unknown,
): value is SelectableAliasMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    SELECTABLE_ALIAS_MARKER in value
  );
}

function containsAlias(
  value: unknown,
  visitedBefore: WeakSet<object> | undefined,
): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (isSelectableAliasObject(value)) return true;
  if (visitedBefore?.has(value) === true) return false;
  visitedBefore?.add(value);

  // Most selections are one flat object, which cannot form a cycle, so what
  // has been visited is tracked only once there is a nested object to enter.
  let visited = visitedBefore;
  for (const nested of Object.values(value)) {
    if (typeof nested !== "object" || nested === null) continue;
    visited ??= new WeakSet([value]);
    if (containsAlias(nested, visited)) return true;
  }
  return false;
}

/** Whether `value` is, or reaches, an alias the selective mapper built. */
export function containsSelectableAliasObject(value: unknown): boolean {
  return containsAlias(value, undefined);
}
