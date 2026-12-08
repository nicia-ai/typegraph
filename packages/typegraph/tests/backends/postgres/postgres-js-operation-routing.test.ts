import { afterEach, vi } from "vitest";

import type * as TransactionGatewayModule from "../../../src/backend/transaction-gateway";
import type * as KernelBindingModule from "../../../src/store/kernel-binding";
import type * as OperationScopeModule from "../../../src/store/operation-scope";

vi.mock("../../../src/backend/transaction-gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionGatewayModule>();
  const { forwardingTransactionGateway } =
    await import("../integration/kernel-handle-read-recorder");
  return forwardingTransactionGateway(actual);
});

vi.mock("../../../src/store/kernel-binding", async (importOriginal) => {
  const actual = await importOriginal<typeof KernelBindingModule>();
  const { forwardingKernelBinding } =
    await import("../integration/kernel-routing-recorder");
  return forwardingKernelBinding(actual);
});

vi.mock("../../../src/store/operation-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof OperationScopeModule>();
  const { forwardingOperationScope } =
    await import("../integration/kernel-routing-recorder");
  const { forwardingOperationScopeForAcquisitions } =
    await import("../integration/kernel-handle-read-recorder");
  const acquisitions = forwardingOperationScopeForAcquisitions(actual);
  return {
    ...forwardingOperationScope(actual),
    enterOperation: acquisitions["enterOperation"],
    enterTransactionOperation: acquisitions["enterTransactionOperation"],
  };
});

import { provisionPostgresTestDatabase } from "../../postgres-test-database";
import { clearHandleStatementReadObservers } from "../integration/kernel-handle-read-recorder";
import {
  clearKernelDispatchObservers,
  clearKernelResolutionObservers,
  clearKernelStepObservers,
} from "../integration/kernel-routing-recorder";
import { KERNEL_ROUTING_REGISTRATIONS } from "../integration/kernel-routing-registrations";
import { registerPostgresJsIntegrationLane } from "./postgres-js-integration-lane";

afterEach(() => {
  clearHandleStatementReadObservers();
  clearKernelDispatchObservers();
  clearKernelResolutionObservers();
  clearKernelStepObservers();
});
registerPostgresJsIntegrationLane({
  databaseUrl: await provisionPostgresTestDatabase(import.meta.url),
  registrations: KERNEL_ROUTING_REGISTRATIONS,
});
