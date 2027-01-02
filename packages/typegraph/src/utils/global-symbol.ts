type TypeGraphGlobalSymbolName =
  | "provenance-sections-v1"
  | "sqlite-owned-writer-slot-v1"
  | "sql-fragment"
  | "sql-placeholder"
  | "sql-intent-registry"
  | "batch-paged-search-v1"
  | "internal-temporary-writes-v1"
  | "internal-deferred-native-handle-v1"
  | "bundled-node-set-update-v1"
  | "savepointless-session-v1"
  | "native-transaction-registry"
  | "native-transaction-binding-v1"
  | "native-transaction-state"
  | "native-transaction-release-v1"
  | "read-only-backend-v1"
  | "node-insert-statement-refusal-v3"
  | "connection-queues-v1"
  | "serialized-stream-leases-v1"
  | "backend-resource-audits-v1"
  | "external-recorded-read-source-v1"
  | "sql-schema-v1"
  | "compare-and-set-absent-v1"
  | "store-runtime-v3"
  | "store-runtime-records-v1"
  | "store-copy-interchange-v1"
  | "export-stream-source-v1"
  | "typegraph-recorded-read-source-v1"
  | "engine-recorded-read-source-v1"
  | "retryable-transaction-conflict-v1"
  | "transaction-replay-request-v1"
  | "clear-table-drain-conflict-v1"
  | "engine-abort-refusal-v1"
  | "transaction-callback-end-v1"
  | "transaction-runtime-v2"
  | "transaction-runtime-records-v1"
  | "transaction-view-lifetime-v1";

/** Returns a process-wide symbol shared across ESM/CJS package instances. */
export function typeGraphGlobalSymbol<TSymbol extends symbol>(
  name: TypeGraphGlobalSymbolName,
): TSymbol {
  return Symbol.for(`@nicia-ai/typegraph/${name}`) as TSymbol;
}
