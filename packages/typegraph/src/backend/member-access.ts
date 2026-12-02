/** Refines the backend taxonomy into read-only admission semantics. */
import { GRAPH_BACKEND_MEMBER_CLASSES } from "./member-classes";
import type {
  AdapterBackend,
  GraphBackend,
  SchemaWriteTransactionBackend,
} from "./types";

type BackendMemberAccess = "read" | "write" | "raw";
type ExtraMember = Exclude<
  keyof AdapterBackend<unknown> | keyof SchemaWriteTransactionBackend,
  keyof GraphBackend
>;

// A new backend class must choose its default access rule. Provisioning,
// maintenance and schema members can mutate even when they do not write rows;
// a control member takes a write lock, or advances a fence row, that a
// read-only transaction must not take.
const CLASS_ACCESS = {
  identity: "read",
  read: "read",
  control: "write",
  entityWrite: "write",
  sidecarWrite: "write",
  bulkWrite: "write",
  maintenance: "write",
  schema: "write",
  provisioning: "write",
  rawSql: "raw",
  lifecycle: "write",
} as const satisfies Record<
  keyof typeof GRAPH_BACKEND_MEMBER_CLASSES,
  BackendMemberAccess
>;

// Adapter-only and privileged schema members are outside the portable
// partition. Every new member of those surfaces must be assigned explicitly.
const EXTRA_ACCESS = {
  schemaProvisioning: "read",
  tableExists: "read",
  adoptTransaction: "read",
  transactionWithNative: "write",
  adoptSchemaWriteTransaction: "write",
  executeSchemaDdl: "write",
  deleteSchemaVectorSlotContribution: "write",
} as const satisfies Record<ExtraMember, BackendMemberAccess>;

const MEMBER_ACCESS_REFINEMENTS = {
  assertBaseSchemaCurrent: "read",
  assertRuntimeContributionsInitialized: "read",
  assertVectorSlotInitialized: "read",
  assertVectorSlotsInitialized: "read",
  catalog: "read",
  lineage: "read",
  recordedTime: "read",
  identityTableDdl: "read",
  recordedTableDdl: "read",
  compileSql: "read",
  close: "read",
} as const satisfies Partial<Record<keyof GraphBackend, BackendMemberAccess>>;

const BACKEND_MEMBER_ACCESS: ReadonlyMap<PropertyKey, BackendMemberAccess> =
  new Map([
    ...Object.entries(CLASS_ACCESS).flatMap(([name, access]) =>
      GRAPH_BACKEND_MEMBER_CLASSES[
        name as keyof typeof GRAPH_BACKEND_MEMBER_CLASSES
      ].map((member) => [member, access] as const),
    ),
    ...Object.entries(MEMBER_ACCESS_REFINEMENTS),
    ...Object.entries(EXTRA_ACCESS),
  ]);

/** Determines which members can write and which carry caller-supplied SQL. */
export function backendMemberAccess(
  member: PropertyKey,
): BackendMemberAccess | undefined {
  return BACKEND_MEMBER_ACCESS.get(member);
}
