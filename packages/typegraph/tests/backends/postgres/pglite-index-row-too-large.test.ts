import { afterAll, beforeAll } from "vitest";

import { registerIndexRowTooLargeSuite } from "./index-row-too-large-suite";
import { DROP_DECLARED_INDEXES_SQL } from "./managed-tables";
import {
  setupSharedPgliteEngine,
  type SharedPgliteEngine,
} from "./pglite-correctness-harness";

let engine: SharedPgliteEngine;

beforeAll(async () => {
  engine = await setupSharedPgliteEngine();
});

afterAll(async () => {
  await engine.dispose();
});

registerIndexRowTooLargeSuite(
  "PGlite",
  async () => {
    await engine.client.exec(DROP_DECLARED_INDEXES_SQL);
    await engine.resetData();
    return {
      backend: engine.makeBackend(),
      runSql: (statement) => engine.client.query(statement),
    };
  },
  false,
);
