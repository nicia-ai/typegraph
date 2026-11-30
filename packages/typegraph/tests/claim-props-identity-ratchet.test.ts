/**
 * The claim layer keys the props object it is handed, never a copy.
 *
 * A write's props are their stored rendering, and the record of which
 * top-level properties held a `Date` (`heldAnObjectValue` in
 * `utils/stored-rendering`) belongs to that rendering object: the key owner
 * keys such a property as the JSON-quoted text every earlier release claimed.
 * A copy (`{ ...props }`, `Object.assign({}, props)`, `structuredClone`) has
 * no record, so a key derived from it is the stored text's unquoted key. A
 * resolved-claims probe that spread its props checked one key while the claim
 * writer wrote another, and refused a set update main accepts. This scans the
 * modules that derive claim keys for any such copy of a props value.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const SOURCE_ROOT = path.join(import.meta.dirname, "..", "src");
const CLAIM_KEY_DIRECTORIES = ["store/claims", "constraints"] as const;

/** A copy of a value whose name ends in `props` / `Props`. */
const PROPS_COPY =
  /\{\s*\.\.\.[\w.?]*[pP]rops\b|Object\.assign\(\s*\{\}\s*,\s*[\w.?]*[pP]rops\b|structuredClone\(\s*[\w.?]*[pP]rops\b/;

function claimKeySources(): readonly string[] {
  return CLAIM_KEY_DIRECTORIES.flatMap((directory) =>
    readdirSync(path.join(SOURCE_ROOT, directory))
      .filter((name) => name.endsWith(".ts"))
      .map((name) => path.join(directory, name)),
  );
}

describe("the claim layer", () => {
  it("copies no props value before it keys one", () => {
    const copies = claimKeySources().flatMap((relative) =>
      readFileSync(path.join(SOURCE_ROOT, relative), "utf8")
        .split("\n")
        .flatMap((line, index) =>
          PROPS_COPY.test(line) ?
            [`${relative}:${index + 1}: ${line.trim()}`]
          : [],
        ),
    );
    expect(copies).toEqual([]);
  });

  it("control: the scan sees the modules it guards", () => {
    expect(claimKeySources()).toEqual(
      expect.arrayContaining([
        path.join("store/claims", "resolved-node-claims.ts"),
        path.join("store/claims", "node-claims.ts"),
        path.join("constraints", "index.ts"),
      ]),
    );
  });
});
