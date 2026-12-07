import { afterAll, vi } from "vitest";

import type * as TransactionGatewayModule from "../../../src/backend/transaction-gateway";
import type * as OperationScopeModule from "../../../src/store/operation-scope";

vi.mock("../../../src/backend/transaction-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionGatewayModule>();
  const { forwardingTransactionGateway } =
    await import("../integration/kernel-handle-read-recorder");
  return forwardingTransactionGateway(actual);
});

vi.mock("../../../src/store/operation-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof OperationScopeModule>();
  const { forwardingOperationScopeForAcquisitions } =
    await import("../integration/kernel-handle-read-recorder");
  return forwardingOperationScopeForAcquisitions(actual);
});

import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { expectClosedHandleReads } from "../integration/kernel-handle-read-assertions";
import {
  type HandleStatementRead,
  observeHandleStatementReads,
  restoreHandleAcquisitionGetters,
} from "../integration/kernel-handle-read-recorder";
import { KERNEL_HANDLE_READ_REGISTRATIONS } from "../integration/kernel-handle-read-registrations";
import { registerPostgresJsIntegrationLane } from "./postgres-js-integration-lane";

const reads: HandleStatementRead[] = [];
const restore = observeHandleStatementReads((read) => reads.push(read));
afterAll(() => {
  restore();
  restoreHandleAcquisitionGetters();
  expectClosedHandleReads(reads, "postgres-js");
});
registerPostgresJsIntegrationLane({
  databaseUrl: await provisionPostgresTestDatabase(import.meta.url),
  registrations: KERNEL_HANDLE_READ_REGISTRATIONS,
});
