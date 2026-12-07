import type { IntegrationRegistration } from "../integration-registrations";
import { registerWriteFaultInjectionIntegrationTests } from "./write-fault-injection";

/** KT-8 runs once per engine with a file-scoped call-layer read recorder. */
export const KERNEL_HANDLE_READ_REGISTRATIONS = [
  { register: registerWriteFaultInjectionIntegrationTests, weight: 40 },
] satisfies readonly IntegrationRegistration[];
