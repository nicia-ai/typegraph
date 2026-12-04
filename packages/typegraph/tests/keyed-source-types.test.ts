/**
 * Type pins for the statement sources the fence seam and the keyed facade
 * accept. Every assertion here is checked by `tsc`; the runtime body of each
 * `it` is empty.
 */
import { describe, expectTypeOf, it } from "vitest";

import {
  isFirstPartyFactory,
  resolveWriteFencePlan,
} from "../src/backend/capabilities/write-fence";
import type { OverrideTable } from "../src/backend/kernel/api";
import type { ReadDispatchKey } from "../src/backend/member-access";
import {
  dispatch,
  type KeyedSource,
  type LegacyStatementSource,
  operationFacts,
  type ReadSource,
  type StatementSource,
  withOverrides,
} from "../src/backend/statements";
import type {
  InsertNodeParams,
  TransactionBackend,
} from "../src/backend/types";
import type { CompiledRowsSql } from "../src/query/sql-intent";
import type {
  Operation,
  OperationEntry,
  ScopedStatementSource,
  StatementKeys,
  StatementOperation,
} from "../src/store/operation-scope";
import { executeGraphCommand } from "../src/store/recorded-capture/clock";

/**
 * Never called: an identity-testing resolver refuses a facts view at compile
 * time, because the view carries the decision the resolver computes.
 */
function identityResolverPins(operation: StatementOperation): void {
  // @ts-expect-error a facts view is not the backend the factory marked
  resolveWriteFencePlan(operationFacts(operation));
  // @ts-expect-error a facts view is not the backend the factory marked
  isFirstPartyFactory(operationFacts(operation));
}

describe("an identity-testing resolver", () => {
  it("refuses a facts view at compile time", () => {
    expectTypeOf(identityResolverPins).toBeFunction();
  });
});

describe("ScopedStatementSource", () => {
  it("admits what a mint produced and refuses a raw transaction", () => {
    expectTypeOf<TransactionBackend>().not.toExtend<ScopedStatementSource>();
    expectTypeOf<StatementOperation>().toExtend<ScopedStatementSource>();
    expectTypeOf<OperationEntry>().toExtend<ScopedStatementSource>();
  });

  it("is a statement source", () => {
    expectTypeOf<ScopedStatementSource>().toExtend<StatementSource>();
  });

  it("is what the Store's graph-command route takes", () => {
    expectTypeOf(executeGraphCommand)
      .parameter(0)
      .toEqualTypeOf<ScopedStatementSource>();
  });
});

/** Never called: a read source dispatches a read key and nothing else. */
function readSourcePins(
  readSource: ReadSource,
  insert: InsertNodeParams,
  query: CompiledRowsSql,
): void {
  void dispatch(readSource, "getNode", "graph", "Kind", "id");
  // @ts-expect-error a read source cannot dispatch a write member
  void dispatch(readSource, "insertNode", insert);
  // @ts-expect-error a read source cannot dispatch a raw member
  void dispatch(readSource, "execute", query);
}

/** Never called: a keyed source reaches no operation-only facade entry. */
function keyedSourcePins(
  source: KeyedSource<"execute">,
  table: OverrideTable,
): void {
  // @ts-expect-error a keyed source's phantom arm is not an operation
  void withOverrides(source, table, "restate");
}

/** Never called: the restriction rides on the union, not only on its arm. */
function keyedUnionPins(
  wide: KeyedSource<"getNode" | "getNodes">,
  narrow: KeyedSource<"getNode">,
): void {
  const narrowed: KeyedSource<"getNode"> = wide;
  // @ts-expect-error a source keyed to fewer keys cannot widen its keys
  const widened: KeyedSource<"getNode" | "getNodes"> = narrow;
  void narrowed;
  void widened;
}

describe("KeyedSource", () => {
  it("admits every operation and legacy value, as a read source and under no key at all", () => {
    expectTypeOf<StatementOperation>().toExtend<ReadSource>();
    expectTypeOf<StatementOperation>().toExtend<KeyedSource<never>>();
    expectTypeOf<LegacyStatementSource>().toExtend<KeyedSource<never>>();
  });

  it("does not make read keys an operation or a statement source", () => {
    expectTypeOf<StatementKeys<ReadDispatchKey>>().not.toExtend<Operation>();
    expectTypeOf<
      StatementKeys<ReadDispatchKey>
    >().not.toExtend<StatementSource>();
  });

  it("narrows by its keys, contravariantly", () => {
    expectTypeOf<StatementKeys<"getNode" | "getNodes">>().toExtend<
      StatementKeys<"getNode">
    >();
    expectTypeOf<StatementKeys<"getNode">>().not.toExtend<
      StatementKeys<"getNode" | "getNodes">
    >();
    expectTypeOf<KeyedSource<"getNode" | "getNodes">>().toExtend<
      KeyedSource<"getNode">
    >();
    expectTypeOf(keyedUnionPins).toBeFunction();
  });

  it("dispatches a read key, and refuses a write or raw key", () => {
    expectTypeOf(readSourcePins).toBeFunction();
  });

  it("reaches no operation-only facade entry", () => {
    expectTypeOf(keyedSourcePins).toBeFunction();
  });
});
