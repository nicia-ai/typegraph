/**
 * Type pins for the identity statement source: identity code admits exactly
 * the key set `IdentityStatementKey` names. Every assertion here is checked by
 * `tsc`; the runtime body of each `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import {
  currentAssertionForPair,
  insertAssertion,
} from "../src/identity/service-mutation";
import {
  identityChunkSize,
  type IdentityStatementKey,
} from "../src/identity/sql-target";
import type { StatementKeys } from "../src/store/operation-scope";
import { readIdentityParticipants } from "../src/store/operations/identity-participation";

type AfterSource<Parameters_ extends readonly unknown[]> =
  Parameters_ extends readonly [unknown, ...infer Rest] ? Rest : never;

/** Never called: the identity key set is exactly what the rows send. */
function identitySourcePins(
  keys: StatementKeys<IdentityStatementKey>,
  withoutWrite: StatementKeys<
    Exclude<IdentityStatementKey, "executeStatement">
  >,
  factsOnly: StatementKeys<never>,
  pair: AfterSource<Parameters<typeof currentAssertionForPair>>,
  insert: AfterSource<Parameters<typeof insertAssertion>>,
  chunk: AfterSource<Parameters<typeof identityChunkSize>>,
  participantsContext: Parameters<typeof readIdentityParticipants>[0],
): void {
  void currentAssertionForPair(keys, ...pair);
  void insertAssertion(keys, ...insert);
  // @ts-expect-error a source without executeStatement cannot insert an assertion
  void insertAssertion(withoutWrite, ...insert);
  identityChunkSize(factsOnly, ...chunk);
  void readIdentityParticipants(participantsContext, keys, "Item", []);
  // @ts-expect-error a source without executeStatement cannot read identity participants
  void readIdentityParticipants(participantsContext, withoutWrite, "Item", []);
}

describe("identity statement sources", () => {
  it("admit exactly the identity key set", () => {
    expectTypeOf(identitySourcePins).toBeFunction();
  });
});
