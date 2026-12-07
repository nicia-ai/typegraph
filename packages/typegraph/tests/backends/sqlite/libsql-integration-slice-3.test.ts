import { vi } from "vitest";

import { registerLibsqlIntegrationLane } from "./libsql-integration-lane";

// Load-bound on shared CI hosts; passes alone well under this budget.
vi.setConfig({ testTimeout: 60_000 });

registerLibsqlIntegrationLane({ slice: { index: 3, count: 4 } });
