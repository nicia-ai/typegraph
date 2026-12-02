/**
 * The write gateway's test-time ratchets, run under every test file.
 *
 * The shadow differential: while the gateway runs in shadow mode it refuses
 * nothing; the hand-placed effect boundary (`withOperationEffectBoundary`)
 * still decides `possiblyApplied`. Wherever that boundary observed an effect
 * before a failure, the gateway's per-root counter must have advanced too: an
 * effect the old mechanism saw and the gateway did not is a dispatch path the
 * gateway does not wrap.
 *
 * The statement-brand soundness ratchet: the gateway never counts a read- or
 * scratch-branded statement as an effect, so every statement the suite brands
 * (`asCompiledSelectSql`, a registered read template, `asCompiledScratchRowsSql`,
 * `asCompiledTemporaryStatementSql`) is held, as it is minted, to what its
 * brand claims (`statement-brand-soundness.ts`).
 *
 * Each divergence or unsound brand fails the test that produced it.
 */
import { afterEach } from "vitest";

import { observeStatementBrands } from "../src/query/sql-intent";
import {
  observeOperationEffectShadow,
  type OperationEffectShadowRecord,
} from "../src/store/operation-scope";
import {
  brandedStatementText,
  readBrandViolation,
  scratchBrandViolation,
} from "./statement-brand-soundness";

const divergences: OperationEffectShadowRecord[] = [];

observeOperationEffectShadow((record) => {
  if (record.possiblyApplied && record.marks <= record.since) {
    divergences.push(record);
  }
});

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
  if (unsoundBrands.length > 0) {
    const reported = unsoundBrands.splice(0);
    throw new Error(
      `Unsound statement brand: the write gateway would never count these statements as effects (${reported.length}):\n${reported.join("\n\n")}`,
    );
  }
  if (divergences.length === 0) return;
  const reported = divergences.splice(0);
  const failures = reported.map((record) =>
    record.failure instanceof Error ?
      `${record.failure.name}: ${record.failure.message}`
    : String(record.failure),
  );
  throw new Error(
    `Write gateway shadow divergence: the effect boundary recorded a possible effect the gateway's root counter did not see (${reported.length}):\n${failures.join("\n")}`,
  );
});
