/**
 * Plain-object predicate. Excludes class instances (Date, Map, Set,
 * RegExp, Buffer, …) and arrays. Used wherever the caller needs to
 * distinguish a literal `{}` from anything else — e.g. JSON-value
 * validation and runtime-document structural checks.
 */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Narrows `unknown` to a non-array object whose string-keyed members can be
 * read defensively — never an assertion. Unlike {@link isPlainObject} it admits
 * class instances (an `Error`, say), so it suits a structural read of a value
 * of unknown origin rather than a check that it is a literal `{}`.
 */
export function isObjectRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Own-key membership for a bag whose KEYS ARE DATA — a props record parsed out
 * of a JSON column, a JSON-Schema `properties` map, a serialized-schema kind
 * table. The single owner of that question; every path asking it calls here.
 *
 * `in` is the wrong operator for these bags because it also finds inherited
 * members: `"toString" in {}` is `true`, as are `"constructor"`, `"valueOf"`,
 * `"__proto__"`, and the rest of `Object.prototype`. A bag that does NOT carry
 * the key therefore reads as if it does, and the `bag[key]` read that follows
 * yields the inherited member instead of stored data.
 *
 * Reachable, and not through anything exotic: a schema may DECLARE a field named
 * after a prototype member — `z.object({ toString: z.string() })` is an ordinary
 * schema — and such a field survives validation, storage, and the JSON round-trip
 * as normal data. (`__proto__` is the narrower case: Zod drops an own `__proto__`
 * key and `bag["__proto__"] = value` assigns a prototype rather than creating one,
 * so no validated write produces it — but the unvalidated trusted import writes a
 * caller's bag verbatim, and JSON parses `__proto__` back as an own key.)
 *
 * `in` remains correct — and stays in use — where the key set is statically
 * known: a discriminated union's tag, a capability probe, a brand check. The
 * distinction is whether the key came from data or from the code.
 */
export function hasOwnKey(
  bag: Readonly<Record<string, unknown>>,
  key: string,
): boolean {
  return Object.hasOwn(bag, key);
}

/**
 * Own-key read of a data-keyed bag: an absent key reads `undefined`, never an
 * inherited `Object.prototype` member. The read companion to {@link hasOwnKey}
 * (see its doc for why `bag[key]` alone is wrong for these bags), and like it
 * the single owner — every path reading a data-keyed bag by a data-supplied
 * key calls here rather than re-spelling the guard.
 */
export function readOwnProperty(
  bag: Readonly<Record<string, unknown>>,
  key: string,
): unknown {
  return hasOwnKey(bag, key) ? bag[key] : undefined;
}

/**
 * Creates an accumulator whose KEYS ARE DATA — a kind name, a property name, a
 * JSON-Schema keyword, an entity's property bag. The write-side companion to
 * {@link hasOwnKey} / {@link readOwnProperty}, and like them the single owner
 * of the question: every accumulator keyed by data is built here.
 *
 * Null-prototype, because `bag[key] = value` on a `{}` literal does NOT create
 * an entry when `key` is `__proto__`: it invokes `Object.prototype`'s
 * `__proto__` SETTER, which either reparents the bag (object value) or does
 * nothing at all (primitive value). Either way the value is silently dropped,
 * and every later own-key read answers as if the writer never wrote it — the
 * write-side mirror of the inherited-member read `hasOwnKey` exists to prevent.
 *
 * Reachable, and not through anything exotic: kind names are validated against
 * `/^[A-Za-z_][A-Za-z0-9_]*$/`, which admits `__proto__` (as it does
 * `toString` and `constructor`); extension property names are unrestricted
 * apart from a reserved list; and `JSON.parse` yields `__proto__` as an
 * ordinary own key, so any document read off disk or the wire can carry one.
 *
 * A plain `{}` remains correct — and stays in use — for records whose keys are
 * statically known: an options object, a discriminated-union member, a fixed
 * lookup table.
 *
 * ## Spread it at the boundary
 *
 * The null prototype is an INTERNAL write-side protection, not something a
 * caller asked for. A bag that escapes into a value this library RETURNS must
 * be copied with a spread — `return { ...bag }` — at that boundary: returned
 * as-is it has no `toString`, no `hasOwnProperty`, and answers `false` to
 * `instanceof Object`, which is a public behavior change against every other
 * object the library hands back. The spread is safe precisely where a
 * key-by-key rebuild would not be: it copies own properties with
 * CreateDataProperty rather than Set, so an own `__proto__` key survives the
 * copy while `Object.prototype` is restored.
 */
export function createDataKeyedBag<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/**
 * Creates or replaces the own entry `key` of `target`, an ordinary object
 * whose keys are data: what a spread of a {@link createDataKeyedBag} bag
 * yields, without the intermediate copy, for an object built once per row.
 *
 * Assignment consults the prototype chain, so it is used only for a name
 * `Object.prototype` does not carry; `__proto__` and the rest are defined.
 */
export function setOwnEntry(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (key in Object.prototype) {
    Object.defineProperty(target, key, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  } else {
    target[key] = value;
  }
}

/**
 * The entries of `props`, a data-keyed bag read from storage, except those
 * named in `excluded`. The single owner of "drop the reserved keys", which
 * every path that spreads stored props onto an entity asks.
 *
 * SPREAD the result, never return or write to it: when nothing is dropped,
 * which is every row a validated write produced, it is `props` itself. The
 * spread copies own enumerable properties with CreateDataProperty, so an own
 * `__proto__` key stays an own key. A bag rebuilt one key at a time costs more
 * than parsing the row did, so that is kept for the rows that need it: those
 * carrying an excluded key, and driver-parsed objects carrying a symbol, which
 * a spread would copy and `Object.entries` does not.
 *
 * A `null` or `undefined` bag (corrupt stored props) throws a `TypeError`,
 * as reading its entries does.
 */
export function omitReservedEntries(
  props: Record<string, unknown>,
  excluded: ReadonlySet<string>,
): Readonly<Record<string, unknown>> {
  if (!carriesExcludedEntry(props, excluded)) return props;
  const kept = createDataKeyedBag<unknown>();
  for (const [key, value] of Object.entries(props)) {
    if (!excluded.has(key)) kept[key] = value;
  }
  return kept;
}

function carriesExcludedEntry(
  props: Record<string, unknown>,
  excluded: ReadonlySet<string>,
): boolean {
  for (const key of excluded) {
    if (hasOwnKey(props, key)) return true;
  }
  return Object.getOwnPropertySymbols(props).length > 0;
}

/**
 * The two property names JavaScript itself probes on an arbitrary object:
 * `then` (the thenable check promise adoption performs) and `toJSON` (the hook
 * `JSON.stringify` looks for). A proxy standing in for data resolves them to
 * `undefined` so it is not mistaken for a promise and does not break
 * serialization.
 */
const INTEROP_PROBE_KEYS: ReadonlySet<string> = new Set(["then", "toJSON"]);

/**
 * True if `key` is a name the language probes for a protocol rather than a name
 * a caller asked for. The single owner of WHICH names those are — the companion
 * to, not a substitute for, the question of whether the name is data
 * (`hasOwnKey` for a materialized bag, `SchemaIntrospector.hasDeclaredField`
 * for a proxy whose key set is the schema).
 *
 * **This predicate is a fallback, never a short-circuit.** `then` and `toJSON`
 * are ordinary identifiers: `z.object({ toJSON: z.string() })` is a legal
 * schema, and such a field is stored, validated, and round-tripped as data like
 * any other. A trap that answers `undefined` for these names BEFORE consulting
 * the data it fronts therefore drops a declared field — the read side of the
 * same mistake `hasOwnKey` fixes on the write side. Ask the data question
 * first; reach for this only once the answer is "not data", where resolving to
 * `undefined` keeps `await` and `JSON.stringify` working on a partial object.
 *
 * Returning stored data for an own `then` is safe as well as correct: props
 * come from a JSON column, so the value can never be callable, and the thenable
 * check ignores a non-callable `then` exactly as it does on the plain objects
 * the non-selective path returns.
 */
export function isInteropProbeKey(key: string): boolean {
  return INTEROP_PROBE_KEYS.has(key);
}

/**
 * Builds an object dropping any keys whose value is `undefined`.
 *
 * Lets callers construct discriminated-union members and `defineNode` /
 * `defineEdge` option objects without tripping over
 * `exactOptionalPropertyTypes: true` — which forbids setting `optional:
 * undefined` on a type that declares `optional?: boolean`. The cast keeps
 * call sites readable; this helper is the single typed seam.
 */
export function compactUndefined<T extends object>(value: {
  [K in keyof T]: T[K] | undefined;
}): T {
  const result: Record<string, unknown> = {};
  for (const [key, fieldValue] of Object.entries(value)) {
    if (fieldValue !== undefined) result[key] = fieldValue;
  }
  return result as T;
}

/**
 * Recursively `Object.freeze` every plain object / array reachable from
 * `value`. Already-frozen branches are skipped. Returns the input for
 * convenient chaining; the freeze is in-place.
 *
 * Class instances and other non-plain values are left alone — only their
 * containers freeze.
 */
export function freezeDeep<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) {
    freezeDeep(nested);
  }
  return Object.freeze(value);
}
