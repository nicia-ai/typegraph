/**
 * The write fault-injection ledger lists no violation.
 *
 * The ledger would let a run pass while each listed violation still
 * reproduces, so an entry added alongside a new defect would keep CI green.
 * Every caught write failure must restore or doom its transaction, so the
 * ledger is empty and must stay empty: a violation is fixed, not listed.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const FAULT_LEDGER_PATH = path.join(
  import.meta.dirname,
  "backends",
  "integration",
  "write-fault-injection.ledger.json",
);

describe("the write fault ledger", () => {
  it("lists no fault-injection violation on any driver", () => {
    expect(JSON.parse(readFileSync(FAULT_LEDGER_PATH, "utf8"))).toEqual({});
  });
});
