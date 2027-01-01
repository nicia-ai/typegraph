import { createDoltliteBackend } from "../../src/backend/doltlite";
import { createAdapterTestSuite } from "../backends/adapter-test-suite";

createAdapterTestSuite("DoltLite (experimental)", async () => {
  const { backend } = await createDoltliteBackend({ vector: false });
  return backend;
});
