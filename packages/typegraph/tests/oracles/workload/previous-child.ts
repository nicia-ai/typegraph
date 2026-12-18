/** Isolated entry point: the published package never shares a global registry
 * with the workspace build. One JSON request enters on stdin, one result exits.
 */
import { stdin, stdout } from "node:process";

import * as core from "typegraph-previous";
import { createLocalPgliteBackend } from "typegraph-previous/adapters/drizzle/postgres/pglite";
import { createLocalSqliteBackend } from "typegraph-previous/adapters/drizzle/sqlite/local";

import type { Workload } from "./commands";
import { type Runtime, runWorkload } from "./run";

async function main(): Promise<void> {
  if (
    import.meta.resolve("typegraph-previous").includes("/packages/typegraph/")
  )
    throw new Error("Previous release resolves to the workspace package");
  const chunks: Buffer[] = [];
  for await (const chunk of stdin)
    chunks.push(Buffer.from(chunk as Uint8Array));
  const workload = JSON.parse(
    Buffer.concat(chunks).toString("utf8"),
  ) as Workload;
  const runtime = {
    core,
    sqlite: createLocalSqliteBackend,
    pglite: createLocalPgliteBackend,
  } as unknown as Runtime;
  stdout.write(JSON.stringify(await runWorkload(runtime, workload)));
}

await main();
