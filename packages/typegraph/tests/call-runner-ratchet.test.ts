/**
 * The call lifecycle (admission, settlement of a rejection, release) is run
 * by the shared runners (`src/store/call-runner.ts`, `runQueryExecution` in
 * `src/query/builder/query-operation.ts`), not paired by hand.
 *
 * A site whose call cannot be one runner body (an admission handed over to
 * another call, an enter/release protocol a member surface drives, a stream
 * whose pages settle separately) pairs the lifecycle functions itself. Each
 * such file is named below with the exact number of lifecycle calls it makes
 * and why, so a new hand-paired site (the shape that let a call be admitted
 * and released without its rejection being settled) fails this check.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { expect, it } from "vitest";

const SOURCE_ROOT = path.resolve(import.meta.dirname, "../src");

/** The modules that define the lifecycle functions and the runners. */
const OWNERS: ReadonlySet<string> = new Set([
  "store/operation-scope.ts",
  "store/call-runner.ts",
  "query/builder/query-operation.ts",
]);

const LIFECYCLE_CALL =
  /\b(enterCall|failWriteCall|exitCall|enterReadCall|failReadCall|exitReadCall|countReadCall|enterQueryExecution|failQueryExecution|exitQueryExecution)\(/g;

/**
 * Hand-paired sites: file → lifecycle function → call count. Every entry is
 * a lifecycle that spans more than one body.
 */
const HAND_PAIRED: Readonly<Record<string, Readonly<Record<string, number>>>> =
  {
    // Adoption calls whose admission is handed over to the recorded
    // transaction's own call (never released before it), the transaction
    // read member's enter/release protocol, and the read operation source
    // a query terminal drives (enter / fail / exit).
    "store/store.ts": {
      countReadCall: 1,
      enterCall: 5,
      exitCall: 9,
      exitReadCall: 2,
      failReadCall: 1,
    },
    // Provenance sections: a shared section's failure is not the call's
    // effect failure; only an exclusive section settles its rejection.
    "provenance/section.ts": { enterCall: 1, exitCall: 1, failWriteCall: 1 },
    // Streams and handed-over executions: entered once, settled per page or
    // by the member that receives the admitted target.
    "query/builder/executable-query.ts": {
      enterQueryExecution: 1,
      exitQueryExecution: 4,
      failQueryExecution: 4,
    },
    "query/builder/executable-projection-query.ts": {
      enterQueryExecution: 1,
      exitQueryExecution: 3,
      failQueryExecution: 3,
    },
    "query/builder/relation.ts": {
      enterQueryExecution: 1,
      exitQueryExecution: 2,
      failQueryExecution: 2,
    },
    "store/store-analysis.ts": {
      enterQueryExecution: 1,
      exitQueryExecution: 3,
      failQueryExecution: 2,
    },
  };

function sourceFiles(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(filename);
    return entry.name.endsWith(".ts") ? [filename] : [];
  });
}

function lifecycleCalls(
  source: string,
): Readonly<Record<string, number>> | undefined {
  const counts: Record<string, number> = {};
  for (const match of source.matchAll(LIFECYCLE_CALL)) {
    const name = match[1] ?? "";
    counts[name] = (counts[name] ?? 0) + 1;
  }
  return Object.keys(counts).length === 0 ? undefined : counts;
}

it("pairs the call lifecycle by hand only at the named sites", () => {
  const found: Record<string, Readonly<Record<string, number>>> = {};
  for (const filename of sourceFiles(SOURCE_ROOT)) {
    const relative = path
      .relative(SOURCE_ROOT, filename)
      .split(path.sep)
      .join("/");
    if (OWNERS.has(relative)) continue;
    const counts = lifecycleCalls(readFileSync(filename, "utf8"));
    if (counts !== undefined) found[relative] = counts;
  }
  expect(found).toEqual(HAND_PAIRED);
});

it("defines the runners in their owning modules", () => {
  const runner = readFileSync(
    path.join(SOURCE_ROOT, "store/call-runner.ts"),
    "utf8",
  );
  for (const name of ["runCall", "runEnteredCall", "runReadCall"]) {
    expect(runner).toMatch(
      new RegExp(String.raw`export (async )?function ${name}\b`),
    );
  }
  const query = readFileSync(
    path.join(SOURCE_ROOT, "query/builder/query-operation.ts"),
    "utf8",
  );
  expect(query).toMatch(/export (async )?function runQueryExecution\b/);
});
