/**
 * THE stored rendering of a validated value: the one representation every
 * write stores and every uniqueness key is derived from.
 *
 * A `z.date()` property is stored as the canonical ISO text of the instant
 * its `Date` holds. That text must not come from serialising the `Date`:
 * `JSON.stringify` calls a value's own `toJSON()` before any replacer sees it,
 * and a caller's `Date` can carry its own `toJSON`, `toISOString` or `valueOf`
 * (an own property, a subclass, a polyfill). A `toJSON` that advanced the
 * `Date` by a year per call was run once per serialisation, so a create
 * stored a date four years on, keyed its uniqueness claim from yet another
 * instant, and a `toJSON` that threw escaped from `create()`.
 *
 * {@link renderStoredValue} therefore replaces every `Date` before anything is
 * serialised: its time value is read once, through
 * `Date.prototype.getTime.call(value)` (`dateTimeValue`), never through a
 * method looked up on the value, and written as the canonical ISO text of
 * that instant. The same walk decides whether each `Date` is storable, from
 * that same read, so the instant the store refuses or accepts is the instant
 * it writes. No method of the `Date` itself runs in the walk.
 *
 * The walk descends where `JSON.stringify` does: array elements, and the own
 * enumerable string-keyed properties of an object. A non-plain object (a
 * class instance) is rebuilt with the same prototype and its own properties
 * rendered, so it serialises to the same JSON and a JSON check that refuses
 * non-plain objects still refuses it. Every array and object is copied, each
 * of its properties read exactly once, so a getter (the caller's code) cannot
 * answer one value to the walk and another to a later serialisation.
 *
 * Only a `Date` is rendered differently from how `JSON.stringify` writes it.
 * A boxed `Number`, `String`, `Boolean` or `BigInt` is returned untouched, so
 * it is stored and keyed exactly as `JSON.stringify` coerces it: a `Number`
 * through `ToNumber` (its own `valueOf`, then `toString`), a `String` through
 * `ToString` (its own `toString` first), a `Boolean` as the value it holds,
 * and a `BigInt` refused with a `TypeError`. That coercion runs at each
 * serialisation, as it always has: the stored JSON, the uniqueness key and
 * the history each serialise the value, so a coercion that answers
 * differently per call is stored, keyed and recorded as those calls answer,
 * as before this rendering existed. Only an object that is neither an array
 * nor plain (its prototype is `Object.prototype` or `null`) is brand-checked
 * for one, so a plain object or array costs no exception. The one value this
 * misses: a boxed primitive whose prototype was replaced by
 * `Object.prototype` or `null` is walked as the plain object it then looks
 * like, where `JSON.stringify` (which reads the internal slot, not the
 * prototype) coerces it.
 *
 * A props object is rendered once per write. The store renders its validated
 * props (`validateStoredProps` in `errors/validation`), and every backend
 * serialises that rendering with `JSON.stringify` directly; a path that hands
 * a backend props no store validation rendered (a trusted import) renders
 * them first, once.
 *
 * An object that is not a `Date` (an array included) and carries a callable
 * `toJSON` is the
 * caller's serialisation, as `JSON.stringify` defines it: it is returned
 * untouched, so it is stored as whatever its `toJSON` returns at each
 * serialisation, and a `Date` inside it is not rendered. Its own properties
 * are still walked for a `Date` no backend can store, which is refused as
 * anywhere else, as the storability check has always walked them.
 */
import { canonicalDateOperandText, dateTimeValue, timeValueText } from "./date";
import { isPlainObject } from "./object";

/** A value inside a props object, with its path from the props root. */
export type PropsDateValue = Readonly<{ path: string; value: unknown }>;

/**
 * A value in its stored rendering, and the first `Date` it held that no
 * backend can store as a date (`undefined` when there is none).
 */
export type StoredRendering = Readonly<{
  value: unknown;
  unstorableDate: PropsDateValue | undefined;
  /**
   * Every position a `Date` was rendered at, as its path from the root (its
   * text in {@link PropsDateValue}'s form, and its segments), in walk order:
   * where the rendering holds a `Date`'s text, for a caller that must decide
   * about those positions without walking the original again.
   */
  datePositions: readonly DatePosition[];
}>;

/** A position a `Date` was rendered at. */
type DatePosition = Readonly<{
  path: string;
  segments: readonly (string | number)[];
}>;

function propsPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  return parent === "" ? key : `${parent}.${key}`;
}

/**
 * Where a value sits below the walk's root (`undefined` for the root): a link
 * to its parent's position and its own key. Built only for an element that is
 * an object, and spelled out as a path only where a `Date` is met
 * ({@link datePosition}), so the walk of ordinary props builds no path text.
 */
type Position =
  Readonly<{ parent: Position; key: string | number }> | undefined;

function positionSegments(position: Position): readonly (string | number)[] {
  return position === undefined ?
      []
    : [...positionSegments(position.parent), position.key];
}

/** A position in {@link DatePosition}'s form: its path text and segments. */
function datePosition(position: Position): DatePosition {
  return position === undefined ?
      { path: "", segments: [] }
    : {
        path: propsPath(datePosition(position.parent).path, position.key),
        segments: positionSegments(position),
      };
}

/**
 * `element`, held at `key` below `parent`, in its stored rendering. A
 * primitive is its own rendering, so only an object is walked.
 */
function renderElement(
  element: unknown,
  parent: Position,
  key: string | number,
  state: RenderState,
): unknown {
  return typeof element === "object" && element !== null ?
      renderValue(element, { parent, key }, state)
    : element;
}

/** Whether `value` is an object `JSON.stringify` serialises through `toJSON`. */
function hasOwnSerialisation(value: object): boolean {
  return typeof (value as { toJSON?: unknown }).toJSON === "function";
}

/**
 * Mutable accumulator for one walk: the first unstorable `Date` met, every
 * position a `Date` was rendered at, and the root's object-valued properties
 * ({@link heldAnObjectValue}). Local to {@link renderStoredValue}; never
 * escapes it.
 */
interface RenderState {
  unstorableDate: PropsDateValue | undefined;
  datePositions: DatePosition[];
  objectValuedProperties: Set<string>;
}

/**
 * Per stored rendering of a props object, its top-level properties whose
 * value was an object (a `Date`) that the rendering holds as a primitive.
 * Keyed by the rendering itself, which only this module
 * creates; see {@link heldAnObjectValue}.
 */
const OBJECT_VALUED_PROPERTIES = new WeakMap<object, ReadonlySet<string>>();

/**
 * Per stored rendering of a props object, every position below a top-level
 * property at which it rendered a `Date` as text. Keyed by the rendering
 * itself, as {@link OBJECT_VALUED_PROPERTIES} is; see
 * {@link withRenderedDatesRevived}.
 */
const NESTED_DATE_POSITIONS = new WeakMap<object, readonly DatePosition[]>();

function renderDate(
  date: Date,
  position: Position,
  state: RenderState,
): unknown {
  const at = datePosition(position);
  const { path } = at;
  state.datePositions.push(at);
  const time = dateTimeValue(date);
  if (!Number.isFinite(time)) {
    state.unstorableDate ??= { path, value: date };
    // eslint-disable-next-line unicorn/no-null -- JSON `null`, what `Date.prototype.toJSON` writes for an invalid `Date`
    return null;
  }
  const text = timeValueText(time);
  if (canonicalDateOperandText(text) === undefined) {
    state.unstorableDate ??= { path, value: date };
  }
  return text;
}

function renderObject(
  value: object,
  plain: boolean,
  position: Position,
  state: RenderState,
): unknown {
  // Each property is read once, here, and the rendering is always a copy: a
  // getter is the caller's code, and any later read (a second walk, or
  // `JSON.stringify` of the original) could answer a different value than the
  // one decided on, a `Date` whose serializer then runs among them.
  const entries = Object.entries(value).map(([key, element]) => {
    const rendered = renderElement(element, position, key, state);
    if (
      position === undefined &&
      typeof element === "object" &&
      element !== null &&
      (typeof rendered !== "object" || rendered === null)
    ) {
      state.objectValuedProperties.add(key);
    }
    return [key, rendered] as const;
  });
  // `Object.fromEntries` and `Object.defineProperties` define own data
  // properties, so a `__proto__` key stays a property rather than reaching
  // the setter, and no inherited setter runs.
  if (plain) return Object.fromEntries(entries);
  const prototype = Object.getPrototypeOf(value) as object | null;
  return Object.defineProperties(
    Object.create(prototype) as object,
    Object.fromEntries(
      entries.map(([key, element]) => [
        key,
        {
          value: element,
          enumerable: true,
          writable: true,
          configurable: true,
        },
      ]),
    ),
  );
}

/**
 * Whether `value` is a boxed `Number`, `String`, `Boolean` or `BigInt`, which
 * `JSON.stringify` serialises through its own coercion, so the rendering
 * returns it untouched. Called only for an object that is neither an array
 * nor plain ({@link renderValue}), so the brand check below, which throws for
 * every other object, never runs on the ordinary props value.
 */
function isBoxedPrimitive(value: object): boolean {
  // Each prototype `valueOf` checks the internal slot itself and throws for
  // any other object, so it is the brand check; its answer is discarded and
  // no method of the value itself runs.
  const brandChecks: readonly ((boxed: object) => unknown)[] = [
    (boxed) => Number.prototype.valueOf.call(boxed),
    (boxed) => String.prototype.valueOf.call(boxed),
    (boxed) => Boolean.prototype.valueOf.call(boxed),
    (boxed) => BigInt.prototype.valueOf.call(boxed),
  ];
  return brandChecks.some((check) => {
    try {
      check(value);
      return true;
    } catch {
      // Not this kind of boxed primitive.
      return false;
    }
  });
}

/**
 * Records, in `state`, the first `Date` no backend can store held anywhere in
 * the own enumerable properties (or elements) of `value`, an object with its
 * own serialisation that the rendering returns untouched. Nothing is
 * rendered: the walk only takes the storability decision every write made
 * for those positions before the rendering existed, from the same read of
 * each `Date`'s instant ({@link renderDate}'s).
 */
function findUnstorableWithin(
  value: object,
  position: Position,
  state: RenderState,
): void {
  const elements: readonly (readonly [string | number, unknown])[] =
    Array.isArray(value) ?
      (value as readonly unknown[]).map((element, index) => [index, element])
    : Object.entries(value);
  for (const [key, element] of elements) {
    if (state.unstorableDate !== undefined) return;
    if (typeof element !== "object" || element === null) continue;
    const at: Position = { parent: position, key };
    if (element instanceof Date) {
      if (!isStorableTime(dateTimeValue(element))) {
        state.unstorableDate = { path: datePosition(at).path, value: element };
      }
      continue;
    }
    findUnstorableWithin(element, at, state);
  }
}

/** Whether a `Date`'s time value is one every backend can store as a date. */
function isStorableTime(time: number): boolean {
  return (
    Number.isFinite(time) &&
    canonicalDateOperandText(timeValueText(time)) !== undefined
  );
}

function renderValue(
  value: unknown,
  position: Position,
  state: RenderState,
): unknown {
  if (value instanceof Date) return renderDate(value, position, state);
  if (typeof value !== "object" || value === null) return value;
  // An array or object with its own `toJSON` is the caller's serialisation,
  // as `JSON.stringify` reads it, whatever else it is. Its own properties are
  // still checked for a `Date` no backend can store, as the storability check
  // has always walked them.
  if (hasOwnSerialisation(value)) {
    findUnstorableWithin(value, position, state);
    return value;
  }
  if (Array.isArray(value)) {
    // Copied, each element read once by index, for the reason
    // `renderObject` gives; no method of the array (an own or subclass
    // `map`) runs.
    const items = value as readonly unknown[];
    return Array.from({ length: items.length }, (_unused, index) =>
      renderElement(items[index], position, index, state),
    );
  }
  // The structural test first: a plain object is never brand-checked.
  if (isPlainObject(value)) {
    return renderObject(value, true, position, state);
  }
  // Stored and keyed as `JSON.stringify` coerces it, at each serialisation.
  if (isBoxedPrimitive(value)) return value;
  return renderObject(value, false, position, state);
}

/**
 * `value` in its stored rendering (see the module comment), with the first
 * `Date` in it that no backend can store as a date: an invalid one, or one
 * outside the years 0001 to 9999 (`canonicalDateOperandText` refuses its
 * text). An invalid `Date` renders as `null`, as `Date.prototype.toJSON`
 * writes it; the store refuses both kinds before any statement. Arrays and
 * objects are always copies; a primitive, a boxed primitive, and an object
 * with its own serialisation, is returned as given.
 */
export function renderStoredValue(value: unknown): StoredRendering {
  const state: RenderState = {
    unstorableDate: undefined,
    datePositions: [],
    objectValuedProperties: new Set(),
  };
  const rendered = renderValue(value, undefined, state);
  if (
    state.objectValuedProperties.size > 0 &&
    typeof rendered === "object" &&
    rendered !== null
  ) {
    OBJECT_VALUED_PROPERTIES.set(rendered, state.objectValuedProperties);
  }
  const nested = state.datePositions.filter(
    (position) => position.segments.length > 1,
  );
  if (nested.length > 0 && typeof rendered === "object" && rendered !== null) {
    NESTED_DATE_POSITIONS.set(rendered, nested);
  }
  return {
    value: rendered,
    unstorableDate: state.unstorableDate,
    datePositions: state.datePositions,
  };
}

/**
 * Whether `property` of `props`, a stored rendering of a props object
 * ({@link renderStoredValue}), held an object (a `Date`) that the rendering
 * holds as a primitive (its ISO text). `false` for any props object this module did not render (a row read
 * back from storage).
 *
 * The uniqueness key owner reads it: a key renders a field by the type of its
 * value (`uniqueKeyValueText`), a string as itself and an object as its JSON
 * text, and a create has always keyed the schema's output, so a `Date` at a
 * top-level unique field claimed its JSON-quoted ISO text whatever the
 * field's schema (`z.instanceof(Date)`, `z.any()`, a transform). Keyed from
 * the rendering's plain string alone, the same field would claim the unquoted
 * text wherever the schema does not read the position as a date, so an
 * existing claim would no longer refuse its duplicate.
 */
export function heldAnObjectValue(
  props: Readonly<Record<string, unknown>>,
  property: string,
): boolean {
  return OBJECT_VALUED_PROPERTIES.get(props)?.has(property) === true;
}

/** `value` with a fresh `Date` of `text`'s instant at `segments` below it. */
function withDateAt(
  value: unknown,
  segments: readonly (string | number)[],
  text: string,
): unknown {
  const [head, ...rest] = segments;
  if (head === undefined) return new Date(text);
  if (Array.isArray(value)) {
    const items = value as readonly unknown[];
    return items.map((item, index) =>
      index === head ? withDateAt(item, rest, text) : item,
    );
  }
  if (typeof value !== "object" || value === null) return value;
  const key = String(head);
  return Object.defineProperty(
    Object.assign(
      Object.create(Object.getPrototypeOf(value) as object | null) as object,
      value,
    ),
    key,
    {
      value: withDateAt((value as Record<string, unknown>)[key], rest, text),
      enumerable: true,
      writable: true,
      configurable: true,
    },
  );
}

/**
 * The value of `property` of `props`, a stored rendering of a props object
 * ({@link renderStoredValue}), with a `Date` again at every position below it
 * where the rendering replaced one by its ISO text: a fresh `Date` built from
 * that text, so no caller code runs. `value` as given for any props object
 * this module did not render (a row read back from storage).
 *
 * The uniqueness key owner walks it: the key walk reads a union's branches
 * by the values it meets, so a nested `Date` read as its text could admit a
 * branch the `Date` did not (a `z.literal()` of that text) and key the
 * object in another field order than the one a create has always claimed.
 */
export function withRenderedDatesRevived(
  props: Readonly<Record<string, unknown>>,
  property: string,
  value: unknown,
): unknown {
  const positions = NESTED_DATE_POSITIONS.get(props);
  if (positions === undefined) return value;
  let revived = value;
  for (const position of positions) {
    const [root, ...below] = position.segments;
    if (root !== property) continue;
    const text = readAt(revived, below);
    if (typeof text === "string") revived = withDateAt(revived, below, text);
  }
  return revived;
}

/** The value at `segments` below `value`, or `undefined`. */
function readAt(
  value: unknown,
  segments: readonly (string | number)[],
): unknown {
  let current = value;
  for (const segment of segments) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string | number, unknown>)[segment];
  }
  return current;
}

/** {@link renderStoredValue}'s rendering alone. */
export function storedRendering(value: unknown): unknown {
  return renderStoredValue(value).value;
}

/**
 * The stored form of props a read returned, which decoded stored text to a
 * `Date` (`decodeStoredValue` in `store/stored-date-revival`): the same
 * rendering as {@link storedRendering}, but recording nothing for the
 * uniqueness key ({@link heldAnObjectValue}, {@link withRenderedDatesRevived})
 * and returning `value` itself when it holds no `Date`. Each `Date` in it was
 * stored text the row holds, not an object a caller wrote, so the result keys
 * as the stored row does, exactly as before reads decoded it.
 */
export function storedRenderingOfRead(value: unknown): unknown {
  const state: RenderState = {
    unstorableDate: undefined,
    datePositions: [],
    objectValuedProperties: new Set(),
  };
  const rendered = renderValue(value, undefined, state);
  return state.datePositions.length === 0 ? value : rendered;
}

/**
 * The first `Date` a props value holds that no backend can store as a date,
 * or `undefined` — {@link renderStoredValue}'s decision. PostgreSQL's
 * `timestamptz` cast refuses the text of a `Date` in year 0000, before the
 * common era (`-000001-…`) or after 9999 (`+010000-…`), so once stored, every
 * date predicate, ordering or typed read of that property failed there while
 * SQLite answered (and sorted the latter two out of chronological order).
 */
export function findUnstorableDate(value: unknown): PropsDateValue | undefined {
  return renderStoredValue(value).unstorableDate;
}
