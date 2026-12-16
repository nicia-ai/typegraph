import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src",
);
const READER_NAME = "nativeSqlTargetForAdoption";

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(filename);
    return entry.isFile() && entry.name.endsWith(".ts") ? [filename] : [];
  });
}

it("keeps native SQL facade recognition at the two adoption boundaries", () => {
  const references = typescriptFiles(SOURCE_ROOT)
    .flatMap((filename) =>
      readFileSync(filename, "utf8")
        .split("\n")
        .filter((line) => line.includes(READER_NAME))
        .map(
          (line) => `${path.relative(SOURCE_ROOT, filename)}:${line.trim()}`,
        ),
    )
    .toSorted();
  expect(references).toEqual(
    [
      "store/native-sql-facade.ts:export function nativeSqlTargetForAdoption<T>(candidate: T): T {",
      "store/store.ts:const recognizedTx = nativeSqlFacade.nativeSqlTargetForAdoption(externalTx);",
      "store/store.ts:const recognizedTx = nativeSqlFacade.nativeSqlTargetForAdoption(externalTx);",
    ].toSorted(),
  );
});
