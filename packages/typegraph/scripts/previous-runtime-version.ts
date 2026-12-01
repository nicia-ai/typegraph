/**
 * The previous Store runtime port version, as source the runtime-version test
 * (`tests/store-runtime-version.test.ts`) loads beside this one.
 *
 * The test never touches the network: it reads the pinned commit from the
 * local object store. A checkout that lacks it — CI's shallow checkouts —
 * provisions it once, before the test runner starts, by running this file:
 *
 * ```sh
 * node --import tsx scripts/previous-runtime-version.ts
 * ```
 *
 * After that the commit is a local object, and the test runs offline.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The last commit of main whose Store runtime port is `store-runtime-v1`.
 * Pinned, so the other version stays the same code after this change lands.
 */
export const V1_PORT_COMMIT = "5d11f1c340c32ff9f2236e2162806b35318a362e";

/** How a checkout that lacks {@link V1_PORT_COMMIT} provisions it. */
export const V1_PORT_PROVISION_COMMAND =
  "node --import tsx scripts/previous-runtime-version.ts (from packages/typegraph)";

const PACKAGE_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** The root of the git checkout this package lives in. */
export function repositoryRoot(): string {
  return execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: PACKAGE_DIR,
    encoding: "utf8",
  }).trim();
}

/** Whether {@link V1_PORT_COMMIT} is an object of the local repository. */
export function hasV1PortCommit(root: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${V1_PORT_COMMIT}^{commit}`], {
      cwd: root,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/** Fetches {@link V1_PORT_COMMIT} from `origin` when the checkout lacks it. */
function provisionV1PortCommit(): void {
  const root = repositoryRoot();
  if (hasV1PortCommit(root)) {
    process.stdout.write(`${V1_PORT_COMMIT} is already present.\n`);
    return;
  }
  execFileSync(
    "git",
    ["fetch", "--no-tags", "--depth=1", "origin", V1_PORT_COMMIT],
    { cwd: root, stdio: "inherit" },
  );
  if (!hasV1PortCommit(root)) {
    throw new Error(`Fetching ${V1_PORT_COMMIT} did not make it present.`);
  }
  process.stdout.write(`Provisioned ${V1_PORT_COMMIT}.\n`);
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  provisionV1PortCommit();
}
