import { createRequire } from "node:module";

import { drizzle } from "drizzle-orm/node-postgres";

// Both modules open real node-postgres transactions. A second package format
// supplies its own Drizzle classes at callback entry, before TypeGraph records
// the handle's lifetime.
const commonJsDriver = createRequire(import.meta.url)(
  "drizzle-orm/node-postgres",
) as Readonly<{ drizzle: typeof drizzle }>;

export const NODE_POSTGRES_TEST_DRIVERS = [
  { name: "ESM", connect: drizzle },
  { name: "CommonJS", connect: commonJsDriver.drizzle },
] as const;
