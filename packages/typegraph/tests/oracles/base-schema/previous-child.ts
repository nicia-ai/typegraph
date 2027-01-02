/** Isolated entry point for the published release, like the workload oracle's. */
import { argv, stdout } from "node:process";

import * as core from "typegraph-previous";
import { createLocalPgliteBackend } from "typegraph-previous/adapters/drizzle/postgres/pglite";
import { createLocalSqliteBackend } from "typegraph-previous/adapters/drizzle/sqlite/local";
import { createVerifiedStore } from "typegraph-previous/schema";

import {
  type BaseSchemaRuntime,
  provision,
  work,
  type WorkerRequest,
} from "./scenario";

async function main(): Promise<void> {
  if (
    import.meta.resolve("typegraph-previous").includes("/packages/typegraph/")
  )
    throw new Error("Previous release resolves to the workspace package");
  const request = JSON.parse(argv[2] ?? "") as WorkerRequest;
  const runtime = {
    core,
    createVerifiedStore,
    sqlite: createLocalSqliteBackend,
    pglite: createLocalPgliteBackend,
  } as unknown as BaseSchemaRuntime;
  if (request.task === "provision") {
    await provision(runtime, request);
    stdout.write("{}");
    return;
  }
  stdout.write(JSON.stringify(await work(runtime, request, request.writer)));
}

await main();
