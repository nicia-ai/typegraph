import { isInteropProbeKey } from "../utils/object";

/** Calls that return rows or an execution result, never a reusable SQL surface.
 * SQLite `exec` is excluded because it returns the database handle itself.
 */
const RESULT_METHODS = new Set<PropertyKey>([
  "all",
  "execute",
  "get",
  "pragma",
  "query",
  "run",
  "values",
]);

const FACADE_TARGETS = new WeakMap<
  object,
  Readonly<{ target: object; assertOpen: () => void }>
>();

/** Resolves a live handout only where a backend recognizes an adopted transaction. */
export function nativeSqlTargetForAdoption<T>(candidate: T): T {
  if (
    (typeof candidate !== "object" || candidate === null) &&
    typeof candidate !== "function"
  )
    return candidate;
  const entry = FACADE_TARGETS.get(candidate);
  if (entry === undefined) return candidate;
  entry.assertOpen();
  return entry.target as T;
}

/** Guards the native SQL handle and objects obtained through it. */
export function sealNativeSqlHandle<T>(handle: T, assertOpen: () => void): T {
  const facades = new WeakMap<object, object>();
  const originals = new WeakMap<object, object>();

  function original(value: unknown): unknown {
    if (
      (typeof value !== "object" || value === null) &&
      typeof value !== "function"
    ) {
      return value;
    }
    return originals.get(value) ?? value;
  }

  function wrap(value: unknown): unknown {
    if (
      (typeof value !== "object" || value === null) &&
      typeof value !== "function"
    ) {
      return value;
    }
    const previous = facades.get(value);
    if (previous !== undefined) return previous;

    const facade = new Proxy(value, {
      get(target, key) {
        // Promise and JSON probe absent members even while carrying an ended
        // handle as a result. A missing probe cannot send SQL.
        if (
          typeof key === "string" &&
          isInteropProbeKey(key) &&
          !Reflect.has(target, key)
        )
          return;
        assertOpen();
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (
          descriptor !== undefined &&
          !descriptor.configurable &&
          "value" in descriptor &&
          !descriptor.writable
        ) {
          const requiredValue: unknown = descriptor.value;
          return requiredValue;
        }
        const result: unknown = Reflect.get(target, key, target);
        if (key === "transaction" && typeof result === "function") {
          return (
            callback: unknown,
            ...options: readonly unknown[]
          ): unknown => {
            assertOpen();
            if (typeof callback !== "function") {
              return Reflect.apply(result, target, [
                callback,
                ...options,
              ]) as unknown;
            }
            const guardedCallback = (
              ...argumentsList: readonly unknown[]
            ): unknown =>
              Reflect.apply(
                callback,
                undefined,
                argumentsList.map((argument) => wrap(argument)),
              );
            return Reflect.apply(result, target, [
              guardedCallback,
              ...options,
            ]) as unknown;
          };
        }
        if (RESULT_METHODS.has(key) && typeof result === "function") {
          return new Proxy(result, {
            apply(method, receiver, argumentsList) {
              assertOpen();
              return Reflect.apply(
                method,
                original(receiver),
                argumentsList,
              ) as unknown;
            },
          });
        }
        return wrap(result);
      },
      apply(target, receiver, argumentsList) {
        assertOpen();
        if (typeof target !== "function") throw new TypeError("Not callable");
        return wrap(Reflect.apply(target, original(receiver), argumentsList));
      },
      construct(target, argumentsList, newTarget) {
        assertOpen();
        if (typeof target !== "function")
          throw new TypeError("Not constructible");
        return wrap(
          Reflect.construct(
            target,
            argumentsList,
            original(newTarget) as typeof target,
          ),
        ) as object;
      },
      set(target, key, member) {
        assertOpen();
        return Reflect.set(target, key, original(member), target);
      },
      getOwnPropertyDescriptor(target, key) {
        assertOpen();
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (descriptor === undefined) return descriptor;
        if ("value" in descriptor) {
          if (!descriptor.configurable && !descriptor.writable)
            return descriptor;
          return { ...descriptor, value: wrap(descriptor.value) };
        }
        if (!descriptor.configurable) return descriptor;
        const guarded: PropertyDescriptor = { ...descriptor };
        if (descriptor.get !== undefined)
          guarded.get = wrap(descriptor.get) as () => unknown;
        if (descriptor.set !== undefined)
          guarded.set = wrap(descriptor.set) as (value: unknown) => void;
        return guarded;
      },
      getPrototypeOf(target) {
        assertOpen();
        const prototype = Reflect.getPrototypeOf(target);
        if (prototype === null || !Reflect.isExtensible(target))
          return prototype;
        return wrap(prototype) as object;
      },
    });
    facades.set(value, facade);
    originals.set(facade, value);
    FACADE_TARGETS.set(facade, { target: value, assertOpen });
    return facade;
  }

  return wrap(handle) as T;
}
