/**
 * Returns the object it is constructed over, so a subclass's private field
 * is installed on that object itself rather than on a fresh instance.
 */
// eslint-disable-next-line @typescript-eslint/no-extraneous-class -- a base whose constructor returns its argument is the only way to install a private field on an existing object.
export class BrandTarget {
  constructor(target: object) {
    return target;
  }
}

/**
 * An exact, write-once private field on a fresh library-owned object.
 * It is invisible to reflection and is never inherited by a Proxy, a copy
 * or a prototype child. A second installation on the same object throws.
 */
export function createIdentitySlot<Value>() {
  class Slot extends BrandTarget {
    readonly #value: Value;

    constructor(target: object, value: Value) {
      super(target);
      this.#value = value;
    }

    static get(target: object): Value | undefined {
      return #value in target ? target.#value : undefined;
    }
  }
  return {
    get: (target: object) => Slot.get(target),
    set(target: object, value: Value): void {
      new Slot(target, value);
    },
  };
}
