import { execFileSync } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

/** Keep synchronous ratchet writers while applying the repository's Prettier config. */
export function serializePrettierJson(value: unknown): string {
  return execFileSync(
    path.join(REPO_ROOT, "node_modules/.bin/prettier"),
    ["--config", path.join(REPO_ROOT, ".prettierrc"), "--parser", "json"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      input: JSON.stringify(value),
    },
  );
}
