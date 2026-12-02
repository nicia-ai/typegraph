/**
 * The write gateway's test-time ratchet, run under every test file.
 *
 * The gateway's marks are the only effect evidence a boundary reads: every
 * failure is judged by `failAtBoundary` against them, and a doom anywhere
 * else is refused by the `typegraph-boundary/no-unlisted-doom` lint rule
 * outside the files its allowlist names. What remains to hold at run time is
 * the input: the gateway never counts a read- or scratch-branded statement as
 * an effect, so every statement the suite brands (`asCompiledSelectSql`, a
 * registered read template, `asCompiledScratchRowsSql`,
 * `asCompiledTemporaryStatementSql`) is held, as it is minted, to what its
 * brand claims (`statement-brand-soundness.ts`).
 *
 * Each unsound brand fails the test that produced it.
 */
import { afterEach } from "vitest";

import { observeStatementBrands } from "../src/query/sql-intent";
import {
  brandedStatementText,
  readBrandViolation,
  scratchBrandViolation,
} from "./statement-brand-soundness";

const unsoundBrands: string[] = [];
const soundStatements = new Set<string>();

observeStatementBrands(({ brand, statement }) => {
  const text = brandedStatementText(statement);
  const key = `${brand}:${text}`;
  if (soundStatements.has(key)) return;
  const violation =
    brand === "read" ? readBrandViolation(text) : scratchBrandViolation(text);
  if (violation === undefined) soundStatements.add(key);
  else
    unsoundBrands.push(
      `${brand} brand on a statement where ${violation}:\n${text}`,
    );
});

afterEach(() => {
  if (unsoundBrands.length === 0) return;
  const reported = unsoundBrands.splice(0);
  throw new Error(
    `Unsound statement brand: the write gateway would never count these statements as effects (${reported.length}):\n${reported.join("\n\n")}`,
  );
});
