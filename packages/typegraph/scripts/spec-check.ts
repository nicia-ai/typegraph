/**
 * Model-checks every `specs/*.cfg` with the everystate command line
 * (`pnpm spec`), printing the checker's own report: the state counts on
 * success, the counterexample trace on a violation.
 *
 * The formal tests run the same checks inside `pnpm test`; this is the
 * interactive form, for reading a counterexample while writing a spec.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";

import { PACKAGE_ROOT, specConfigs } from "../tests/formal/spec-lock";

const EVERYSTATE_BIN = path.join(PACKAGE_ROOT, "node_modules/.bin/everystate");
const EXIT_OK = 0;
const EXIT_FAILED = 1;

function relativeToPackage(absolutePath: string): string {
  return path.relative(PACKAGE_ROOT, absolutePath);
}

function checkConfig(
  configPath: string,
  modulePath: string | undefined,
): boolean {
  if (modulePath === undefined) {
    console.error(
      `${relativeToPackage(configPath)}: no spec in SPEC_SOURCES (tests/formal/spec-lock.ts) claims this configuration.`,
    );
    return false;
  }
  console.log(
    `\n== ${relativeToPackage(modulePath)} with ${relativeToPackage(configPath)}`,
  );
  const result = spawnSync(
    EVERYSTATE_BIN,
    ["-config", configPath, modulePath],
    { cwd: PACKAGE_ROOT, stdio: "inherit" },
  );
  if (result.error !== undefined) throw result.error;
  return result.status === EXIT_OK;
}

const failedConfigs = specConfigs().filter(
  ({ configPath, modulePath }) => !checkConfig(configPath, modulePath),
);

if (failedConfigs.length > 0) {
  console.error(
    `\nFailed: ${failedConfigs.map(({ configPath }) => relativeToPackage(configPath)).join(", ")}`,
  );
  process.exitCode = EXIT_FAILED;
}
