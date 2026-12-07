import type { IntegrationRegistration } from "../integration-registrations";
import { registerCaptureFlushOperationRoutingIntegrationTests } from "./capture-flush-operation-routing";
import { registerMergeOperationRoutingIntegrationTests } from "./merge-operation-routing";
import { registerProvenanceInterchangeOperationRoutingIntegrationTests } from "./provenance-interchange-operation-routing";
import { registerSchemaOperationRoutingIntegrationTests } from "./schema-operation-routing";

/** File-scoped dispatch observation runs these suites on every integration lane. */
export const KERNEL_ROUTING_REGISTRATIONS = [
  { register: registerCaptureFlushOperationRoutingIntegrationTests },
  { register: registerMergeOperationRoutingIntegrationTests },
  { register: registerProvenanceInterchangeOperationRoutingIntegrationTests },
  { register: registerSchemaOperationRoutingIntegrationTests },
] satisfies readonly IntegrationRegistration[];
