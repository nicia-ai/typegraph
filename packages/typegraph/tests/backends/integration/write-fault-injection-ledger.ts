/**
 * The ratchet over the write fault-injection suite's known violations.
 *
 * `write-fault-injection.ledger.json` lists, per lane driver, every case whose
 * outcome is neither of the two the contract allows. A case is keyed
 * `<family> | <form> | <fault>`, and its entry starts with the verdict the
 * case produces today, then a one-line reason. A run fails when it observes a
 * violation the ledger does not list, when a listed case no longer produces its
 * listed verdict (a fix shrinks the ledger, a regression changes the verdict),
 * or when a listed case no longer occurs. The ledger never states a violation
 * as correct: an entry is a defect awaiting its fix.
 *
 * Each reason names the residue, every completed mutating call that can have
 * landed it, and the defect family it belongs to:
 *
 *  - `[S1]` only claim rows written inside the node claim transition survive:
 *    a claim whose reply was lost is missing from its give-back list, or the
 *    give-back re-tombstones a key instead of restoring it;
 *  - `[R1]` an edge claim landed before the edge row it gates, and the row
 *    write was then refused or lost;
 *  - `[R2]` a write frame with no effect tracking let a completed row or
 *    sidecar write commit behind a reported failure;
 *  - `[C1]` a fused node-create command ran and its reply was lost, and the
 *    transaction committed the node the call reported as failed.
 *
 * Set `TYPEGRAPH_WRITE_FAULT_LEDGER_OUT` to a file path to append every
 * observed violation to it as one JSON line, for regenerating the ledger.
 */
import { appendFileSync, readFileSync } from "node:fs";

import { expect } from "vitest";

import { type IntegrationLaneDriver } from "./test-context";

const LEDGER_URL = new URL(
  "write-fault-injection.ledger.json",
  import.meta.url,
);

const LEDGER_OUT_ENV = "TYPEGRAPH_WRITE_FAULT_LEDGER_OUT";

/** Ledger key → `<verdict>: <reason>`, per lane driver. */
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

function recordForRegeneration(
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
  recordForRegeneration(driver, observed);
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
        `NEW VIOLATION ${violation.key}\n  ${violation.verdict}: ${violation.reason}\n${violation.details}`,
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
    `write fault-injection ratchet, lane ${driver}, ${scope}\n\n${problems.join("\n\n")}\n\nmismatched cases`,
  ).toBe(0);
}
