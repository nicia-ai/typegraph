/**
 * A durable branch's locator names the ledger its allocation was recorded in.
 *
 * A PostgreSQL working copy is allocated in `control`'s current schema and
 * recorded in the ledger in that schema. A durable branch is addressed later
 * by its descriptor alone, possibly by a manager built afresh, after the
 * caller's `search_path` has come to resolve another schema: a schema created
 * ahead of the allocation's in an unchanged path, or the allocation's schema
 * removed from the path. Every call by locator must still find the ledger the
 * allocation was recorded in.
 *
 * Every case runs on a caller's native transaction and rolls it back, so the
 * schemas and allocations it creates leave nothing behind.
 */
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConfigurationError,
  createStoreWithSchema,
  defineGraph,
  defineNode,
} from "../../../src";
import { createPostgresTables } from "../../../src/backend/drizzle/schema/postgres";
import { createPostgresWorkingCopyManager } from "../../../src/backend/postgres/working-copy";
import type {
  GraphBackend,
  TransactionBackend,
} from "../../../src/backend/types";
import {
  branchDurable,
  destroyDurableBranch,
  type DurableBranchDescriptor,
  reopenDurableBranch,
} from "../../../src/graph-merge";
import { durableOriginOfDescriptor } from "../../../src/graph-merge/durable-branch";
import {
  markDurableOperationDelivered,
  operateDurableBranch,
  scanDurableOperations,
} from "../../../src/graph-merge/durable-operation";
import {
  BranchError,
  DurableEvidenceUndeliveredError,
} from "../../../src/graph-merge/errors";
import { isOk, unwrap } from "../../../src/graph-merge/result";
import { asBranchId } from "../../../src/graph-merge/types";
import { sql } from "../../../src/query/sql-fragment";
import { expectObservation } from "../../helpers/known-defect";
import {
  currentSchema,
  failureOf,
  inCallerTransaction,
  liveAllocations,
  managerOver,
  type OverCaller,
  provisionLedger,
  recordStatements,
  requirePostgres,
  run,
  userRelations,
} from "./caller-transaction";
import type { IntegrationTestContext } from "./test-context";

const LedgerPerson = defineNode("LedgerPerson", {
  schema: z.object({ name: z.string() }),
});

let graphCounter = 0;

function buildGraph() {
  graphCounter += 1;
  return defineGraph({
    id: `durable_ledger_schema_${graphCounter}`,
    nodes: { LedgerPerson: { type: LedgerPerson } },
    edges: {},
  });
}

type LedgerGraph = ReturnType<typeof buildGraph>;

type Locator = Readonly<{ allocationId: string; ledgerSchema?: string }>;

function uniqueSchema(label: string): string {
  return `tg_ledger_${label}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
}

async function setPath(
  caller: TransactionBackend,
  path: string,
): Promise<void> {
  await run(caller, sql`SELECT set_config('search_path', ${path}, true)`);
}

/**
 * Creates, seals and closes one durable branch of a one-node source in the
 * caller's current schema. `before` is every relation that exists once the
 * source and the ledger do, so a destroy that removes everything it should
 * leaves exactly `before`.
 */
async function sealedDurableBranch(
  caller: TransactionBackend,
  overCaller: OverCaller,
): Promise<
  Readonly<{
    graph: LedgerGraph;
    control: GraphBackend;
    allocationSchema: string;
    descriptor: DurableBranchDescriptor<Locator>;
    before: readonly string[];
  }>
> {
  const graph = buildGraph();
  const control = overCaller({ vector: false });
  const [source] = await createStoreWithSchema(graph, control);
  await source.nodes.LedgerPerson.create({ name: "copied" });
  const manager = managerOver<LedgerGraph>(control, overCaller);
  await provisionLedger(manager);
  const before = await userRelations(caller);
  const allocationSchema = await currentSchema(caller);
  const created = unwrap(
    await branchDurable(source, manager.durable, {
      id: asBranchId(`ledger-${graphCounter}`),
      allocationId: `ledger-allocation-${globalThis.crypto.randomUUID()}`,
    }),
  );
  await created.branch.close();
  // The host stores the descriptor as JSON text and reads it back later;
  // only what survives that text reaches the later calls.
  const stored = JSON.stringify(created.descriptor);
  const descriptor = JSON.parse(stored) as DurableBranchDescriptor<Locator>;
  return { graph, control, allocationSchema, descriptor, before };
}

/**
 * Reopens `descriptor`, reads the copied names, and closes the branch; the
 * reopen error when it fails.
 */
async function reopenedNames(
  graph: LedgerGraph,
  descriptor: DurableBranchDescriptor<Locator>,
  manager: ReturnType<typeof managerOver<LedgerGraph>>,
): Promise<unknown> {
  const reopened = await reopenDurableBranch(
    graph,
    descriptor,
    manager.durable,
  );
  if (!isOk(reopened)) return reopened.error;
  const people = await reopened.data.store.nodes.LedgerPerson.find();
  await reopened.data.close();
  return people.map((person) => person.name);
}

/**
 * The schema a bare ledger name resolves to on `caller`, and its current
 * schema: the fixture a case states before it relies on either.
 */
async function ledgerResolution(
  caller: TransactionBackend,
): Promise<Readonly<{ current: string; ledger: unknown }>> {
  const [resolved] = await run(
    caller,
    sql`SELECT current_schema()::text AS current, (SELECT n.nspname::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = to_regclass('typegraph_working_copy_allocations')) AS ledger`,
  );
  return {
    current: String(resolved?.["current"]),
    ledger: resolved?.["ledger"],
  };
}

/**
 * Forges a working-copy ledger in `forged` holding a copy of the real row of
 * `allocationId`: the same origin, so it attests the caller's descriptor, the
 * same `schema_name`, so it points at the real tables, and no evidence flag,
 * so removal would skip the undelivered-evidence fence.
 */
async function forgeLedger(
  caller: TransactionBackend,
  base: string,
  forged: string,
  allocationId: string,
): Promise<void> {
  await run(caller, sql.raw(`CREATE SCHEMA "${forged}"`));
  await run(
    caller,
    sql.raw(
      `CREATE TABLE "${forged}".typegraph_working_copy_allocations (LIKE "${base}".typegraph_working_copy_allocations INCLUDING ALL)`,
    ),
  );
  await run(
    caller,
    sql`INSERT INTO ${sql.identifier(forged)}.typegraph_working_copy_allocations SELECT * FROM ${sql.identifier(base)}.typegraph_working_copy_allocations WHERE allocation_id = ${allocationId}`,
  );
  await run(
    caller,
    sql`UPDATE ${sql.identifier(forged)}.typegraph_working_copy_allocations SET operation_evidence = false`,
  );
}

/** The details of the configuration error a refusal carries, through its causes. */
function untrustedDetails(
  error: unknown,
): Readonly<Record<string, unknown>> | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if (current instanceof ConfigurationError) return current.details;
    current = current.cause;
  }
  return undefined;
}

/** The PostgreSQL SQLSTATE an error carries, through its causes. */
function sqlStateOf(error: unknown): unknown {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code } = current as Error & { code?: unknown };
    if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return code;
    current = current.cause;
  }
  return undefined;
}

/** The `details.code` of the configuration error a refusal carries, through its causes. */
function untrustedCode(error: unknown): unknown {
  return untrustedDetails(error)?.["code"];
}

/**
 * A manager over `control` whose ledger allowlist is `ledgerSchemas`, or the
 * default when it is undefined; given `graph`, it also offers durable
 * operations, each creating one person.
 */
function configuredManager(
  control: GraphBackend,
  overCaller: OverCaller,
  ledgerSchemas: readonly string[] | undefined,
  graph?: LedgerGraph,
) {
  return createPostgresWorkingCopyManager<LedgerGraph>({
    control,
    connect: (names) =>
      Promise.resolve(
        overCaller({ vector: false, tables: createPostgresTables(names) }),
      ),
    ...(ledgerSchemas === undefined ? {} : { ledgerSchemas }),
    ...(graph === undefined ?
      {}
    : {
        operations: {
          graph,
          apply: async (transaction, mutation) => {
            await transaction.nodes.LedgerPerson.create({
              name: String((mutation as { name: unknown }).name),
            });
          },
        },
      }),
  });
}

export function registerDurableLedgerSchemaIntegrationTests(
  context: IntegrationTestContext,
): void {
  describe("A durable branch's ledger schema", () => {
    it("is used by reopen and destroy after the caller creates the schema leading its unchanged path", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const future = uniqueSchema("future");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${future}, ${base}`);
          const durable = await sealedDurableBranch(caller, overCaller);
          await run(caller, sql.raw(`CREATE SCHEMA "${future}"`));
          const manager = managerOver<LedgerGraph>(durable.control, overCaller);
          const reopened = await reopenedNames(
            durable.graph,
            durable.descriptor,
            manager,
          );
          const destroyed = await destroyDurableBranch(
            durable.descriptor,
            manager.durable,
          );
          return {
            allocatedIn: durable.allocationSchema,
            base,
            ledgerSchema: durable.descriptor.store.ledgerSchema,
            reopened,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy: await liveAllocations(
              caller,
              base,
              durable.descriptor.store.allocationId,
            ),
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.allocatedIn).toBe(observed.base);
      expect(observed.ledgerSchema).toBe(observed.base);
      expect(observed.reopened).toEqual(["copied"]);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    it("is used by destroy after the caller drops the allocation's schema from its path, once the manager is configured with it", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const dropped = uniqueSchema("dropped");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const remaining = await currentSchema(caller);
          await run(caller, sql.raw(`CREATE SCHEMA "${dropped}"`));
          await setPath(caller, `${dropped}, ${remaining}`);
          const durable = await sealedDurableBranch(caller, overCaller);
          // The allocation's schema leaves the path; the schema after it,
          // which may hold a ledger of its own, becomes current. Reopen is not
          // exercised here: its connection runs on this same session, and a
          // connection must still resolve the allocation's tables.
          await setPath(caller, remaining);
          // A manager built afresh no longer resolves the allocation's schema,
          // so only configuration can vouch for its ledger.
          const unconfigured = await destroyDurableBranch(
            durable.descriptor,
            managerOver<LedgerGraph>(durable.control, overCaller).durable,
          );
          const destroyed = await destroyDurableBranch(
            durable.descriptor,
            configuredManager(durable.control, overCaller, [dropped]).durable,
          );
          return {
            allocatedIn: durable.allocationSchema,
            ledgerSchema: durable.descriptor.store.ledgerSchema,
            unconfigured: isOk(unconfigured) ? undefined : unconfigured.error,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy: await liveAllocations(
              caller,
              dropped,
              durable.descriptor.store.allocationId,
            ),
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.allocatedIn).toBe(dropped);
      expect(observed.ledgerSchema).toBe(dropped);
      expect(untrustedCode(observed.unconfigured)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    it("is used by a manager built afresh from the stored descriptor and its configured ledger schemas, past another ledger on the path", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const ahead = uniqueSchema("ahead");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${ahead}, ${base}`);
          const durable = await sealedDurableBranch(caller, overCaller);
          // The schema leading the path comes to hold a working-copy ledger of
          // its own, so a bare ledger name now resolves there. The caller
          // states its path again, so this holds whatever the allocation left
          // the path as.
          await setPath(caller, `${ahead}, ${base}`);
          await run(caller, sql.raw(`CREATE SCHEMA "${ahead}"`));
          await run(
            caller,
            sql.raw(
              `CREATE TABLE "${ahead}".typegraph_working_copy_allocations (LIKE "${base}".typegraph_working_copy_allocations INCLUDING ALL)`,
            ),
          );
          const resolution = await ledgerResolution(caller);
          // A new control backend and manager: nothing of the creating
          // manager survives but the descriptor and the deployment's
          // configuration.
          const restarted = configuredManager(
            overCaller({ vector: false }),
            overCaller,
            [base],
          );
          const reopened = await reopenedNames(
            durable.graph,
            durable.descriptor,
            restarted,
          );
          const destroyed = await destroyDurableBranch(
            durable.descriptor,
            restarted.durable,
          );
          const liveAfterDestroy = await liveAllocations(
            caller,
            base,
            durable.descriptor.store.allocationId,
          );
          await run(caller, sql.raw(`DROP SCHEMA "${ahead}" CASCADE`));
          return {
            ahead,
            resolution,
            reopened,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy,
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.resolution).toEqual({
        current: observed.ahead,
        ledger: observed.ahead,
      });
      expect(observed.reopened).toEqual(["copied"]);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    it("resolves a version 1 descriptor, which records no schema, through control's search_path", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const future = uniqueSchema("legacy");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${future}, ${base}`);
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          // The shape the released format wrote: version 1, id only.
          const legacy: DurableBranchDescriptor<Locator> = {
            ...durable.descriptor,
            version: 1,
            store: { allocationId },
          };
          const manager = managerOver<LedgerGraph>(durable.control, overCaller);
          // An empty schema now leads the path. The bare ledger name still
          // resolves to the allocation's ledger, as the released version's
          // unqualified statements resolve it, so the legacy descriptor still
          // reopens; no empty ledger is created ahead of it. The caller
          // states its path again first.
          await setPath(caller, `${future}, ${base}`);
          await run(caller, sql.raw(`CREATE SCHEMA "${future}"`));
          const resolution = await ledgerResolution(caller);
          const reopened = await reopenedNames(durable.graph, legacy, manager);
          // A manager restarted with an allowlist resolves it the same way.
          const restartedReopen = await reopenedNames(
            durable.graph,
            legacy,
            configuredManager(overCaller({ vector: false }), overCaller, [
              base,
            ]),
          );
          const futureLedger = await run(
            caller,
            sql`SELECT to_regclass(${`"${future}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          // Once the path no longer reaches the allocation's schema, the
          // legacy descriptor has no way to find its ledger: destroy, by a
          // manager that trusts the schema the path now leads to, reports
          // the allocation missing and keeps it.
          await setPath(caller, future);
          const unreachable = await destroyDurableBranch(
            legacy,
            configuredManager(durable.control, overCaller, [base, future])
              .durable,
          );
          const liveWhileUnreachable = await liveAllocations(
            caller,
            base,
            allocationId,
          );
          // Reporting the allocation missing created no ledger where the
          // path led.
          const futureLedgerAfterDestroy = await run(
            caller,
            sql`SELECT to_regclass(${`"${future}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          await run(caller, sql.raw(`DROP SCHEMA "${future}" CASCADE`));
          await setPath(caller, base);
          const destroyed = await destroyDurableBranch(legacy, manager.durable);
          return {
            future,
            base,
            resolution,
            reopened,
            futureLedger: futureLedger[0]?.["ledger"],
            restartedReopen,
            futureLedgerAfterDestroy: futureLedgerAfterDestroy[0]?.["ledger"],
            unreachable: isOk(unreachable) ? undefined : unreachable.error,
            liveWhileUnreachable,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy: await liveAllocations(caller, base, allocationId),
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.resolution).toEqual({
        current: observed.future,
        ledger: observed.base,
      });
      expect(observed.reopened).toEqual(["copied"]);
      expect(observed.futureLedger).toBeNull();
      expect(observed.restartedReopen).toEqual(["copied"]);
      expect(observed.futureLedgerAfterDestroy).toBeNull();
      expect(observed.unreachable).toBeInstanceOf(BranchError);
      expect(String(observed.unreachable)).toContain("does not exist");
      expect(observed.liveWhileUnreachable).toBe(1);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    // A configured allowlist is exhaustive, so a version 1 locator, which
    // names no schema, must not reach a ledger outside it through the path.
    it("checks the ledger a version 1 descriptor resolves through the path against a configured allowlist", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const other = uniqueSchema("allowlisted");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const legacy: DurableBranchDescriptor<Locator> = {
            ...durable.descriptor,
            version: 1,
            store: { allocationId },
          };
          const refused = await destroyDurableBranch(
            legacy,
            configuredManager(durable.control, overCaller, [other]).durable,
          );
          const liveAfterRefusal = await liveAllocations(
            caller,
            durable.allocationSchema,
            allocationId,
          );
          const destroyed = await destroyDurableBranch(
            legacy,
            configuredManager(durable.control, overCaller, [
              durable.allocationSchema,
            ]).durable,
          );
          return {
            refused: isOk(refused) ? undefined : refused.error,
            liveAfterRefusal,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy: await liveAllocations(
              caller,
              durable.allocationSchema,
              allocationId,
            ),
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(untrustedCode(observed.refused)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(observed.liveAfterRefusal).toBe(1);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    it("refuses a locator whose ledger schema does not fit its version, keeping the allocation", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const manager = managerOver<LedgerGraph>(durable.control, overCaller);
          const { allocationId, ledgerSchema } = durable.descriptor.store;
          const withoutSchema = await destroyDurableBranch(
            { ...durable.descriptor, store: { allocationId } },
            manager.durable,
          );
          const legacyWithSchema = await destroyDurableBranch(
            {
              ...durable.descriptor,
              version: 1,
              store: { allocationId, ledgerSchema: ledgerSchema ?? "" },
            },
            manager.durable,
          );
          const emptySchema = await destroyDurableBranch(
            {
              ...durable.descriptor,
              store: { allocationId, ledgerSchema: "" },
            },
            manager.durable,
          );
          return {
            withoutSchema:
              isOk(withoutSchema) ? undefined : withoutSchema.error,
            legacyWithSchema:
              isOk(legacyWithSchema) ? undefined : legacyWithSchema.error,
            emptySchema: isOk(emptySchema) ? undefined : emptySchema.error,
            live: await liveAllocations(
              caller,
              durable.allocationSchema,
              allocationId,
            ),
          };
        },
      );

      for (const refusal of [
        observed.withoutSchema,
        observed.legacyWithSchema,
        observed.emptySchema,
      ]) {
        expect(refusal).toBeInstanceOf(BranchError);
        expect(String(refusal)).toContain("ledger schema");
      }
      expect(observed.live).toBe(1);
    });

    it("lists and recovers an unsealed allocation in the ledger it names", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const future = uniqueSchema("recover");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${future}, ${base}`);
          const control = overCaller({ vector: false });
          const manager = managerOver(control, overCaller);
          await provisionLedger(manager);
          const before = await userRelations(caller);
          // An owner that crashed leaves its allocation unsealed and live.
          await manager.makeBackend();
          // The allocation's schema leaves the path, so the default listing
          // reads another ledger.
          await run(caller, sql.raw(`CREATE SCHEMA "${future}"`));
          await setPath(caller, future);
          const restarted = configuredManager(
            overCaller({ vector: false }),
            overCaller,
            [base, future],
          );
          const inCurrentSchema = await restarted.listUnsealedAllocations();
          const listed = await restarted.listUnsealedAllocations({
            ledgerSchema: base,
          });
          const aborted = await failureOf(
            Promise.all(
              listed.map((allocation) =>
                restarted.abortAllocation(allocation.allocationId, {
                  ledgerSchema: allocation.ledgerSchema,
                }),
              ),
            ),
          );
          await run(caller, sql.raw(`DROP SCHEMA "${future}" CASCADE`));
          return {
            base,
            inCurrentSchema: inCurrentSchema.length,
            listedSchemas: listed.map((allocation) => allocation.ledgerSchema),
            aborted,
            live: await liveAllocations(caller, base),
            before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.inCurrentSchema).toBe(0);
      expect(observed.listedSchemas).toEqual([observed.base]);
      expect(observed.aborted).toBeUndefined();
      expect(observed.live).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    // The operation members find the allocation through the locator's ledger
    // too: the attestation read, the lock re-attestation and the evidence
    // delivery each name it, so a competing ledger first on the path is never
    // consulted.
    it("is used by a durable operation and its evidence delivery past a competing ledger first on the path", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const ahead = uniqueSchema("operations");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${ahead}, ${base}`);
          const durable = await sealedDurableBranch(caller, overCaller);
          // The schema leading the path comes to hold a ledger of its own.
          await run(caller, sql.raw(`CREATE SCHEMA "${ahead}"`));
          await run(
            caller,
            sql.raw(
              `CREATE TABLE "${ahead}".typegraph_working_copy_allocations (LIKE "${base}".typegraph_working_copy_allocations INCLUDING ALL)`,
            ),
          );
          const competing = await run(
            caller,
            sql`SELECT to_regclass(${`"${ahead}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          // The caller states its path again, so the competing ledger leads
          // it whatever provisioning left the path as.
          await setPath(caller, `${ahead}, ${base}`);
          const resolution = await ledgerResolution(caller);
          const manager = configuredManager(
            durable.control,
            overCaller,
            [base],
            durable.graph,
          );
          const applied = await operateDurableBranch(
            durable.descriptor,
            manager.durable,
            {
              idempotencyKey: "ledger-op-1",
              metadata: { actor: "host" },
              mutation: { name: "operated" },
            },
          );
          const undeliveredDestroy = await destroyDurableBranch(
            durable.descriptor,
            manager.durable,
          );
          const scanned = await scanDurableOperations(
            durable.descriptor,
            manager.durable,
          );
          const delivered = await markDurableOperationDelivered(
            durable.descriptor,
            manager.durable,
            "ledger-op-1",
          );
          const reopened = await reopenedNames(
            durable.graph,
            durable.descriptor,
            manager,
          );
          const destroyed = await destroyDurableBranch(
            durable.descriptor,
            manager.durable,
          );
          const liveAfterDestroy = await liveAllocations(
            caller,
            base,
            durable.descriptor.store.allocationId,
          );
          await run(caller, sql.raw(`DROP SCHEMA "${ahead}" CASCADE`));
          return {
            ahead,
            resolution,
            competing: competing[0]?.["ledger"],
            applied: isOk(applied) ? applied.data.outcome : applied.error,
            undeliveredDestroy:
              isOk(undeliveredDestroy) ? undefined : undeliveredDestroy.error,
            scanned:
              isOk(scanned) ?
                scanned.data.operations.map(
                  (evidence) => evidence.idempotencyKey,
                )
              : scanned.error,
            delivered:
              isOk(delivered) ? delivered.data?.delivered : delivered.error,
            reopened,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            liveAfterDestroy,
            before: durable.before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.competing).not.toBeNull();
      expect(observed.resolution).toEqual({
        current: observed.ahead,
        ledger: observed.ahead,
      });
      expect(observed.applied).toBe("applied");
      expect(observed.undeliveredDestroy).toBeInstanceOf(
        DurableEvidenceUndeliveredError,
      );
      expect(observed.scanned).toEqual(["ledger-op-1"]);
      expect(observed.delivered).toBe(true);
      expect((observed.reopened as string[]).toSorted()).toEqual([
        "copied",
        "operated",
      ]);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.liveAfterDestroy).toBe(0);
      expect(observed.after).toEqual(observed.before);
    });

    // A locator is stored data, so the ledger schema it names is a claim, not
    // a fact: a ledger forged in a schema the manager can read must not make
    // it drop the real allocation and leave the real row as a dangling pointer.
    it("refuses a locator naming a ledger the manager neither resolves nor was configured with, dropping nothing", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const forged = uniqueSchema("forged");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          await forgeLedger(caller, base, forged, allocationId);
          const before = await userRelations(caller);
          const manager = managerOver<LedgerGraph>(durable.control, overCaller);
          const destroyed = await destroyDurableBranch(
            {
              ...durable.descriptor,
              store: { allocationId, ledgerSchema: forged },
            },
            manager.durable,
          );
          const aborted = await failureOf(
            manager.abortAllocation(allocationId, { ledgerSchema: forged }),
          );
          return {
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            aborted,
            liveInBase: await liveAllocations(caller, base, allocationId),
            liveInForged: await liveAllocations(caller, forged, allocationId),
            before,
            after: await userRelations(caller),
          };
        },
      );

      expect(untrustedCode(observed.destroyed)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(untrustedCode(observed.aborted)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(observed.liveInBase).toBe(1);
      expect(observed.liveInForged).toBe(1);
      expect(observed.after).toEqual(observed.before);
    });

    // The default allowlist is what `control` resolves when the manager is
    // built. A path that later leads to a forged ledger does not widen it, and
    // the refusal comes before any statement names the forged schema.
    it("trusts by default only what control resolved when the manager was built, naming a later schema in no statement", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const forged = uniqueSchema("later");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          const recording = recordStatements(overCaller({ vector: false }));
          const manager = managerOver<LedgerGraph>(
            recording.backend,
            overCaller,
          );
          // The manager issues its one trust read as it is built, before any
          // call on it.
          await recording.settled();
          const atConstruction = recording.statements.length;
          // Only now does a forged ledger lead the path, current and first.
          await forgeLedger(caller, base, forged, allocationId);
          await setPath(caller, `${forged}, ${base}`);
          const resolution = await ledgerResolution(caller);
          const before = await userRelations(caller);
          const destroyed = await destroyDurableBranch(
            {
              ...durable.descriptor,
              store: { allocationId, ledgerSchema: forged },
            },
            manager.durable,
          );
          const aborted = await failureOf(
            manager.abortAllocation(allocationId, { ledgerSchema: forged }),
          );
          const listed = await failureOf(
            manager.listUnsealedAllocations({ ledgerSchema: forged }),
          );
          await setPath(caller, base);
          return {
            forged,
            base,
            atConstruction,
            resolution,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            aborted,
            listed,
            namingForged: recording.statements.filter((statement) =>
              JSON.stringify(statement).includes(forged),
            ),
            liveInBase: await liveAllocations(caller, base, allocationId),
            before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.atConstruction).toBe(1);
      expect(observed.resolution).toEqual({
        current: observed.forged,
        ledger: observed.forged,
      });
      for (const refusal of [
        observed.destroyed,
        observed.aborted,
        observed.listed,
      ]) {
        expect(untrustedCode(refusal)).toBe(
          "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
        );
        expect(untrustedDetails(refusal)).toMatchObject({
          schema: observed.forged,
          trustedSchemas: [observed.base],
        });
      }
      expect(observed.namingForged).toEqual([]);
      expect(observed.liveInBase).toBe(1);
      expect(observed.after).toEqual(observed.before);
    });

    // A descriptor is stored data, version included: rewritten to version 1,
    // a branch's locator names no schema and resolves its ledger through the
    // path. That ledger passes the same default check, so a forged ledger
    // leading the path after construction is refused there too, and so is an
    // option-less listing of it.
    it("checks the ledger a version 1 descriptor or an option-less recovery call resolves through the path against the default trust", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const forged = uniqueSchema("downgrade");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          const recording = recordStatements(overCaller({ vector: false }));
          const manager = managerOver<LedgerGraph>(
            recording.backend,
            overCaller,
          );
          await recording.settled();
          await forgeLedger(caller, base, forged, allocationId);
          await setPath(caller, `${forged}, ${base}`);
          const resolution = await ledgerResolution(caller);
          const before = await userRelations(caller);
          const destroyed = await destroyDurableBranch(
            { ...durable.descriptor, version: 1, store: { allocationId } },
            manager.durable,
          );
          const listed = await failureOf(manager.listUnsealedAllocations());
          const aborted = await failureOf(
            manager.abortAllocation(allocationId),
          );
          await setPath(caller, base);
          return {
            forged,
            base,
            resolution,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            listed,
            aborted,
            namingForged: recording.statements.filter((statement) =>
              JSON.stringify(statement).includes(forged),
            ),
            liveInBase: await liveAllocations(caller, base, allocationId),
            before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.resolution).toEqual({
        current: observed.forged,
        ledger: observed.forged,
      });
      for (const refusal of [
        observed.destroyed,
        observed.listed,
        observed.aborted,
      ]) {
        expect(untrustedDetails(refusal)).toMatchObject({
          code: "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
          schema: observed.forged,
          trustedSchemas: [observed.base],
        });
      }
      expect(observed.namingForged).toEqual([]);
      expect(observed.liveInBase).toBe(1);
      expect(observed.after).toEqual(observed.before);
    });

    // Provisioning adopts an existing ledger in the allocation schema through
    // `CREATE TABLE IF NOT EXISTS`, so it checks that schema first, against
    // the same trust set every other ledger path uses. A ledger forged in a
    // schema that becomes current after construction is never adopted, and
    // so never comes to be trusted: its copied row cannot vouch for removal
    // of the real allocation past its undelivered evidence.
    it("refuses to provision in an untrusted current schema that holds a ledger, naming it in no statement, so its forged row cannot vouch for destroy", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const forged = uniqueSchema("adopted");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          const [source] = await createStoreWithSchema(
            durable.graph,
            durable.control,
          );
          const recording = recordStatements(overCaller({ vector: false }));
          const manager = configuredManager(
            recording.backend,
            overCaller,
            undefined,
            durable.graph,
          );
          const applied = await operateDurableBranch(
            durable.descriptor,
            manager.durable,
            {
              idempotencyKey: "adopted-op",
              metadata: { actor: "host" },
              mutation: { name: "operated" },
            },
          );
          // Only now does a forged ledger lead the path, current and first,
          // holding a copy of the real row without its evidence flag.
          await forgeLedger(caller, base, forged, allocationId);
          await setPath(caller, `${forged}, ${base}`);
          const resolution = await ledgerResolution(caller);
          const forgedRowsBefore = await liveAllocations(caller, forged);
          const before = await userRelations(caller);
          await recording.settled();
          const fromProvisioning = recording.statements.length;
          const madeBackend = await failureOf(manager.makeBackend());
          const branched = await branchDurable(source, manager.durable, {
            id: asBranchId(`ledger-adopted-${graphCounter}`),
            allocationId: `ledger-adopted-${globalThis.crypto.randomUUID()}`,
          });
          if (isOk(branched)) await branched.data.branch.close();
          await recording.settled();
          const provisioning = recording.statements.slice(fromProvisioning);
          const forgedRowsAfter = await liveAllocations(caller, forged);
          const afterProvisioning = await userRelations(caller);
          // The attack the adoption would have enabled: destroy through a
          // locator rewritten to the forged ledger.
          const forgedDestroy = await destroyDurableBranch(
            {
              ...durable.descriptor,
              store: { allocationId, ledgerSchema: forged },
            },
            manager.durable,
          );
          await setPath(caller, base);
          const realDestroy = await destroyDurableBranch(
            durable.descriptor,
            manager.durable,
          );
          const scanned = await scanDurableOperations(
            durable.descriptor,
            manager.durable,
          );
          return {
            forged,
            base,
            applied: isOk(applied) ? applied.data.outcome : applied.error,
            resolution,
            forgedRowsBefore,
            madeBackend,
            branched: isOk(branched) ? undefined : branched.error,
            namingForged: provisioning.filter((statement) =>
              JSON.stringify(statement).includes(forged),
            ),
            writes: provisioning
              .map((statement) => statement.sql)
              .filter((text) =>
                /^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/iu.test(text),
              ),
            forgedRowsAfter,
            before,
            afterProvisioning,
            forgedDestroy:
              isOk(forgedDestroy) ? undefined : forgedDestroy.error,
            realDestroy: isOk(realDestroy) ? undefined : realDestroy.error,
            scanned:
              isOk(scanned) ?
                scanned.data.operations.map(
                  (evidence) => evidence.idempotencyKey,
                )
              : scanned.error,
            liveInBase: await liveAllocations(caller, base, allocationId),
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.applied).toBe("applied");
      expect(observed.resolution).toEqual({
        current: observed.forged,
        ledger: observed.forged,
      });
      expect(observed.forgedRowsBefore).toBe(1);
      for (const refusal of [observed.madeBackend, observed.branched]) {
        expect(untrustedDetails(refusal)).toMatchObject({
          code: "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
          schema: observed.forged,
          trustedSchemas: [observed.base],
        });
      }
      expect(observed.namingForged).toEqual([]);
      expect(observed.writes).toEqual([]);
      expect(observed.forgedRowsAfter).toBe(1);
      expect(observed.afterProvisioning).toEqual(observed.before);
      expect(untrustedCode(observed.forgedDestroy)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(observed.realDestroy).toBeInstanceOf(
        DurableEvidenceUndeliveredError,
      );
      expect(observed.scanned).toEqual(["adopted-op"]);
      expect(observed.liveInBase).toBe(1);
      expect(observed.after).toEqual(observed.before);
    });

    // Allocating in a schema never makes it trusted: a manager provisions in
    // the default frozen at construction or in a listed schema, and a current
    // schema on neither, with or without a ledger, is refused before a
    // ledger is created there.
    it("provisions in the default frozen at construction and in a listed schema current later, refusing a current schema on neither", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const listed = uniqueSchema("listed");
      const unlisted = uniqueSchema("unlisted");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await run(caller, sql.raw(`CREATE SCHEMA "${listed}"`));
          await run(caller, sql.raw(`CREATE SCHEMA "${unlisted}"`));
          const unconfigured = managerOver(
            overCaller({ vector: false }),
            overCaller,
          );
          const configured = configuredManager(
            overCaller({ vector: false }),
            overCaller,
            [base, listed],
          );
          const inDefault = await unconfigured.makeBackend();
          const liveInDefault = await liveAllocations(caller, base);
          await inDefault.close();
          // The current schema changes after both managers were built.
          await setPath(caller, `${listed}, ${base}`);
          const inListed = await configured.makeBackend();
          const liveInListed = await liveAllocations(caller, listed);
          await inListed.close();
          const unconfiguredAfterChange = await failureOf(
            unconfigured.makeBackend(),
          );
          await setPath(caller, `${unlisted}, ${base}`);
          const configuredInUnlisted = await failureOf(
            configured.makeBackend(),
          );
          const unlistedLedger = await run(
            caller,
            sql`SELECT to_regclass(${`"${unlisted}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          await setPath(caller, base);
          return {
            base,
            listed,
            unlisted,
            liveInDefault,
            liveInListed,
            unconfiguredAfterChange,
            configuredInUnlisted,
            unlistedLedger: unlistedLedger[0]?.["ledger"],
            liveAfter: {
              base: await liveAllocations(caller, base),
              listed: await liveAllocations(caller, listed),
            },
          };
        },
      );

      expect(observed.liveInDefault).toBe(1);
      expect(observed.liveInListed).toBe(1);
      expect(untrustedDetails(observed.unconfiguredAfterChange)).toMatchObject({
        code: "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
        schema: observed.listed,
        trustedSchemas: [observed.base],
      });
      expect(untrustedDetails(observed.configuredInUnlisted)).toMatchObject({
        code: "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
        schema: observed.unlisted,
        trustedSchemas: [observed.base, observed.listed],
      });
      expect(observed.unlistedLedger).toBeNull();
      expect(observed.liveAfter).toEqual({ base: 0, listed: 0 });
    });

    // A listed ledger stays recoverable after it leaves `control`'s path,
    // while the unlisted schema the path now leads with gets no ledger.
    it("recovers an allocation from a listed ledger that has left control's path, refusing to provision in the unlisted schema now current", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const kept = uniqueSchema("kept");
      const drifted = uniqueSchema("drifted");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          await run(caller, sql.raw(`CREATE SCHEMA "${kept}"`));
          await run(caller, sql.raw(`CREATE SCHEMA "${drifted}"`));
          await setPath(caller, kept);
          const manager = configuredManager(
            overCaller({ vector: false }),
            overCaller,
            [kept],
          );
          // An owner that crashed leaves its allocation unsealed and live.
          await manager.makeBackend();
          await setPath(caller, drifted);
          const provisioned = await failureOf(manager.makeBackend());
          const driftedLedger = await run(
            caller,
            sql`SELECT to_regclass(${`"${drifted}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          const listed = await manager.listUnsealedAllocations({
            ledgerSchema: kept,
          });
          const aborted = await failureOf(
            Promise.all(
              listed.map((allocation) =>
                manager.abortAllocation(allocation.allocationId, {
                  ledgerSchema: allocation.ledgerSchema,
                }),
              ),
            ),
          );
          const remaining = await userRelations(caller);
          return {
            kept,
            drifted,
            provisioned,
            driftedLedger: driftedLedger[0]?.["ledger"],
            listedSchemas: listed.map((allocation) => allocation.ledgerSchema),
            aborted,
            live: await liveAllocations(caller, kept),
            keptRelations: remaining.filter((relation) =>
              relation.startsWith(`${kept}.`),
            ),
          };
        },
      );

      expect(untrustedDetails(observed.provisioned)).toMatchObject({
        code: "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
        schema: observed.drifted,
        trustedSchemas: [observed.kept],
      });
      expect(observed.driftedLedger).toBeNull();
      expect(observed.listedSchemas).toEqual([observed.kept]);
      expect(observed.aborted).toBeUndefined();
      expect(observed.live).toBe(0);
      expect(observed.keptRelations).toEqual([
        `${observed.kept}.typegraph_working_copy_allocations`,
      ]);
    });

    // Only allocation creates a ledger. Every other path, given a trusted
    // schema that holds none, reports the allocation missing and issues no
    // DDL: an empty ledger there would come to shadow the real one.
    it("reports an allocation missing from a trusted schema without a ledger, creating none", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const empty = uniqueSchema("empty");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          await run(caller, sql.raw(`CREATE SCHEMA "${empty}"`));
          const recording = recordStatements(overCaller({ vector: false }));
          const manager = configuredManager(recording.backend, overCaller, [
            durable.allocationSchema,
            empty,
          ]);
          const before = await userRelations(caller);
          const elsewhere = {
            ...durable.descriptor,
            store: { allocationId, ledgerSchema: empty },
          };
          const destroyed = await destroyDurableBranch(
            elsewhere,
            manager.durable,
          );
          const reopened = await reopenDurableBranch(
            durable.graph,
            elsewhere,
            manager.durable,
          );
          const sealed = await failureOf(
            manager.durable.seal(
              elsewhere.store,
              durableOriginOfDescriptor(elsewhere),
            ),
          );
          const aborted = await failureOf(
            manager.abortAllocation(allocationId, { ledgerSchema: empty }),
          );
          const listed = await manager.listUnsealedAllocations({
            ledgerSchema: empty,
          });
          // A version 1 locator resolves the ledger through the path, which
          // now reaches only the schema without one.
          await setPath(caller, empty);
          const legacyDestroyed = await destroyDurableBranch(
            {
              ...durable.descriptor,
              version: 1,
              store: { allocationId },
            },
            manager.durable,
          );
          await setPath(caller, durable.allocationSchema);
          const emptyLedger = await run(
            caller,
            sql`SELECT to_regclass(${`"${empty}".typegraph_working_copy_allocations`})::text AS ledger`,
          );
          return {
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            reopened: isOk(reopened) ? undefined : reopened.error,
            sealed,
            aborted,
            listed,
            legacyDestroyed:
              isOk(legacyDestroyed) ? undefined : legacyDestroyed.error,
            ddl: recording.statements
              .map((statement) => statement.sql)
              .filter((text) =>
                /^\s*(CREATE|ALTER|DROP|COMMENT)\b/iu.test(text),
              ),
            emptyLedger: emptyLedger[0]?.["ledger"],
            live: await liveAllocations(
              caller,
              durable.allocationSchema,
              allocationId,
            ),
            before,
            after: await userRelations(caller),
          };
        },
      );

      for (const missing of [
        observed.destroyed,
        observed.aborted,
        observed.legacyDestroyed,
      ]) {
        expect(missing).toBeInstanceOf(BranchError);
        expect(String(missing)).toContain("does not exist");
      }
      expect(String(observed.reopened)).toContain("absent or unsealed");
      expect(String(observed.sealed)).toContain("missing or mismatched");
      expect(observed.listed).toEqual([]);
      expect(observed.ddl).toEqual([]);
      expect(observed.emptyLedger).toBeNull();
      expect(observed.live).toBe(1);
      expect(observed.after).toEqual(observed.before);
    });

    // The row's schema_name chooses where removal drops tables; a schema it
    // names other than the ledger's must pass the same check.
    it("drops relations in a schema a ledger row names only once that schema is trusted too", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const moved = uniqueSchema("moved");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          // Every table of the allocation moves to another schema and the
          // row's schema_name follows it, as the removal refusal suggests.
          await run(caller, sql.raw(`CREATE SCHEMA "${moved}"`));
          const tables = await run(
            caller,
            sql`SELECT c.relname::text AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN ${sql.identifier(base)}.typegraph_working_copy_allocations l ON starts_with(c.relname::text, l.physical_prefix) WHERE n.nspname = ${base} AND c.relkind IN ('r', 'p') AND l.allocation_id = ${allocationId}`,
          );
          for (const table of tables) {
            await run(
              caller,
              sql.raw(
                `ALTER TABLE "${base}"."${String(table["name"])}" SET SCHEMA "${moved}"`,
              ),
            );
          }
          await run(
            caller,
            sql`UPDATE ${sql.identifier(base)}.typegraph_working_copy_allocations SET schema_name = ${moved} WHERE allocation_id = ${allocationId}`,
          );
          const movedRelations = await userRelations(caller);
          const refused = await destroyDurableBranch(
            durable.descriptor,
            managerOver<LedgerGraph>(durable.control, overCaller).durable,
          );
          const afterRefusal = await userRelations(caller);
          const destroyed = await destroyDurableBranch(
            durable.descriptor,
            configuredManager(durable.control, overCaller, [base, moved])
              .durable,
          );
          const remaining = await userRelations(caller);
          return {
            moved: tables.length,
            refused: isOk(refused) ? undefined : refused.error,
            movedRelations,
            afterRefusal,
            destroyed: isOk(destroyed) ? undefined : destroyed.error,
            live: await liveAllocations(caller, base, allocationId),
            leftInMoved: remaining.filter((relation) =>
              relation.startsWith(`${moved}.`),
            ),
          };
        },
      );

      expect(observed.moved).toBeGreaterThan(0);
      expect(untrustedCode(observed.refused)).toBe(
        "WORKING_COPY_LEDGER_SCHEMA_UNTRUSTED",
      );
      expect(observed.afterRefusal).toEqual(observed.movedRelations);
      expect(observed.destroyed).toBeUndefined();
      expect(observed.live).toBe(0);
      expect(observed.leftInMoved).toEqual([]);
    });

    // The documented `ledgerSchemas` boundary, not a defect: the trust set is
    // trusted as a whole. A ledger row names the schema its allocation lives
    // in, so a row in one listed ledger can direct removal of an allocation
    // in another listed schema, past that allocation's undelivered evidence.
    // Mutually distrusting ledger writers need separate managers with
    // disjoint lists. Tightening this is a deliberate contract change, and
    // this case is meant to fail when it happens.
    it("trusts the listed schemas as a whole: a row in one listed ledger removes an allocation in another, past its undelivered evidence", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const other = uniqueSchema("listed");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          const base = durable.allocationSchema;
          const manager = configuredManager(
            durable.control,
            overCaller,
            [base, other],
            durable.graph,
          );
          const applied = await operateDurableBranch(
            durable.descriptor,
            manager.durable,
            {
              idempotencyKey: "listed-op",
              metadata: { actor: "host" },
              mutation: { name: "operated" },
            },
          );
          // The real ledger's evidence flag fences the real row.
          const realDestroy = await destroyDurableBranch(
            durable.descriptor,
            manager.durable,
          );
          const afterRealDestroy = await userRelations(caller);
          // A row in the other listed ledger names the same allocation, in
          // `base`, without the evidence flag.
          await forgeLedger(caller, base, other, allocationId);
          const [otherRow] = await run(
            caller,
            sql`SELECT schema_name::text AS schema, operation_evidence AS evidence FROM ${sql.identifier(other)}.typegraph_working_copy_allocations WHERE allocation_id = ${allocationId}`,
          );
          const otherDestroy = await destroyDurableBranch(
            {
              ...durable.descriptor,
              store: { allocationId, ledgerSchema: other },
            },
            manager.durable,
          );
          const after = await userRelations(caller);
          return {
            base,
            other,
            applied: isOk(applied) ? applied.data.outcome : applied.error,
            realDestroy: isOk(realDestroy) ? undefined : realDestroy.error,
            afterRealDestroy,
            otherRow,
            otherDestroy: isOk(otherDestroy) ? undefined : otherDestroy.error,
            before: durable.before,
            after,
            liveInBase: await liveAllocations(caller, base, allocationId),
            liveInOther: await liveAllocations(caller, other, allocationId),
          };
        },
      );

      expect(observed.applied).toBe("applied");
      expect(observed.realDestroy).toBeInstanceOf(
        DurableEvidenceUndeliveredError,
      );
      // The allocation, its evidence included, outlives the refusal.
      const allocationRelations = observed.afterRealDestroy.filter(
        (relation) => !observed.before.includes(relation),
      );
      expect(allocationRelations.length).toBeGreaterThan(0);
      expect(
        allocationRelations.every((relation) =>
          relation.startsWith(`${observed.base}.`),
        ),
      ).toBe(true);
      expect(observed.otherRow).toEqual({
        schema: observed.base,
        evidence: false,
      });
      // The boundary: the destroy through the other listed ledger succeeds
      // and removes every relation of the allocation in `base`.
      expect(observed.otherDestroy).toBeUndefined();
      expect(observed.after.toSorted()).toEqual(
        [
          ...observed.before,
          `${observed.other}.typegraph_working_copy_allocations`,
        ].toSorted(),
      );
      // Only the row it went through is removed; the real one stays behind.
      expect(observed.liveInOther).toBe(0);
      expect(observed.liveInBase).toBe(1);
    });

    // The ledger is addressed by its schema, so reading it proves nothing
    // about where the connection resolves the allocation's tables, which its
    // backend names without a schema. Attestation checks that separately.
    it("refuses a connection whose search_path does not reach the allocation's schema, leaving nothing", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const elsewhere = uniqueSchema("elsewhere");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await run(caller, sql.raw(`CREATE SCHEMA "${elsewhere}"`));
          const manager = createPostgresWorkingCopyManager({
            control: overCaller({ vector: false }),
            connect: async (names) => {
              await setPath(caller, elsewhere);
              return overCaller({
                vector: false,
                tables: createPostgresTables(names),
              });
            },
          });
          await provisionLedger(
            managerOver(overCaller({ vector: false }), overCaller),
          );
          const before = await userRelations(caller);
          const liveBefore = await liveAllocations(caller, base);
          const failure = await failureOf(manager.makeBackend());
          await setPath(caller, base);
          return {
            base,
            failure,
            liveBefore,
            liveAfter: await liveAllocations(caller, base),
            before,
            after: await userRelations(caller),
          };
        },
      );

      expect(observed.failure).toBeInstanceOf(BranchError);
      expect(String(observed.failure)).toContain(
        `does not resolve the allocation's tables in its schema "${observed.base}"`,
      );
      expect(observed.liveAfter).toBe(observed.liveBefore);
      expect(observed.after).toEqual(observed.before);
    });

    // Known hazards main has too, pinned at what main produces.
    //
    // An allocation id is claimed in one ledger, the one in the schema it is
    // provisioned in, and provisioning looks for the allocation's names only
    // there. A retry with the same id after the caller's current schema
    // changes therefore provisions a second physical copy elsewhere, and
    // removal then finds relations under the same prefix in two schemas and
    // refuses both.
    // Main has this too: the operation members read the ledger row directly,
    // without the existence check every other non-allocating path makes, so a
    // version 1 locator whose path reaches no ledger fails on the missing
    // relation, on the caller's own transaction, instead of reporting the
    // allocation missing.
    it("pins: a durable operation by a version 1 locator whose path reaches no ledger fails on the missing relation", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const empty = uniqueSchema("opsempty");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const durable = await sealedDurableBranch(caller, overCaller);
          const { allocationId } = durable.descriptor.store;
          await run(caller, sql.raw(`CREATE SCHEMA "${empty}"`));
          const manager = configuredManager(
            durable.control,
            overCaller,
            [durable.allocationSchema, empty],
            durable.graph,
          );
          await setPath(caller, empty);
          const applied = await operateDurableBranch(
            { ...durable.descriptor, version: 1, store: { allocationId } },
            manager.durable,
            {
              idempotencyKey: "missing-ledger-op",
              metadata: { actor: "host" },
              mutation: { name: "never" },
            },
          );
          const failure = isOk(applied) ? undefined : applied.error;
          const callerUsable = await failureOf(
            run(caller, sql`SELECT 1 AS usable`),
          );
          return {
            outcome:
              failure === undefined ? "applied"
              : sqlStateOf(failure) === "42P01" ? "relation error"
              : (
                failure instanceof BranchError &&
                String(failure).includes("absent or unsealed")
              ) ?
                "reported missing"
              : String(failure),
            callerUsable: callerUsable === undefined,
          };
        },
      );

      expectObservation({
        lane: { driver: context.driver },
        observed,
        correct: { outcome: "reported missing", callerUsable: true },
        defects: [
          {
            label: "fix-setting-leaks-e-defect-operation-ledger-absent",
            on: {},
            today: { outcome: "relation error", callerUsable: false },
          },
        ],
      });
    });

    it("pins: a retried allocation id after a schema change provisions a second copy", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const ahead = uniqueSchema("retry");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await setPath(caller, `${ahead}, ${base}`);
          const graph = buildGraph();
          const control = overCaller({ vector: false });
          const [source] = await createStoreWithSchema(graph, control);
          await source.nodes.LedgerPerson.create({ name: "copied" });
          // The retry allocates in a schema that became current after the
          // manager was built, so the manager lists it.
          const manager = configuredManager(control, overCaller, [base, ahead]);
          const allocationId = `ledger-retry-${globalThis.crypto.randomUUID()}`;
          const first = unwrap(
            await branchDurable(source, manager.durable, {
              id: asBranchId(`ledger-retry-${graphCounter}`),
              allocationId,
            }),
          );
          await first.branch.close();
          await run(caller, sql.raw(`CREATE SCHEMA "${ahead}"`));
          await setPath(caller, `${ahead}, ${base}`);
          const retried = await branchDurable(source, manager.durable, {
            id: asBranchId(`ledger-retry-again-${graphCounter}`),
            allocationId,
          });
          if (isOk(retried)) await retried.data.branch.close();
          const [prefix] = await run(
            caller,
            sql`SELECT physical_prefix FROM ${sql.identifier(base)}.typegraph_working_copy_allocations WHERE allocation_id = ${allocationId}`,
          );
          const copies = await run(
            caller,
            sql`SELECT DISTINCT n.nspname::text AS schema FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND starts_with(c.relname::text, ${String(prefix?.["physical_prefix"])}) ORDER BY 1`,
          );
          return {
            base,
            retried: isOk(retried) ? "provisioned" : "refused",
            copiesIn: copies
              .map((row) =>
                String(row["schema"]) === base ? "allocation schema" : (
                  "current schema"
                ),
              )
              .toSorted(),
          };
        },
      );

      expectObservation({
        lane: { driver: context.driver },
        observed: { retried: observed.retried, copiesIn: observed.copiesIn },
        correct: { retried: "refused", copiesIn: ["allocation schema"] },
        defects: [
          {
            label: "fix-setting-leaks-d-defect-allocation-claim-per-ledger",
            on: {},
            today: {
              retried: "provisioned",
              copiesIn: ["allocation schema", "current schema"],
            },
          },
        ],
      });
    });

    // A connection is attested by where it resolves the allocation's nodes
    // table. Its backend addresses every allocation table by its bare name, so
    // a same-named edges table in a schema ahead of the allocation's on the
    // connection's path still receives the connection's edge statements.
    it("pins: a connection that resolves the allocation's edges table in another schema is accepted", async (ctx) => {
      const root = requirePostgres(context, ctx);
      const shadow = uniqueSchema("shadow");
      const observed = await inCallerTransaction(
        root,
        async (caller, overCaller) => {
          const base = await currentSchema(caller);
          await run(caller, sql.raw(`CREATE SCHEMA "${shadow}"`));
          const manager = createPostgresWorkingCopyManager({
            control: overCaller({ vector: false }),
            connect: async (names) => {
              await run(
                caller,
                sql.raw(`CREATE TABLE "${shadow}"."${names.edges}" (id text)`),
              );
              await setPath(caller, `${shadow}, ${base}`);
              return overCaller({
                vector: false,
                tables: createPostgresTables(names),
              });
            },
          });
          await provisionLedger(
            managerOver(overCaller({ vector: false }), overCaller),
          );
          const failure = await failureOf(manager.makeBackend());
          await setPath(caller, base);
          return { connection: failure === undefined ? "accepted" : "refused" };
        },
      );

      expectObservation({
        lane: { driver: context.driver },
        observed,
        correct: { connection: "refused" },
        defects: [
          {
            label: "fix-setting-leaks-d-defect-attestation-one-table",
            on: {},
            today: { connection: "accepted" },
          },
        ],
      });
    });
  });
}
