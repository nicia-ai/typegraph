/**
 * The write gateway's test-time ratchet, run under every test file.
 *
 * The gateway's marks are the only effect evidence a boundary reads: every
 * failure is judged by `failAtBoundary` against them, and a doom anywhere
 * else is refused by the `typegraph-boundary/no-unlisted-doom` lint rule
 * outside the files its allowlist names. What remains to hold at run time is
 * the input: the gateway never counts a read-, scratch- or control-branded
 * statement as an effect, so every statement the suite brands
 * (`asCompiledSelectSql`, a registered read template,
 * `asCompiledScratchRowsSql`, `asCompiledTemporaryStatementSql`,
 * `asControlSql`) is held, as it is minted, to what its brand claims
 * (`statement-brand-soundness.ts`). A control statement must be one of the
 * named control shapes.
 *
 * Each unsound brand fails the test that produced it.
 */
import { afterEach } from "vitest";

import {
  observeStatementBrands,
  type StatementBrandMint,
} from "../src/query/sql-intent";
import {
  brandedStatementText,
  controlBrandViolation,
  readBrandViolation,
  scratchBrandViolation,
} from "./statement-brand-soundness";

const MINT_SITE_FRAMES = 4;

const unsoundBrands: string[] = [];
const soundStatements = new Set<string>();

function brandViolation(
  brand: StatementBrandMint["brand"],
  text: string,
): string | undefined {
  switch (brand) {
    case "read": {
      return readBrandViolation(text);
    }
    case "scratch": {
      return scratchBrandViolation(text);
    }
    case "control": {
      return controlBrandViolation(text);
    }
  }
}

/** The first frames of the mint's stack outside this file and the brand constructors' own modules. */
function mintSite(): string {
  const frames = (new Error("mint site").stack ?? "")
    .split("\n")
    .slice(1)
    .filter(
      (frame) =>
        !frame.includes("gateway-ratchet.setup") &&
        !frame.includes("sql-intent") &&
        !frame.includes("statement-class") &&
        !frame.includes("node_modules"),
    );
  return frames.slice(0, MINT_SITE_FRAMES).join("\n");
}

observeStatementBrands(({ brand, statement }) => {
  const text = brandedStatementText(statement);
  const key = `${brand}:${text}`;
  if (soundStatements.has(key)) return;
  const violation = brandViolation(brand, text);
  if (violation === undefined) soundStatements.add(key);
  else
    unsoundBrands.push(
      `${brand} brand on a statement where ${violation}:\n${text}\nminted at:\n${mintSite()}`,
    );
});

afterEach(() => {
  if (unsoundBrands.length === 0) return;
  const reported = unsoundBrands.splice(0);
  throw new Error(
    `Unsound statement brand: the write gateway would never count these statements as effects (${reported.length}):\n${reported.join("\n\n")}`,
  );
});
