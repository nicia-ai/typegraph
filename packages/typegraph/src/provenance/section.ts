import { ConfigurationError } from "../errors";
import {
  CALL_SUCCEEDED,
  callFailed,
  enterCall,
  enterTransactionOperation,
  type Operation,
  settleCall,
  transactionContextNativeState,
} from "../store/operation-scope";
import { typeGraphGlobalSymbol } from "../utils/global-symbol";

type Holders = Readonly<{
  mode: ProvenanceSectionMode;
  operations: Map<object, string>;
}>;
const PROVENANCE_SECTIONS: unique symbol = typeGraphGlobalSymbol(
  "provenance-sections-v1",
);

function sectionsOf(
  state: object & Readonly<{ [PROVENANCE_SECTIONS]?: Map<string, Holders> }>,
): Map<string, Holders> {
  const held = state[PROVENANCE_SECTIONS];
  if (held !== undefined) return held;
  const sections = new Map<string, Holders>();
  Object.defineProperty(state, PROVENANCE_SECTIONS, { value: sections });
  return sections;
}

/** Whether a call writes (a verb) or only reads support. */
export type ProvenanceSectionMode = "exclusive" | "shared";

/**
 * The refusal of a call started on a transaction while a call it may not
 * overlap is still running there: `operation` is the refused call,
 * `runningOperation` the one still running.
 */
function overlappingProvenanceCallError(
  operation: string,
  runningOperation: string,
  graphId: string,
): ConfigurationError {
  return new ConfigurationError(
    `${operation} was called while ${runningOperation} was still running on the same transaction.`,
    {
      code: "PROVENANCE_TRANSITION_OVERLAPPING",
      operation,
      runningOperation,
      graphId,
    },
    {
      suggestion:
        "Await each retraction verb before starting another provenance call on the same transaction, and await holding(tx) and assertHolds(tx) before starting a verb there; pass sources together to retractMany(sources, tx) or unRetractMany(sources, tx).",
    },
  );
}

/**
 * Runs `fn` in the provenance section of `graphId` on the native transaction
 * `tx` runs on, in `mode`, or refuses `operation` before `fn` runs, so a
 * refused call issues no statement and the transaction stays usable.
 *
 * Admission and the whole-call reservation precede the first statement.
 * Exception and success paths both release the reservation after the final read or write.
 */
export async function runInProvenanceSection<T>(
  tx: Parameters<typeof transactionContextNativeState>[0],
  call: Readonly<{
    graphId: string;
    operation: string;
    mode: ProvenanceSectionMode;
  }>,
  fn: (entry: Operation) => Promise<T>,
): Promise<T> {
  const sections = sectionsOf(transactionContextNativeState(tx));
  const held = sections.get(call.graphId);
  if (
    held !== undefined &&
    (call.mode === "exclusive" || held.mode === "exclusive")
  ) {
    throw overlappingProvenanceCallError(
      call.operation,
      held.operations.values().next().value ?? call.operation,
      call.graphId,
    );
  }
  const entry = enterCall(enterTransactionOperation(tx));
  const holders = held ?? {
    mode: call.mode,
    operations: new Map<object, string>(),
  };
  holders.operations.set(entry, call.operation);
  sections.set(call.graphId, holders);
  let outcome = CALL_SUCCEEDED;
  try {
    return await fn(entry);
  } catch (error) {
    outcome = callFailed(error);
    throw error;
  } finally {
    holders.operations.delete(entry);
    if (holders.operations.size === 0) sections.delete(call.graphId);
    settleCall(entry, outcome);
  }
}
