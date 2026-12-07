/**
 * The fault ledger of the write fault-injection suite.
 *
 * `write-fault-injection.ledger.json` lists, per driver, every case whose
 * outcome its contract does not allow, keyed
 * `<fixture> | <family> | <form> | <fault>`, with the verdict the case
 * produces and a one-line reason. The ledger is empty and must stay empty
 * (`tests/write-ledgers-empty.test.ts`): a run fails on every observed
 * violation, and on every listed entry that does not reproduce.
 *
 * Set `TYPEGRAPH_WRITE_FAULT_LEDGER_OUT` to a file path to append every
 * observed violation to it as one JSON line.
 */
import { appendFileSync, readFileSync } from "node:fs";

import { expect } from "vitest";

import { type IntegrationLaneDriver } from "./test-context";

const LEDGER_URL = new URL(
  "write-fault-injection.ledger.json",
  import.meta.url,
);

const LEDGER_OUT_ENV = "TYPEGRAPH_WRITE_FAULT_LEDGER_OUT";

/** Ledger key → `<verdict>: <reason>`, per driver. */
type WriteFaultLedger = Readonly<
  Partial<Record<IntegrationLaneDriver, Readonly<Record<string, string>>>>
>;

export type ObservedViolation = Readonly<{
  key: string;
  verdict: string;
  /** One line: what was hit and which completed call landed the stray effect. */
  reason: string;
  /** Multi-line diagnostics: the table diff against the expected state. */
  details: string;
}>;

let loadedLedger: WriteFaultLedger | undefined;

function readLedger(): WriteFaultLedger {
  loadedLedger ??= JSON.parse(
    readFileSync(LEDGER_URL, "utf8"),
  ) as WriteFaultLedger;
  return loadedLedger;
}

function verdictOf(entry: string): string {
  const separator = entry.indexOf(":");
  return separator === -1 ? entry : entry.slice(0, separator);
}

function recordObserved(
  driver: IntegrationLaneDriver,
  observed: readonly ObservedViolation[],
): void {
  const path = process.env[LEDGER_OUT_ENV];
  if (path === undefined || path === "") return;
  const lines = observed.map((violation) =>
    JSON.stringify({
      driver,
      key: violation.key,
      entry: `${violation.verdict}: ${violation.reason}`,
    }),
  );
  if (lines.length > 0) appendFileSync(path, `${lines.join("\n")}\n`);
}

/**
 * Holds `observed` (every violation of the cases whose keys start with
 * `scope`) to the ledger's entries under the same prefix for `driver`.
 */
export function expectLedgeredViolations(
  driver: IntegrationLaneDriver,
  scope: string,
  observed: readonly ObservedViolation[],
): void {
  recordObserved(driver, observed);
  const listed = Object.entries(readLedger()[driver] ?? {}).filter(([key]) =>
    key.startsWith(scope),
  );
  const listedByKey = new Map(listed);
  const observedKeys = new Set(observed.map((violation) => violation.key));

  const problems: string[] = [];
  for (const violation of observed) {
    const entry = listedByKey.get(violation.key);
    if (entry === undefined) {
      problems.push(
        `VIOLATION ${violation.key}\n  ${violation.verdict}: ${violation.reason}\n${violation.details}`,
      );
    } else if (verdictOf(entry) !== violation.verdict) {
      problems.push(
        `CHANGED VERDICT ${violation.key}\n  ledger:   ${entry}\n  observed: ${violation.verdict}: ${violation.reason}\n${violation.details}`,
      );
    }
  }
  for (const [key, entry] of listed) {
    if (!observedKeys.has(key)) {
      problems.push(
        `NO LONGER OBSERVED ${key}\n  ledger: ${entry}\n  The case now meets the contract (or no longer runs): remove its ledger entry.`,
      );
    }
  }
  expect(
    problems.length,
    `write fault injection, driver ${driver}, ${scope}\n\n${problems.join("\n\n")}\n\nmismatched cases`,
  ).toBe(0);
}
