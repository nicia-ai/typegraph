/**
 * Private capability bridge from an opaque ingestion branch to interchange.
 *
 * The branch handle must not expose its relaxed-schema Store, but interchange
 * still needs the real Store so it can reuse the one import implementation that
 * owns validation, temporal windows, edge endpoints, and stream leases.
 */

import type { GraphDef } from "../core/define-graph";
import { ConfigurationError } from "../errors";
import {
  anotherCopyInterchange,
  type StoreCopyInterchange,
} from "../store/runtime-port";
import type { Store } from "../store/store-types";

declare const INGESTION_IMPORT_TARGET_BRAND: unique symbol;

/** Opaque capability implemented by ingestion branches accepted by import. */
export type IngestionImportTarget<G extends GraphDef> = Readonly<{
  [INGESTION_IMPORT_TARGET_BRAND]: G;
}>;

const INGESTION_IMPORT_TARGETS = new WeakMap<object, unknown>();

/** Registers the private Store represented by an opaque ingestion handle. */
export function registerIngestionImportTarget<G extends GraphDef>(
  handle: object,
  store: Store<G>,
): void {
  INGESTION_IMPORT_TARGETS.set(handle, store);
}

/**
 * Where an import on a target runs: on a Store this copy of TypeGraph built,
 * here (`own`), or, for a Store another copy built, in that copy, through its
 * interchange entry points (`another-copy`; {@link anotherCopyInterchange}).
 */
export type ResolvedIngestionImportTarget<G extends GraphDef> =
  | Readonly<{ copy: "own"; store: Store<G> }>
  | Readonly<{ copy: "another-copy"; interchange: StoreCopyInterchange }>;

/**
 * Resolves an import target without making the hidden Store public. An
 * ingestion handle is registered by the copy that built its Store, so it
 * resolves here only to that copy's own Store.
 */
export function resolveIngestionImportTarget<G extends GraphDef>(
  target: Store<G> | object,
): ResolvedIngestionImportTarget<G> {
  const registeredStore = INGESTION_IMPORT_TARGETS.get(target);
  if (registeredStore !== undefined) {
    return { copy: "own", store: registeredStore as Store<G> };
  }
  const owningCopy = owningCopyOfStore(target);
  return owningCopy === undefined ?
      { copy: "own", store: target as Store<G> }
    : { copy: "another-copy", interchange: owningCopy };
}

/**
 * {@link anotherCopyInterchange} for an import target, refusing an object that
 * is not a Store this copy can read with the import boundary's own error.
 */
function owningCopyOfStore(target: object): StoreCopyInterchange | undefined {
  try {
    return anotherCopyInterchange(target);
  } catch (error) {
    throw new ConfigurationError(
      "Interchange import received an unrecognized ingestion target",
      { target: "unregistered-ingestion-target" },
      {
        cause: error,
        suggestion:
          "Pass a Store or the exact handle returned by ingestionBranch() from this TypeGraph installation.",
      },
    );
  }
}
