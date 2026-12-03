/**
 * Every `DispatchKey` as runtime data, derived from the member partition
 * (`member-classes.ts`) and pinned equal to the frozen API's key types at
 * compile time. The session surface overlays exactly these.
 */
import { type Assert, type Equal } from "../../utils/type-assert";
import { GRAPH_BACKEND_MEMBER_CLASSES } from "../member-classes";
import type {
  ControlKey,
  DispatchKey,
  NonDispatchedKey,
  PortBagKey,
  PortKey,
  SchemaWriteStatementKey,
  StatementKey,
} from "./api";

type ClassifiedMember =
  (typeof GRAPH_BACKEND_MEMBER_CLASSES)[keyof typeof GRAPH_BACKEND_MEMBER_CLASSES][number];

/** The kernel's own entries: never dispatched. */
const KERNEL_ENTRY_MEMBERS = [
  "compileSql",
  "transaction",
  "schemaWriteTransaction",
  "close",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _nonDispatchedKeysAreTheKernels = Assert<
  Equal<
    | (typeof KERNEL_ENTRY_MEMBERS)[number]
    | (typeof GRAPH_BACKEND_MEMBER_CLASSES.identity)[number],
    NonDispatchedKey
  >
>;

const PORT_BAG_KEYS = [
  "commands",
  "catalog",
  "lineage",
  "recordedTime",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _portBagKeysAreTheKernels = Assert<
  Equal<(typeof PORT_BAG_KEYS)[number], PortBagKey>
>;

const PORT_KEYS = [
  "commands.execute",
  "catalog.tableExists",
  "catalog.tablesExist",
  "catalog.indexStates",
  "catalog.columnTypes",
  "catalog.dropInvalidIndex",
  "lineage.revision",
  "lineage.changesSince",
  "recordedTime.revisionNow",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _portKeysAreTheKernels = Assert<
  Equal<(typeof PORT_KEYS)[number], PortKey>
>;

/** Statement members a schema-write transaction object adds to `GraphBackend`'s. */
const SCHEMA_WRITE_STATEMENT_KEYS = [
  "tableExists",
  "executeSchemaDdl",
  "deleteSchemaVectorSlotContribution",
] as const;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _schemaWriteKeysAreTheKernels = Assert<
  Equal<(typeof SCHEMA_WRITE_STATEMENT_KEYS)[number], SchemaWriteStatementKey>
>;

type MemberDispatchKey = Exclude<
  ClassifiedMember,
  NonDispatchedKey | PortBagKey
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- compile-time assertion
type _memberKeysAreTheKernels = Assert<
  Equal<MemberDispatchKey | SchemaWriteStatementKey, StatementKey | ControlKey>
>;

const NOT_MEMBER_DISPATCHED: ReadonlySet<string> = new Set<string>([
  ...GRAPH_BACKEND_MEMBER_CLASSES.identity,
  ...KERNEL_ENTRY_MEMBERS,
  ...PORT_BAG_KEYS,
]);

function isMemberDispatchKey(key: ClassifiedMember): key is MemberDispatchKey {
  return !NOT_MEMBER_DISPATCHED.has(key);
}

/** Every key `dispatch` accepts. */
export const DISPATCH_KEYS: readonly DispatchKey[] = Object.freeze([
  ...Object.values(GRAPH_BACKEND_MEMBER_CLASSES)
    .flat()
    .filter((key) => isMemberDispatchKey(key)),
  ...SCHEMA_WRITE_STATEMENT_KEYS,
  ...PORT_KEYS,
]);

const DISPATCH_KEY_SET: ReadonlySet<unknown> = new Set(DISPATCH_KEYS);

export function isDispatchKey(value: unknown): value is DispatchKey {
  return DISPATCH_KEY_SET.has(value);
}
