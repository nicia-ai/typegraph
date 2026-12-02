/**
 * The write failure boundary leaves no recorded defect.
 *
 * The fault-injection ledger and the conformance suites' `KNOWN_NONCONFORMANCE`
 * are each a ratchet that passes while its entries still reproduce, so an
 * entry added alongside a new defect keeps CI green. The boundary decides
 * every write failure, so both ledgers are empty and must stay empty: a
 * violation is fixed, not listed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { KNOWN_NONCONFORMANCE } from "./formal/session-scenarios";

const FAULT_LEDGER_PATH = path.join(
  import.meta.dirname,
  "backends",
  "integration",
  "write-fault-injection.ledger.json",
);

describe("the write ledgers", () => {
  it("lists no fault-injection violation on any lane driver", () => {
    expect(JSON.parse(readFileSync(FAULT_LEDGER_PATH, "utf8"))).toEqual({});
  });

  it.each(Object.entries(KNOWN_NONCONFORMANCE))(
    "records no known nonconformance on the %s engine",
    (_engine, scenarios) => {
      expect(scenarios).toEqual({});
    },
  );

  it("covers both engines", () => {
    expect(Object.keys(KNOWN_NONCONFORMANCE).toSorted()).toEqual([
      "pg",
      "sqlite",
    ]);
  });
});
