/**
 * Regenerates `specs/spec-lock.json` from the working tree (`pnpm spec:lock`).
 *
 * Run it only after reading the changed source against its spec and
 * conformance tests: the lock records that review, it does not perform it.
 */
import { writeFileSync } from "node:fs";

import { computeSpecLock, SPEC_LOCK_PATH } from "../tests/formal/spec-lock";

const JSON_INDENT = 2;

writeFileSync(
  SPEC_LOCK_PATH,
  `${JSON.stringify(computeSpecLock(), undefined, JSON_INDENT)}\n`,
  "utf8",
);
console.log(`Updated ${SPEC_LOCK_PATH}`);
