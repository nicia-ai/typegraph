/**
 * THE decision of what an override stack does to the capabilities of the
 * backend it overrides, owned once and called by both overriding seams:
 * `deriveBackend` (an overlay's own keys) and the kernel (one call per
 * override table it pushes, with that table's keys and its capability
 * attestation).
 */
import { type BackendCapabilities } from "./types";

/**
 * The members whose replacement must restate
 * `capabilities.nodeUpdatePrecondition`: the node row writes that declaration
 * is a promise about.
 */
const NODE_UPDATE_PRECONDITION_MEMBERS = [
  "updateNode",
  "updateResolvedNodesBatch",
] as const;

/**
 * The member whose replacement must restate the `"held-read"` level of
 * `capabilities.nodeUpdatePrecondition`: the lock that holds the read.
 */
const NODE_UPDATE_HELD_READ_MEMBER = "lockNodes";

/**
 * Withdraws `nodeUpdatePrecondition` from an override stack that replaces a
 * node row write without restating `capabilities`, and lowers `"held-read"`
 * to `"version-and-props"` from one that replaces `lockNodes`. The
 * declaration says the write applies the read-row predicate and, at its
 * higher level, that the read is held to the write; a replacement may do
 * neither, and a promise about a member the overrides swapped out is not the
 * base's to make. An override that upholds it restates it (`restates`).
 *
 * `overrides` answers whether the stack replaces the member named `key`.
 */
export function capabilitiesUnderOverrides(
  capabilities: BackendCapabilities,
  overrides: (key: string) => boolean,
  restates: boolean,
): BackendCapabilities;
export function capabilitiesUnderOverrides(
  capabilities: unknown,
  overrides: (key: string) => boolean,
  restates: boolean,
): unknown;
export function capabilitiesUnderOverrides(
  capabilities: unknown,
  overrides: (key: string) => boolean,
  restates: boolean,
): unknown {
  if (restates) return capabilities;
  if (typeof capabilities !== "object" || capabilities === null) {
    return capabilities;
  }
  if (!("nodeUpdatePrecondition" in capabilities)) return capabilities;
  const typed = capabilities as BackendCapabilities;
  if (NODE_UPDATE_PRECONDITION_MEMBERS.some((member) => overrides(member))) {
    const { nodeUpdatePrecondition: _withdrawn, ...withdrawn } = typed;
    return Object.freeze(withdrawn);
  }
  if (
    typed.nodeUpdatePrecondition === "held-read" &&
    overrides(NODE_UPDATE_HELD_READ_MEMBER)
  ) {
    return Object.freeze({
      ...typed,
      nodeUpdatePrecondition: "version-and-props",
    } satisfies BackendCapabilities);
  }
  return capabilities;
}
