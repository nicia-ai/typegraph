import { describe, expect, it } from "vitest";

import { storeStateOf } from "../src/store/store";

describe("storeStateOf", () => {
  it("rejects an object without the StoreImplementation brand", () => {
    expect(() => storeStateOf({} as never)).toThrow(
      new TypeError("Expected a StoreImplementation"),
    );
  });
});
