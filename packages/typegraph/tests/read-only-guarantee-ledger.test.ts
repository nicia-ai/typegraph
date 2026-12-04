/**
 * The read-only guarantee ledger: every parameter or property that was typed
 * as a statement FRAGMENT (`GraphReadBackend`, `WriteTarget`, a `Pick<…>`
 * of the backend, a named `…Members` / `…Target`) and is now typed as a
 * whole statement source (`Operation`, `OperationEntry`, `StatementSource`).
 * The fragment's type was a static guarantee that its holder could not send
 * the keys outside it; `dispatch` takes any key, so the narrowing dropped
 * that guarantee, and each row records one drop: the type it had
 * (`droppedType`), the keys that type allowed (`members`), and the type it
 * has now (`narrowedType`).
 *
 * The ledger is restored, never grown: C6 retypes each row to a keyed
 * statement source of the row's `members` and removes the row.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

import {
  type DeclaredParameter,
  declaredParameters,
} from "./helpers/read-only-guarantee-scan";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_ROOT = path.join(PACKAGE_ROOT, "src");
const LEDGER_PATH = path.join(
  import.meta.dirname,
  "read-only-guarantee-ledger.json",
);
const SCAN_TIMEOUT_MS = 180_000;

/**
 * The most rows the ledger may hold. C5b raised it only in the commits that
 * added rows, and its final commit froze it at the final count. From then on
 * it only falls: a row added outside C5b fails here. C6 owns the ledger and
 * takes it, and this ceiling, to 0.
 */
const READ_ONLY_GUARANTEE_CEILING = 126;

type LedgerRow = Readonly<{
  file: string;
  declaration: string;
  parameter: string;
  line: number;
  droppedType: string;
  members: readonly string[];
  narrowedType: string;
}>;
type Ledger = Readonly<{ rows: readonly LedgerRow[] }>;

function readLedger(): Ledger {
  return JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as Ledger;
}

function createSourceProgram(): ts.Program {
  const configPath = path.join(PACKAGE_ROOT, "tsconfig.json");
  const parsed = ts.getParsedCommandLineOfConfigFile(
    configPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
        throw new Error(
          ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        );
      },
    },
  );
  if (parsed === undefined) throw new Error(`Could not read ${configPath}`);
  const program = ts.createProgram({
    rootNames: parsed.fileNames.filter((file) =>
      file.startsWith(SOURCE_ROOT + path.sep),
    ),
    options: parsed.options,
  });
  // Creating the checker binds every file, which sets the parent pointers a
  // parameter's enclosing declaration is found through.
  program.getTypeChecker();
  return program;
}

function rowKey(row: LedgerRow): string {
  return `${row.file}#${row.declaration}.${row.parameter}`;
}

function compareRows(left: LedgerRow, right: LedgerRow): number {
  return (
    left.file.localeCompare(right.file) ||
    left.declaration.localeCompare(right.declaration) ||
    left.parameter.localeCompare(right.parameter)
  );
}

/** Every disagreement between the ledger and the tree, as the fix it needs. */
function ledgerFindings(ledger: Ledger, program: ts.Program): string[] {
  const findings: string[] = [];
  const parametersByFile = new Map<string, readonly DeclaredParameter[]>();
  const seen = new Set<string>();

  for (const row of ledger.rows) {
    const key = rowKey(row);
    if (seen.has(key)) findings.push(`${key}: two rows name this parameter.`);
    seen.add(key);

    let parameters = parametersByFile.get(row.file);
    if (parameters === undefined) {
      const source = program.getSourceFile(path.join(PACKAGE_ROOT, row.file));
      parameters = source === undefined ? [] : declaredParameters(source);
      parametersByFile.set(row.file, parameters);
      if (source === undefined) {
        findings.push(`${key}: ${row.file} is not a source file.`);
        continue;
      }
    }
    const declared = parameters.filter(
      (candidate) =>
        candidate.declaration === row.declaration &&
        candidate.parameter === row.parameter,
    );
    if (declared.length === 0) {
      findings.push(
        `${key}: ${row.file} declares no ${row.declaration} with ${row.parameter}.`,
      );
      continue;
    }
    if (
      !declared.some((candidate) => candidate.typeText === row.narrowedType)
    ) {
      findings.push(
        `${key}: retyped: if restored, remove the row; otherwise update \`narrowedType\` (declared ${declared.map((candidate) => `\`${candidate.typeText}\` at line ${candidate.line}`).join(", ")}; ledger says \`${row.narrowedType}\`).`,
      );
    }
  }

  const sorted = ledger.rows.toSorted((left, right) =>
    compareRows(left, right),
  );
  if (sorted.some((row, index) => row !== ledger.rows[index])) {
    findings.push("rows are not sorted by file, declaration, parameter.");
  }
  if (ledger.rows.length > READ_ONLY_GUARANTEE_CEILING) {
    findings.push(
      `${ledger.rows.length} rows, ceiling ${READ_ONLY_GUARANTEE_CEILING}: the ledger only falls. Restore the guarantee instead of recording a new drop; the rows past the ceiling: ${ledger.rows
        .slice(READ_ONLY_GUARANTEE_CEILING)
        .map((row) => rowKey(row))
        .join(", ")}.`,
    );
  }
  return findings;
}

describe("read-only guarantee ledger", () => {
  it(
    "names each dropped guarantee once, at a parameter still typed as recorded, under the ceiling",
    { timeout: SCAN_TIMEOUT_MS },
    () => {
      expect(ledgerFindings(readLedger(), createSourceProgram())).toEqual([]);
    },
  );
});
