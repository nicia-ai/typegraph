/** Which backend member one `Store.clear()` deletes its graph through. */
import { hasStatement } from "../backend/statements";
import { UnsupportedBackendCapabilityError } from "../errors";
import type { StatementBackend } from "./operation-scope";

type ClearGraphCommand =
  "clearGraph" | "clearGraphPreservingContributionMaterializations";

const CLEAR_OPERATION =
  "store.clear({ preserveContributionMaterializations: true })";
const PRESERVING_CLEAR_MEMBER =
  "clearGraphPreservingContributionMaterializations";

/**
 * - `preserve: false` clears through `clearGraph`, markers included.
 * - `preserve: true` is a stated requirement: a backend without the
 *   preserving member cannot honor it and is refused, never silently cleared
 *   through `clearGraph`.
 * - An omitted option prefers the preserving member and otherwise keeps a
 *   custom backend's own `clearGraph` behavior.
 */
export function resolveClearGraphCommand(
  target: StatementBackend,
  preserve: boolean | undefined,
  operation = CLEAR_OPERATION,
): ClearGraphCommand {
  if (preserve === false) return "clearGraph";
  if (hasStatement(target, "clearGraphPreservingContributionMaterializations"))
    return "clearGraphPreservingContributionMaterializations";
  if (preserve === undefined) return "clearGraph";
  throw new UnsupportedBackendCapabilityError(
    operation,
    PRESERVING_CLEAR_MEMBER,
    {},
    `Use a backend that implements ${PRESERVING_CLEAR_MEMBER}, or omit the option to clear through the backend's own clearGraph.`,
  );
}
